/**
 * Database access (ADR 0003: MariaDB on Hostinger).
 *
 * **One pool, three names.** `owner`, `app` and `worker` are the same Kysely instance over one
 * mysql2 pool and one database user. The names are kept from the Postgres version, where each
 * was its own role, so the call sites did not have to change.
 *
 * **There is no row-level security.** `withWorkspace()` is a plain transaction: it no longer
 * hides other workspaces' rows. Every query on a tenant table carries its own `workspace_id`
 * condition, and composite `(workspace_id, id)` foreign keys stop a row pointing into another
 * workspace. The test suite proves the first part: its database helper reads every statement
 * before it is sent and fails any SELECT, UPDATE or DELETE on a tenant table that has no such
 * condition (test/helpers/workspace-filter.ts). A deliberate statement over all workspaces (the
 * engine's dispatcher and sweeper) is wrapped in `acrossWorkspaces({ reason, tables }, …)`. An
 * upsert on a tenant table goes through `upsertInWorkspace()`: ON DUPLICATE KEY UPDATE and
 * REPLACE change whichever row holds the key, also another workspace's.
 *
 * **A transaction never waits on the network.** The server closes a connection after 20 s of
 * silence, and the transaction is lost with it. No platform call, no file hashing, nothing slow
 * between two statements of one transaction.
 *
 * `main.ts` calls `setDatabases(createDatabases(config.DATABASE_URL))` once; route handlers then
 * use `withWorkspace(c.var.workspaceId, async (trx) => ...)`. Tests create their own with the
 * helpers in test/helpers/db.ts.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { sql, type Insertable, type Kysely, type Transaction } from 'kysely';
import { constraintOf, isDeadlock, isDuplicateKey, isLockTimeout } from './errors';
import { createKysely, databaseInfoOf, openDedicatedConnection, parseDatabaseUrl, type DedicatedConnection, type PoolOptions } from './pool';
import type { DB, TenantTable } from './types';

export type { DB } from './types';
export type Trx = Transaction<DB>;
/** Anything that can run a query: the root instance or a transaction. */
export type Queryable = Kysely<DB> | Transaction<DB>;

/**
 * The three connection URLs of the Postgres version. Still accepted by `createDatabases` while
 * callers are being converted; all three must be the same URL.
 * @deprecated pass the one DATABASE_URL string.
 */
export interface DatabaseUrls {
  ownerUrl: string;
  appUrl: string;
  workerUrl: string;
}

export interface Databases {
  /** One pool, one database user: the three names are the same instance. */
  owner: Kysely<DB>;
  app: Kysely<DB>;
  worker: Kysely<DB>;
  /** The connection URL (holds the password: use `redactDatabaseUrl()` before printing it). */
  url: string;
  destroy(): Promise<void>;
}

export interface CreateDatabasesOptions extends Pick<PoolOptions, 'onError' | 'plugins' | 'extraSessionSetup' | 'beforeQuery' | 'idleTimeoutMs' | 'idleCheckMs' | 'acquireTimeoutMs'> {
  /** Max connections in the pool (default 10). */
  max?: number;
  /** @deprecated the Postgres version had three pools; the three sizes are added up when `max` is not given. */
  appMax?: number;
  /** @deprecated see appMax. */
  workerMax?: number;
  /** @deprecated see appMax. */
  ownerMax?: number;
}

function singleUrl(urls: DatabaseUrls): string {
  if (urls.ownerUrl !== urls.appUrl || urls.ownerUrl !== urls.workerUrl) {
    throw new Error('createDatabases: the three database URLs differ. Cloudy on MariaDB has one database user: pass the one DATABASE_URL.');
  }
  return urls.ownerUrl;
}

export function createDatabases(urlOrUrls: string | DatabaseUrls, opts: CreateDatabasesOptions = {}): Databases {
  const url = typeof urlOrUrls === 'string' ? urlOrUrls : singleUrl(urlOrUrls);
  const legacy = opts.appMax !== undefined || opts.workerMax !== undefined || opts.ownerMax !== undefined;
  const max = opts.max ?? (legacy ? (opts.appMax ?? 0) + (opts.workerMax ?? 0) + (opts.ownerMax ?? 0) : 10);
  const db = createKysely(url, {
    max,
    applicationName: 'cloudy',
    ...(opts.onError ? { onError: opts.onError } : {}),
    ...(opts.plugins ? { plugins: opts.plugins } : {}),
    ...(opts.extraSessionSetup ? { extraSessionSetup: opts.extraSessionSetup } : {}),
    ...(opts.beforeQuery ? { beforeQuery: opts.beforeQuery } : {}),
    ...(opts.idleTimeoutMs !== undefined ? { idleTimeoutMs: opts.idleTimeoutMs } : {}),
    ...(opts.idleCheckMs !== undefined ? { idleCheckMs: opts.idleCheckMs } : {}),
    ...(opts.acquireTimeoutMs !== undefined ? { acquireTimeoutMs: opts.acquireTimeoutMs } : {}),
  });
  let destroyed = false;
  return {
    owner: db,
    app: db,
    worker: db,
    url,
    async destroy() {
      if (destroyed) return;
      destroyed = true;
      await db.destroy();
    },
  };
}

let current: Databases | undefined;

/** Registers the process-wide databases (main.ts, or a test). */
export function setDatabases(dbs: Databases | undefined): void {
  current = dbs;
}

export function getDatabases(): Databases {
  if (!current) throw new Error('databases are not initialised: call setDatabases(createDatabases(...)) first');
  return current;
}

export const appDb = (): Kysely<DB> => getDatabases().app;
export const workerDb = (): Kysely<DB> => getDatabases().worker;
export const ownerDb = (): Kysely<DB> => getDatabases().owner;

// Ids are VARCHAR(36) in a byte-exact collation: an upper-case id never matches a row, so it is
// refused here instead of quietly finding nothing. UUID_v4() and randomUUID() are lower case.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

/**
 * Runs `fn` in a transaction for one workspace on the given database.
 *
 * On MariaDB this is a plain transaction: nothing filters by workspace for you. Every query
 * inside names `workspace_id` itself. `opts.userId` is accepted for the old call sites and has
 * no effect.
 *
 * It does not retry on a deadlock, because `fn` may do more than database work. Where a retry is
 * safe, use `retryOnDeadlock(db, fn)` in its place (it starts the transaction itself).
 */
export async function withWorkspaceOn<T>(
  db: Kysely<DB>,
  workspaceId: string,
  fn: (trx: Trx) => Promise<T>,
  _opts: { userId?: string } = {},
): Promise<T> {
  if (!isUuid(workspaceId)) throw new Error('withWorkspace: workspaceId must be a uuid');
  return db.transaction().execute(fn);
}

/** `withWorkspaceOn(appDb(), ...)`: the default for API route handlers. */
export function withWorkspace<T>(workspaceId: string, fn: (trx: Trx) => Promise<T>, opts: { userId?: string } = {}): Promise<T> {
  return withWorkspaceOn(appDb(), workspaceId, fn, opts);
}

/**
 * Runs `fn` in a transaction on behalf of one user. A plain transaction on MariaDB: the queries
 * inside filter by the user (and by workspace) themselves.
 */
export async function withUserOn<T>(db: Kysely<DB>, userId: string, fn: (trx: Trx) => Promise<T>): Promise<T> {
  if (!userId) throw new Error('withUser: userId is required');
  return db.transaction().execute(fn);
}

export function withUser<T>(userId: string, fn: (trx: Trx) => Promise<T>): Promise<T> {
  return withUserOn(appDb(), userId, fn);
}

/**
 * How many objects and arrays may sit inside one another in a JSON column. MariaDB's JSON_VALID
 * gives up past this depth, so the column's built-in CHECK refuses a deeper value with error
 * 4025 (verified on 11.8.9: 31 nested arrays are stored, 32 are refused). Postgres had no limit.
 */
export const JSON_MAX_NESTING = 31;

/** A value for a JSON column that MariaDB would refuse: nested too deep, or not JSON at all. */
export class JsonNotStorableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JsonNotStorableError';
  }
}

/** The deepest nesting of objects and arrays in a JSON text (`1` is 0, `[1]` is 1, `[{"a":[]}]` is 3). */
function nestingOfJsonText(text: string): number {
  let depth = 0;
  let deepest = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x22) {
      // A string: skip to its closing quote (a backslash escapes the next character).
      for (i++; i < text.length && text.charCodeAt(i) !== 0x22; i++) if (text.charCodeAt(i) === 0x5c) i++;
    } else if (c === 0x5b || c === 0x7b) {
      if (++depth > deepest) deepest = depth;
    } else if (c === 0x5d || c === 0x7d) depth--;
  }
  return deepest;
}

/**
 * How deep objects and arrays are nested in `value` once it is written as JSON. For validating
 * client-supplied JSON (an editor document) before it reaches the database: refuse anything
 * above JSON_MAX_NESTING with a 422. Returns Infinity for a value that cannot be written as JSON.
 */
export function jsonNesting(value: unknown): number {
  let text: string | undefined;
  try {
    text = JSON.stringify(value ?? null);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
  return text === undefined ? Number.POSITIVE_INFINITY : nestingOfJsonText(text);
}

/**
 * Serialises a value for a JSON column. Required on MariaDB: the driver writes an array as a
 * comma list and an object as `[object Object]`, so the pool refuses both (see db/pool.ts).
 *
 * Throws JsonNotStorableError for a value nested deeper than JSON_MAX_NESTING (the server would
 * answer with an unexplained CHECK failure) and for one that is not JSON (a function, a cycle).
 * The message never contains the value.
 */
export function toJson(value: unknown): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(value ?? null);
  } catch (err) {
    throw new JsonNotStorableError(`this value cannot be written as JSON (${err instanceof RangeError ? 'it is nested too deep' : 'it is not plain data'})`);
  }
  if (text === undefined) throw new JsonNotStorableError('this value cannot be written as JSON (it is a function or a symbol)');
  const nesting = nestingOfJsonText(text);
  if (nesting > JSON_MAX_NESTING) {
    throw new JsonNotStorableError(
      `this value nests objects and arrays ${nesting} deep; a JSON column on MariaDB takes at most ${JSON_MAX_NESTING}. Refuse such input where it arrives (jsonNesting())`,
    );
  }
  return text;
}

/**
 * Database server time, to the millisecond (use for ledger timestamps to avoid clock skew
 * between processes). On MariaDB this is the time the statement started, not the transaction.
 */
export async function dbNow(db: Queryable): Promise<Date> {
  const r = await sql<{ now: Date }>`select now(3) as now`.execute(db);
  const row = r.rows[0];
  if (!row) throw new Error('select now(3) returned no row');
  return row.now;
}

// ------------------------------------------------------------------------------------------------
// Deliberate queries over all workspaces
// ------------------------------------------------------------------------------------------------

/** A table whose rows belong to a workspace: the tenant tables, and `workspace` itself. */
export type WorkspaceScopedTable = TenantTable | 'workspace';

export interface CrossWorkspaceScan {
  /** Why this statement may read or change rows of every workspace. */
  reason: string;
  /** The tables it may touch without a workspace condition. Any other tenant table still needs one. */
  tables: readonly WorkspaceScopedTable[];
  /** How many such statements `fn` runs (default 1). */
  statements?: number;
}

/** The enclosing `acrossWorkspaces()` call, as the test proof sees it. */
export interface ActiveCrossWorkspaceScan {
  readonly reason: string;
  readonly tables: readonly WorkspaceScopedTable[];
  readonly statements: number;
  /** Statements let through so far. Counted by the test proof; nothing in src/ reads it. */
  used: number;
}

const crossWorkspace = new AsyncLocalStorage<ActiveCrossWorkspaceScan>();

/**
 * Marks one statement that `fn` runs as deliberately not limited to one workspace: which tables
 * it scans, and why.
 *
 * It changes nothing at run time. It is the allow-list of the workspace-filter proof: under test,
 * a statement that touches a tenant table without a `workspace_id` condition fails unless it
 * runs inside this call, touches only the tables named here, and is the first such statement of
 * the call (or one of the first `statements`). Anything else inside `fn`, also a callback or a
 * timer it starts, is checked as usual. Wrap the one query, not the function around it.
 *
 * Every call in src/ is written with literal `reason` and `tables` and listed with the same two
 * in test/helpers/cross-workspace-allowed.ts, so a new one is seen in review. Always call it by
 * this name (no alias, no reference passed around): a test reads the source for it.
 */
export function acrossWorkspaces<T>(scan: CrossWorkspaceScan, fn: () => Promise<T>): Promise<T> {
  if (typeof scan.reason !== 'string' || scan.reason.trim() === '') throw new Error('acrossWorkspaces: say why this statement is not limited to one workspace');
  if (!Array.isArray(scan.tables) || scan.tables.length === 0) throw new Error('acrossWorkspaces: name the tables this statement scans');
  const statements = scan.statements ?? 1;
  if (!Number.isInteger(statements) || statements < 1) throw new Error('acrossWorkspaces: statements must be a whole number of 1 or more');
  return crossWorkspace.run({ reason: scan.reason, tables: [...scan.tables], statements, used: 0 }, fn);
}

/** The enclosing `acrossWorkspaces()` call, if there is one (for the test proof). */
export function crossWorkspaceScan(): ActiveCrossWorkspaceScan | undefined {
  return crossWorkspace.getStore();
}

// ------------------------------------------------------------------------------------------------
// Upserts on tenant tables
// ------------------------------------------------------------------------------------------------

/** An upsert met a row it may not change: the key is held by a row outside this workspace. */
export class UpsertConflictError extends Error {
  constructor(
    readonly table: string,
    /** The unique key the insert collided on, when the server named it. */
    readonly constraint: string | undefined,
    options?: ErrorOptions,
  ) {
    super(`upsert into ${table}: the row is already there and cannot be updated in this workspace${constraint ? ` (key ${constraint})` : ''}`, options);
    this.name = 'UpsertConflictError';
  }
}

export interface UpsertInWorkspace<T extends TenantTable> {
  /** The whole new row, with its workspace_id and the key columns. JSON columns as `toJson()` text. */
  values: Insertable<DB[T]>;
  /** The columns of the unique key the two rows would share, without workspace_id: `['delivery_id', 'kind']`. */
  key: readonly (keyof Insertable<DB[T]> & string)[];
  /** What to change when the row is already there. Empty: leave it as it is. */
  update: Partial<Insertable<DB[T]>>;
}

/**
 * Insert a row, or update the one that is already there, **in one workspace**.
 *
 * Use this instead of `onDuplicateKeyUpdate()` or REPLACE on a tenant table. Those change (or
 * delete) whichever row holds the unique key, and most unique keys do not start with
 * workspace_id (every PRIMARY KEY (id), engine_timer (delivery_id, kind), …): an upsert for
 * workspace A that names a key of workspace B would change B's row, and the composite foreign
 * keys are never asked, because nothing is inserted. On Postgres row-level security refused
 * that; here this function does. It inserts; on a duplicate key it updates
 * `WHERE workspace_id = ? AND <key>`; and if that matches nothing it throws
 * UpsertConflictError instead of touching the other row.
 *
 * Tables without a workspace (rate_bucket, outbox_cursor) may use `onDuplicateKeyUpdate()`.
 * Inside a transaction a duplicate key undoes only the insert; the transaction goes on.
 */
export async function upsertInWorkspace<T extends TenantTable>(db: Queryable, table: T, upsert: UpsertInWorkspace<T>): Promise<'inserted' | 'updated'> {
  const values = Object.entries(upsert.values as Record<string, unknown>).filter(([, v]) => v !== undefined);
  const update = Object.entries(upsert.update as Record<string, unknown>).filter(([, v]) => v !== undefined);
  const row = new Map(values);
  const workspaceId = row.get('workspace_id');
  if (!isUuid(workspaceId)) throw new Error(`upsertInWorkspace(${table}): values.workspace_id must be a uuid`);
  if (upsert.key.length === 0) throw new Error(`upsertInWorkspace(${table}): name the key columns`);
  for (const column of upsert.key) {
    if (column === 'workspace_id') throw new Error(`upsertInWorkspace(${table}): workspace_id is always part of the condition; leave it out of key`);
    if (row.get(column) === undefined || row.get(column) === null) throw new Error(`upsertInWorkspace(${table}): values has no ${column}, which key names`);
  }
  if (update.some(([column]) => column === 'workspace_id')) throw new Error(`upsertInWorkspace(${table}): a row never changes its workspace`);

  const target = sql.table(table);
  const mine = sql.join(
    [sql`${sql.ref('workspace_id')} = ${workspaceId}`, ...upsert.key.map((column) => sql`${sql.ref(column)} = ${row.get(column)}`)],
    sql` and `,
  );
  let duplicate: unknown;
  // Twice: the row can vanish between the refused insert and the update.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await sql`insert into ${target} (${sql.join(values.map(([column]) => sql.ref(column)))}) values (${sql.join(values.map(([, v]) => v))})`.execute(db);
      return 'inserted';
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
      duplicate = err;
    }
    if (update.length > 0) {
      const changed = await sql`update ${target} set ${sql.join(update.map(([column, v]) => sql`${sql.ref(column)} = ${v}`))} where ${mine}`.execute(db);
      // Rows matched, not rows changed (see db/pool.ts): 1 also when the values were the same.
      if ((changed.numAffectedRows ?? 0n) > 0n) return 'updated';
    } else {
      const found = await sql`select 1 as found from ${target} where ${mine} limit 1`.execute(db);
      if (found.rows.length > 0) return 'updated';
    }
  }
  throw new UpsertConflictError(table, constraintOf(duplicate), { cause: duplicate });
}

// ------------------------------------------------------------------------------------------------
// Deadlocks
// ------------------------------------------------------------------------------------------------

export interface RetryOnDeadlockOptions {
  /** How many times the transaction runs at most (default 3, at most 10). */
  tries?: number;
  /** Pause before the second try; doubles each time, with jitter (default 20 ms). */
  baseDelayMs?: number;
}

const RETRY_DEFAULT_TRIES = 3;
const RETRY_MAX_TRIES = 10;

/**
 * Runs `fn` in a transaction of its own, and runs the whole transaction again when it fails
 * with a deadlock (1213) or a lock wait timeout (1205), up to `tries` times in all; then throws
 * the last error unchanged.
 *
 * It starts the transaction itself, because only a whole transaction can be retried: after a
 * deadlock the server has already rolled everything back, and statements run after that inside
 * an outer transaction would be committed one by one. For the same reason `db` must be the root
 * handle, never a transaction (that is refused).
 *
 * Only for work that touches nothing but the database and runs before any request leaves. Never
 * around code that has sent something to a platform, and never around opening an attempt, where
 * a deadlock means "someone else holds it" (docs/hosting-facts.md, surprise 8).
 */
export async function retryOnDeadlock<T>(db: Kysely<DB>, fn: (trx: Trx) => Promise<T>, opts: RetryOnDeadlockOptions = {}): Promise<T> {
  if (db.isTransaction) {
    throw new Error('retryOnDeadlock: pass the database handle, not a transaction. It runs fn in a transaction of its own; inside another one a retry would run after the server rolled that one back.');
  }
  // `tries: Number(undefined)` must not mean "for ever".
  const asked = opts.tries ?? RETRY_DEFAULT_TRIES;
  const tries = Number.isFinite(asked) ? Math.min(RETRY_MAX_TRIES, Math.max(1, Math.floor(asked))) : RETRY_DEFAULT_TRIES;
  const delay = opts.baseDelayMs ?? 20;
  const base = Number.isFinite(delay) ? Math.max(0, delay) : 20;
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction().execute(fn);
    } catch (err) {
      if (attempt >= tries || !(isDeadlock(err) || isLockTimeout(err))) throw err;
      const pause = base * 2 ** (attempt - 1) * (0.5 + Math.random());
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
}

// ------------------------------------------------------------------------------------------------
// Named locks
// ------------------------------------------------------------------------------------------------

/** The named lock is gone: its connection died, or the server says another session holds it. */
export class NamedLockLostError extends Error {
  constructor(
    readonly lockName: string,
    detail: string,
    options?: ErrorOptions,
  ) {
    super(`the named lock ${lockName} was lost: ${detail}`, options);
    this.name = 'NamedLockLostError';
  }
}

/** What the holder of a named lock is given. */
export interface NamedLock {
  /** `cloudy:<database>:<purpose>`, with the database name as the server spells it. */
  readonly name: string;
  /** Aborted the moment the lock is lost; `signal.reason` is the NamedLockLostError. */
  readonly signal: AbortSignal;
  readonly lost: boolean;
  /** Throws the NamedLockLostError if the lock is lost. No round trip: call it before each step. */
  throwIfLost(): void;
  /** Asks the server whether this lock is still ours (one round trip). Throws NamedLockLostError if not. */
  verify(): Promise<void>;
}

export interface NamedLockOptions {
  /** How long to wait for the lock (default 0: give up at once). At most 100 s. */
  waitMs?: number;
  /** How often the holder's connection is used, so the server does not close it (default 4 s; at most 5 s). */
  heartbeatMs?: number;
  /** A heartbeat with no answer for this long counts as a lost lock (default 8 s). */
  heartbeatTimeoutMs?: number;
  /** Called once if the lock is lost while `fn` runs. Must not throw. */
  onLost?: (err: NamedLockLostError) => void;
}

export type NamedLockResult<T> =
  | {
      acquired: true;
      value: T;
      /** True if the lock was lost before `fn` finished: `fn` may have run next to another holder. */
      lost: boolean;
    }
  | { acquired: false };

const PURPOSE_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

/**
 * `cloudy:<database>:<purpose>`: named locks are global to the server, across databases and
 * accounts. `database` is the name as the server spells it (`SELECT DATABASE()`, lower-cased where
 * the server ignores case in database names); `withNamedLock` asks the server for it.
 */
export function namedLockName(database: string, purpose: string): string {
  if (!PURPOSE_RE.test(purpose)) throw new Error('named lock: the purpose may hold lower-case letters, digits, dot, dash and underscore (at most 64)');
  return `cloudy:${database}:${purpose}`;
}

/**
 * Runs `fn` while holding the server-wide lock `cloudy:<database>:<purpose>`, so one process at
 * a time does this work for this database.
 *
 * The lock lives on a connection of its own (not a pooled one: a lock dies with its connection,
 * and a pooled connection is handed to others). While `fn` runs, that connection is used every
 * few seconds, because the server closes a connection after 20 s of silence. If the lock is lost
 * anyway (the connection was killed, the network dropped), `lock.signal` aborts and `onLost` is
 * called: `fn` must stop before its next step. The lock is released when `fn` returns or throws.
 *
 * `fn` does its own work through the pool, not on the lock's connection. Prefer
 * `SELECT … FOR UPDATE` on a row when a lock for one transaction is enough.
 *
 * Returns `{ acquired: false }` without calling `fn` when another session holds the lock.
 * `db` is a handle made by `createDatabases`, or a connection URL (the migration runner).
 */
export async function withNamedLock<T>(
  db: Kysely<DB> | string,
  purpose: string,
  fn: (lock: NamedLock) => Promise<T>,
  opts: NamedLockOptions = {},
): Promise<NamedLockResult<T>> {
  const waitMs = Math.min(Math.max(0, opts.waitMs ?? 0), 100_000);
  const heartbeatMs = Math.min(Math.max(250, opts.heartbeatMs ?? 4_000), 5_000);
  const heartbeatTimeoutMs = Math.max(1_000, opts.heartbeatTimeoutMs ?? 8_000);

  const info = typeof db === 'string' ? undefined : databaseInfoOf(db);
  // A bad purpose is refused before anything is opened.
  namedLockName(info ? info.database : parseDatabaseUrl(db as string).database, purpose);
  const conn: DedicatedConnection = info
    ? await info.openDedicated({ applicationName: 'cloudy-lock' })
    : await openDedicatedConnection(db as string, { applicationName: 'cloudy-lock' });

  let name: string;
  let got: number;
  try {
    // The name is built from what the server calls the database, not from the URL as typed.
    // Lock names are case-sensitive; database names are not on Windows and macOS, where two
    // URLs that differ only in case reach the same database and must meet on the same lock.
    const where = (await conn.run('SELECT DATABASE() AS db, @@lower_case_table_names AS fold')).rows[0];
    const database = typeof where?.db === 'string' && where.db !== '' ? where.db : undefined;
    if (database === undefined) throw new Error('named lock: the connection has no database selected');
    name = namedLockName(Number(where?.fold) === 0 ? database : database.toLowerCase(), purpose);
    // 1 = ours, 0 = someone else holds it, NULL = the server could not say.
    got = Number((await conn.run('SELECT GET_LOCK(?, ?) AS got', [name, waitMs / 1000])).rows[0]?.got);
  } catch (err) {
    conn.destroy();
    throw err;
  }
  if (got !== 1) {
    await conn.close();
    return { acquired: false };
  }

  const controller = new AbortController();
  let lostWith: NamedLockLostError | undefined;
  let finished = false;
  let timer: NodeJS.Timeout | undefined;
  let watchdog: NodeJS.Timeout | undefined;

  const markLost = (detail: string, cause?: unknown): void => {
    if (lostWith || finished) return;
    lostWith = new NamedLockLostError(name, detail, cause === undefined ? undefined : { cause });
    if (timer) clearTimeout(timer);
    if (watchdog) clearTimeout(watchdog);
    // Whatever is left of the session must not keep holding the lock while we stop.
    conn.destroy();
    controller.abort(lostWith);
    try {
      opts.onLost?.(lostWith);
    } catch {
      // onLost must not throw.
    }
  };

  const stillOurs = async (): Promise<void> => {
    const r = await conn.run('SELECT IS_USED_LOCK(?) = CONNECTION_ID() AS held', [name]);
    if (Number(r.rows[0]?.held) !== 1) throw new Error('the server says this session no longer holds it');
  };

  const beat = (): void => {
    if (lostWith || finished) return;
    watchdog = setTimeout(() => markLost(`its connection did not answer for ${heartbeatTimeoutMs} ms`), heartbeatTimeoutMs);
    stillOurs().then(
      () => {
        clearTimeout(watchdog);
        if (!lostWith && !finished) timer = setTimeout(beat, heartbeatMs);
      },
      (err: unknown) => {
        clearTimeout(watchdog);
        markLost(err instanceof Error ? err.message : String(err), err);
      },
    );
  };

  conn.onLost((err) => markLost('its connection was closed', err));
  timer = setTimeout(beat, heartbeatMs);

  const lock: NamedLock = {
    name,
    signal: controller.signal,
    get lost() {
      return lostWith !== undefined;
    },
    throwIfLost() {
      if (lostWith) throw lostWith;
    },
    async verify() {
      if (lostWith) throw lostWith;
      try {
        await stillOurs();
      } catch (err) {
        markLost(err instanceof Error ? err.message : String(err), err);
      }
      if (lostWith) throw lostWith;
    },
  };

  try {
    const value = await fn(lock);
    return { acquired: true, value, lost: lostWith !== undefined };
  } finally {
    finished = true;
    if (timer) clearTimeout(timer);
    if (watchdog) clearTimeout(watchdog);
    if (!lostWith && conn.open) {
      // Bounded: a connection that stopped answering must not keep the caller here.
      let giveUp: NodeJS.Timeout | undefined;
      await Promise.race([
        conn.run('SELECT RELEASE_LOCK(?)', [name]).then(
          () => conn.close(),
          () => undefined,
        ),
        new Promise<void>((resolve) => {
          giveUp = setTimeout(resolve, 3_000);
        }),
      ]);
      if (giveUp) clearTimeout(giveUp);
    }
    // Closing the connection frees the lock whatever happened above.
    if (conn.open) conn.destroy();
  }
}
