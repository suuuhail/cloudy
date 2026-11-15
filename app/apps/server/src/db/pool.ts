/**
 * The MariaDB connection layer (ADR 0003, docs/hosting-facts.md).
 *
 * One mysql2 pool behind a small Kysely dialect. What this file guarantees to everything above it:
 *
 * - **No query ever runs on a connection that is not set up.** Every connection gets the session
 *   settings below before it is first handed out; if that fails the connection is destroyed and
 *   the caller gets the error. This is done in a wrapper around `getConnection`, not in mysql2's
 *   'connection' event: the event is not awaited, so a failed SET there would leave the
 *   connection in the pool and the caller's query already queued behind it.
 * - **No borrower inherits another borrower's session.** A connection on which the borrower ran
 *   a SET (a user variable, a session setting), took a named lock, or left a transaction open
 *   is closed when it is given back, not handed to the next caller. Still: never switch a guard
 *   trigger off (the maintenance override variable) on a pooled connection; use a connection of
 *   its own (`databaseInfoOf(db).openDedicated()`), which is closed afterwards.
 * - **No dead connection is handed out.** The server closes a connection after 20 s of silence.
 *   The pool closes a free connection itself after 8 s, and a connection that sat idle for more
 *   than a few seconds is pinged before it is handed out (destroyed and replaced if the ping
 *   fails). The eviction is done here, not by mysql2's `maxIdle`/`idleTimeout`: mysql2 only
 *   sweeps when `maxIdle` is below the pool size and then also closes every free connection
 *   above `maxIdle` at once, which for a small pool means a new connection for every query.
 * - **Acquiring gives up.** mysql2 has no acquire timeout; here a caller waits at most
 *   `acquireTimeoutMs` (queue + connect + setup + ping) and then gets a clear error.
 * - **Driver errors never carry the statement or a bound value.** mysql2 puts the SQL text with
 *   its bound values on `err.sql` (tokens, password hashes, credential bytes), and because it
 *   writes the values into the statement before sending it, the server's own message quotes
 *   them too: a syntax error quotes the statement near the error, a duplicate key, a bad date
 *   or a bad number quotes the value. `err.sql` is removed and those messages are rewritten
 *   (`scrubDriverError`) before an error leaves this file. Other messages name tables, columns
 *   and constraints only.
 * - **Only safe values are bound.** mysql2 writes an array as a comma list and a plain object as
 *   `[object Object]`. Both are refused here (use `toJson()`), as is an invalid Date, which
 *   mysql2 would silently write as NULL.
 * - **MariaDB's SQL, not Postgres's.** `.returning()` works on INSERT and DELETE. UPDATE …
 *   RETURNING and ON CONFLICT are refused when the query is compiled, with a message that says
 *   what to write instead.
 *
 * Driver settings (decided, do not change one without the others): `timezone: 'Z'` with session
 * time_zone '+00:00' (DATETIME(3) <-> Date in UTC, to the millisecond), `decimalNumbers` (DECIMAL
 * -> number), BIGINT/COUNT(*) -> number, TINYINT(1) -> boolean, JSON columns parsed by mysql2
 * itself, `charset: 'UTF8MB4_BIN'` (literals compare like the columns: exact in case and accents,
 * but **trailing spaces are ignored**: utf8mb4_bin is a PAD SPACE collation, so 'a' = 'a ' in
 * comparisons and in unique keys, unlike Postgres), FOUND_ROWS left on (affected rows = rows
 * matched, the Postgres meaning). Never `resetOnRelease` (it wipes the session settings),
 * `dateStrings`, `supportBigNumbers` or `multipleStatements`.
 */
import {
  Kysely,
  MysqlAdapter,
  MysqlDialect,
  MysqlQueryCompiler,
  type DeleteQueryNode,
  type KyselyPlugin,
  type MysqlPool,
  type MysqlPoolConnection,
  type OnConflictNode,
  type QueryCompiler,
  type UpdateQueryNode,
} from 'kysely';
import mysql from 'mysql2';
import type {
  Connection as RawConnection,
  ConnectionOptions as RawConnectionOptions,
  Pool as RawPool,
  PoolConnection as RawPoolConnection,
} from 'mysql2';
import type { DB } from './types';

// ------------------------------------------------------------------------------------------------
// Settings
// ------------------------------------------------------------------------------------------------

/** The sql_mode every Cloudy connection runs with (Hostinger's server default is not strict). */
export const SESSION_SQL_MODE =
  'STRICT_TRANS_TABLES,NO_ZERO_DATE,NO_ZERO_IN_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,ONLY_FULL_GROUP_BY';

/** Seconds a statement waits for a row lock before error 1205 (the server default is 50). */
export const SESSION_LOCK_WAIT_SECONDS = 10;

/**
 * Run on every connection before its first use. The isolation level has its own statement
 * because the variable was renamed in MariaDB 11.1; this form works on every version.
 *
 * SET NAMES repeats what the driver's `charset: 'UTF8MB4_BIN'` asks for in the handshake.
 * Hostinger's server ignores the handshake's collation and starts every connection on its own
 * default (utf8mb4_unicode_ci, seen by the doctor on 2026-11-15), so literals and parameters
 * compared with each other would not be exact. A statement after connecting always takes effect.
 */
export const SESSION_SETUP: readonly string[] = [
  'SET NAMES utf8mb4 COLLATE utf8mb4_bin',
  `SET SESSION time_zone = '+00:00', SESSION sql_mode = '${SESSION_SQL_MODE}', SESSION innodb_lock_wait_timeout = ${SESSION_LOCK_WAIT_SECONDS}`,
  'SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED',
];

/** The server closes a connection after this much silence (docs/hosting-facts.md, surprise 2). */
export const SERVER_IDLE_LIMIT_MS = 20_000;

export interface PoolOptions {
  /** Max connections in this pool (default 10). */
  max?: number;
  /** Shown as `program_name` in the server's connection attributes. */
  applicationName?: string;
  /**
   * Called when a connection reports an error outside a query (the server closed it, for
   * example). Must not throw. The error has no `sql` property.
   */
  onError?: (err: Error) => void;
  /** A free connection is closed after this long (default 8 s; must stay well under 20 s). */
  idleTimeoutMs?: number;
  /** A connection idle for longer than this is pinged before it is handed out (default 3 s). */
  idleCheckMs?: number;
  /** How long the ping may take before the connection counts as dead (default 3 s). */
  pingTimeoutMs?: number;
  /** How long a caller waits for a working connection before a PoolError (default 10 s). */
  acquireTimeoutMs?: number;
  /**
   * Extra statements run on every new connection after SESSION_SETUP. For tests only (the test
   * helper uses it to let a suite create more than one user). Never set this in src/.
   */
  extraSessionSetup?: readonly string[];
  /**
   * Called with the text of every statement before it is sent, on the pooled connections and on
   * the dedicated ones opened through `databaseInfoOf()`. Throwing refuses the statement. For
   * tests only (the workspace-filter proof, test/helpers/workspace-filter.ts). Never set this in
   * src/.
   */
  beforeQuery?: (sql: string) => void;
  /** Kysely plugins for the handle. */
  plugins?: KyselyPlugin[];
}

export type PoolErrorKind = 'acquire_timeout' | 'session_setup' | 'closed';

/** The pool could not hand out a working connection. `kind` says why. */
export class PoolError extends Error {
  constructor(
    readonly kind: PoolErrorKind,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'PoolError';
  }
}

/** A query the MariaDB dialect refuses to compile or a value it refuses to bind. */
export class UnsupportedSqlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedSqlError';
  }
}

// ------------------------------------------------------------------------------------------------
// The connection URL
// ------------------------------------------------------------------------------------------------

export interface DatabaseTarget {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

const DATABASE_NAME_RE = /^[A-Za-z0-9_$-]{1,64}$/;

/** Why `url` is not a usable connection URL, or null when it is. Never mentions the password. */
export function databaseUrlProblem(url: string): string | null {
  if (/\s/.test(url) || !URL.canParse(url)) return 'is not a URL';
  const u = new URL(url);
  if (u.protocol !== 'mysql:' && u.protocol !== 'mariadb:') return 'must start with mysql:// or mariadb://';
  if (u.hostname === '') return 'has no host';
  if (u.username === '') return 'has no user';
  if (u.search !== '') return 'must not carry ?options (the driver would read them as settings)';
  if (u.hash !== '') return 'contains a # (percent-encode it as %23 if it is part of the password)';
  let database: string;
  try {
    database = decodeURIComponent(u.pathname.slice(1));
    decodeURIComponent(u.username);
    decodeURIComponent(u.password);
  } catch {
    return 'has a broken percent-encoding';
  }
  if (!DATABASE_NAME_RE.test(database)) return 'must name the database after the host, as in /cloudy';
  return null;
}

/**
 * Splits `mysql://USER:PASSWORD@HOST:PORT/DATABASE` (or `mariadb://`) into the parts the driver
 * needs, percent-decoded. The URL string itself is never handed to mysql2: mysql2 would turn
 * `?key=value` into driver options, including `multipleStatements`.
 */
export function parseDatabaseUrl(url: string): DatabaseTarget {
  const problem = databaseUrlProblem(url);
  if (problem) throw new Error(`database URL ${problem} (expected mysql://USER:PASSWORD@127.0.0.1:3306/DATABASE)`);
  const u = new URL(url);
  return {
    host: u.hostname.replace(/^\[(.*)\]$/, '$1'),
    port: u.port === '' ? 3306 : Number(u.port),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.slice(1)),
  };
}

/** Redacts the password of a connection URL for messages. */
export function redactDatabaseUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return '(invalid url)';
  }
}

// ------------------------------------------------------------------------------------------------
// Values and errors
// ------------------------------------------------------------------------------------------------

/**
 * Refuses a value mysql2 would write wrongly without saying so. The message never contains the
 * value (it may be a secret).
 */
export function assertBindable(value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new UnsupportedSqlError('an invalid Date cannot be bound as a parameter (MariaDB would store NULL)');
    return;
  }
  if (value instanceof Uint8Array) return;
  throw new UnsupportedSqlError(
    `${Array.isArray(value) ? 'an array' : 'an object'} cannot be bound as a parameter on MariaDB: ` +
      'write JSON columns with toJson(value), and pass lists to `in` as separate values',
  );
}

/** The parameter list as mysql2 types it. */
type BoundValues = (NonNullable<unknown> | null | undefined)[];

/** Checks every bound value and returns the list (a single value is treated as a list of one). */
function bindable(parameters: unknown): BoundValues {
  const list: BoundValues = parameters === undefined || parameters === null ? [] : Array.isArray(parameters) ? (parameters as BoundValues) : [parameters];
  for (const p of list) assertBindable(p);
  return list;
}

/**
 * The server's message without the input it quotes, for the error numbers whose message repeats
 * part of the statement or a value. Key, column and table names stay (`constraintOf()` reads
 * the key name of a duplicate entry). Any other number: the message as it is.
 */
function withoutQuotedInput(errno: number, message: string): string {
  switch (errno) {
    case 1064: {
      // "You have an error in your SQL syntax; … near '<up to 80 characters of the statement>' at line N"
      const near = message.indexOf(" near '");
      if (near === -1) return message;
      const line = / at line \d+$/.exec(message);
      return `${message.slice(0, near)} near '…'${line ? line[0] : ''}`;
    }
    case 1062: {
      // "Duplicate entry '<value>' for key '<name>'": the value may itself hold quotes and "for key".
      const m = /^([^']*)'[\s\S]*' for key ('[^']*')\s*$/.exec(message);
      return m ? `${m[1]}'…' for key ${m[2]}` : message;
    }
    case 1292: // Incorrect datetime value: '<value>' for column …; also "… incorrect DOUBLE value: '<value>'"
    case 1366: // Incorrect integer value: '<value>' for column …
    case 1367: // Illegal double '<value>' value found during parsing
    case 1411: // Incorrect datetime value: '<value>' for function str_to_date
    case 1525: // Incorrect DATE value: '<value>'
    case 1300: // Invalid utf8mb4 character string: '<first bytes of the value>'
    case 1690: {
      // BIGINT value is out of range in '<the expression, with its literals>'
      const first = message.indexOf("'");
      if (first === -1) return message;
      const tails = ["' for column ", "' for function ", "' value found "].map((t) => message.lastIndexOf(t)).filter((i) => i > first);
      const tail = tails.length ? message.slice(Math.max(...tails) + 1) : '';
      return `${message.slice(0, first)}'…'${tail}`;
    }
    default:
      return message;
  }
}

/**
 * Makes a driver error safe to log. Removes `err.sql` (the statement with its bound values) and,
 * for the server errors whose message quotes input (syntax error 1064, duplicate key 1062, bad
 * date or number 1292/1366 and their kin), replaces the quoted input by '…' in `message`,
 * `sqlMessage` and `stack`. Returns the same object.
 */
export function scrubDriverError<T>(err: T): T {
  if (typeof err !== 'object' || err === null) return err;
  const e = err as { sql?: unknown; errno?: unknown; message?: unknown; sqlMessage?: unknown; stack?: unknown };
  try {
    if ('sql' in e) delete e.sql;
    if (typeof e.errno === 'number' && e.errno > 0) {
      for (const quoted of [e.message, e.sqlMessage]) {
        if (typeof quoted !== 'string') continue;
        const clean = withoutQuotedInput(e.errno, quoted);
        if (clean === quoted) continue;
        // The same text stands in the message, in sqlMessage and in the first line of the stack.
        if (typeof e.message === 'string') e.message = e.message.split(quoted).join(clean);
        if (typeof e.sqlMessage === 'string') e.sqlMessage = e.sqlMessage.split(quoted).join(clean);
        if (typeof e.stack === 'string') e.stack = e.stack.split(quoted).join(clean);
      }
    }
  } catch {
    // A frozen error: nothing more to do.
  }
  return err;
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

type TypeCastFn = Extract<NonNullable<RawConnectionOptions['typeCast']>, (...args: never[]) => unknown>;

/**
 * TINYINT(1) columns are booleans. Only a real TINYINT(1) column: `SELECT 1`, EXISTS(...) and
 * comparisons are other integer types and stay numbers (compare them with `=== 1`).
 */
const typeCast: TypeCastFn = (field, next) => {
  if (field.type === 'TINY' && field.length === 1) {
    const text = field.string();
    return text === null ? null : text === '1';
  }
  return next();
};

function driverOptions(target: DatabaseTarget, applicationName: string): RawConnectionOptions {
  return {
    host: target.host,
    port: target.port,
    user: target.user,
    password: target.password,
    database: target.database,
    connectTimeout: 10_000,
    timezone: 'Z',
    dateStrings: false,
    decimalNumbers: true,
    supportBigNumbers: false,
    bigNumberStrings: false,
    multipleStatements: false,
    namedPlaceholders: false,
    // Literals and user variables compare like the utf8mb4_bin columns: exact in case and accents.
    // Trailing spaces are ignored in comparisons and unique keys (PAD SPACE), as for the columns.
    charset: 'UTF8MB4_BIN',
    // conn.end() on a pooled connection says goodbye to the server and leaves the pool (without
    // this mysql2 only releases it). Used to close idle connections without the server counting
    // an aborted client each time.
    gracefulEnd: true,
    // Belt and braces behind assertBindable(): an object can never expand into `key = value` SQL.
    stringifyObjects: true,
    typeCast,
    connectAttributes: { program_name: applicationName },
  };
}

type Callback = (err: Error | null) => void;

/** Runs the session statements one after another; stops at the first failure. */
function runSessionSetup(conn: RawConnection, statements: readonly string[], done: Callback): void {
  const step = (i: number): void => {
    const statement = statements[i];
    if (statement === undefined) return done(null);
    conn.query(statement, (err) => {
      if (err) return done(scrubDriverError(err));
      step(i + 1);
    });
  };
  step(0);
}

// ------------------------------------------------------------------------------------------------
// The pool
// ------------------------------------------------------------------------------------------------

/** What Kysely gets instead of the raw mysql2 connection: same calls, checked and scrubbed. */
class GuardedConnection implements MysqlPoolConnection {
  /** When the connection was last given back (or set up). */
  lastUsed = Date.now();
  /** The borrower changed the session (SET, a named lock, …): it must not reach the next one. */
  #changed = false;
  /** The borrower began a transaction and has not ended it. */
  #inTransaction = false;

  constructor(
    private readonly raw: RawPoolConnection,
    private readonly onRelease: (conn: GuardedConnection) => void,
    private readonly beforeQuery: ((sql: string) => void) | undefined,
  ) {}

  /**
   * Takes the connection out of the pool and closes it with the protocol's goodbye, so the
   * server does not count an aborted client (and log a warning) for every idle connection the
   * pool lets go. Falls back to dropping the socket if the goodbye is not through in 2 s.
   */
  evict(): void {
    const giveUp = setTimeout(() => this.raw.destroy(), 2_000);
    giveUp.unref();
    try {
      this.raw.end(() => clearTimeout(giveUp));
    } catch {
      clearTimeout(giveUp);
      this.raw.destroy();
    }
  }

  /** Notes what a statement leaves behind on the session. */
  #track(sql: string): void {
    const effect = sessionEffect(sql);
    if (effect === 'begin') this.#inTransaction = true;
    else if (effect === 'end') this.#inTransaction = false;
    else if (effect === 'change') this.#changed = true;
  }

  get config(): object {
    return this.raw.config;
  }

  get threadId(): number {
    return this.raw.threadId;
  }

  connect(callback?: (error: unknown) => void): void {
    // Already connected and set up by the pool.
    callback?.(null);
  }

  destroy(): void {
    this.raw.destroy();
  }

  release(): void {
    if (this.#changed || this.#inTransaction) {
      // The session is not as the pool set it up (a variable, a setting, a lock, an open
      // transaction): close it. The server rolls an open transaction back and frees the locks.
      this.evict();
      return;
    }
    this.lastUsed = Date.now();
    this.onRelease(this);
    this.raw.release();
  }

  query(
    sql: string,
    parameters: unknown,
    callback?: (error: unknown, result: never) => void,
  ): ReturnType<MysqlPoolConnection['query']> {
    const values = bindable(parameters);
    this.beforeQuery?.(sql);
    this.#track(sql);
    if (callback) {
      return this.raw.query(sql, values, (err: unknown, result: unknown) => {
        callback(err ? scrubDriverError(err) : err, result as never);
      }) as unknown as ReturnType<MysqlPoolConnection['query']>;
    }
    // Streaming: the error travels as an event. Our listener is added first, so the statement is
    // gone from the error before any consumer sees it.
    const query = this.raw.query(sql, values);
    query.on('error', (err: unknown) => void scrubDriverError(err));
    return query as unknown as ReturnType<MysqlPoolConnection['query']>;
  }
}

const LEADING_NOISE = /^(?:\s+|\/\*[\s\S]*?\*\/|--[^\n]*\n|#[^\n]*\n)*/;

/**
 * What a statement does to the session it runs on, as far as the pool must know: begins a
 * transaction, ends one, or changes something that outlives the statement.
 */
function sessionEffect(sql: string): 'begin' | 'end' | 'change' | null {
  const text = sql.replace(LEADING_NOISE, '').slice(0, 120).toLowerCase();
  if (/^(begin|start\s+transaction)\b/.test(text)) return 'begin';
  if (/^(commit|rollback)\b/.test(text)) {
    // ROLLBACK TO a savepoint stays inside the transaction; AND CHAIN starts the next one.
    return /^rollback\s+(work\s+)?to\b/.test(text) || /\band\s+chain\b/.test(text) ? null : 'end';
  }
  if (/^set\b/.test(text)) {
    // For one statement, or for the next transaction only: nothing stays.
    return /^set\s+(statement\b|transaction\b)/.test(text) ? null : 'change';
  }
  if (/^(use\b|lock\s+tables?\b|prepare\b|handler\b|xa\b|create\s+(or\s+replace\s+)?temporary\b)/.test(text)) return 'change';
  // A named lock taken on a pooled connection would be held by whoever borrows it next.
  if (/\bget_lock\s*\(/i.test(sql)) return 'change';
  // A user variable assigned without SET: `SELECT @x := 1`, `SELECT … INTO @x`.
  if (/@[\w$.]+\s*:=/.test(sql) || /\binto\s+@/i.test(sql)) return 'change';
  return null;
}

/** The pool Kysely uses. Nothing outside this file touches the mysql2 pool underneath. */
export interface CloudyPool extends MysqlPool {
  readonly database: string;
}

type GetCallback = (error: unknown, connection: MysqlPoolConnection) => void;

class GuardedPool implements CloudyPool {
  readonly database: string;
  readonly #raw: RawPool;
  readonly #guarded = new WeakMap<RawPoolConnection, GuardedConnection>();
  /** Set-up connections that are free right now. */
  readonly #idle = new Set<GuardedConnection>();
  readonly #sweep: NodeJS.Timeout;
  readonly #setup: readonly string[];
  readonly #idleCheckMs: number;
  readonly #pingTimeoutMs: number;
  readonly #acquireTimeoutMs: number;
  readonly #onError: ((err: Error) => void) | undefined;
  readonly #beforeQuery: ((sql: string) => void) | undefined;
  #closed = false;

  constructor(target: DatabaseTarget, opts: PoolOptions) {
    const max = Math.max(1, opts.max ?? 10);
    const idleTimeoutMs = opts.idleTimeoutMs ?? 8_000;
    this.database = target.database;
    this.#setup = [...SESSION_SETUP, ...(opts.extraSessionSetup ?? [])];
    this.#idleCheckMs = opts.idleCheckMs ?? 3_000;
    this.#pingTimeoutMs = opts.pingTimeoutMs ?? 3_000;
    this.#acquireTimeoutMs = opts.acquireTimeoutMs ?? 10_000;
    this.#onError = opts.onError;
    this.#beforeQuery = opts.beforeQuery;
    this.#raw = mysql.createPool({
      ...driverOptions(target, opts.applicationName ?? 'cloudy'),
      connectionLimit: max,
      // mysql2's own idle sweep stays off (maxIdle equal to the limit); see the file header.
      maxIdle: max,
      waitForConnections: true,
      queueLimit: 0,
    });
    // Close free connections long before the server does. The timer does not keep the process
    // alive; once the last connection is closed a script can end without calling destroy().
    this.#sweep = setInterval(() => {
      const now = Date.now();
      for (const conn of this.#idle) {
        if (now - conn.lastUsed > idleTimeoutMs) {
          this.#idle.delete(conn);
          conn.evict();
        }
      }
    }, 1_000);
    this.#sweep.unref();
  }

  getConnection(callback: GetCallback): void {
    if (this.#closed) {
      callback(new PoolError('closed', 'the database pool is closed'), undefined as never);
      return;
    }
    const deadline = Date.now() + this.#acquireTimeoutMs;
    let settled = false;
    let lastProblem: Error | undefined;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      callback(
        new PoolError(
          'acquire_timeout',
          `no working database connection within ${this.#acquireTimeoutMs} ms` +
            (lastProblem ? ` (last problem: ${lastProblem.message})` : ' (every connection is busy, or the server does not answer)'),
          lastProblem ? { cause: lastProblem } : undefined,
        ),
        undefined as never,
      );
    }, this.#acquireTimeoutMs);

    const finish = (err: Error | null, conn?: GuardedConnection): void => {
      if (settled) {
        // The caller gave up while we were waiting: the connection goes straight back.
        conn?.release();
        return;
      }
      settled = true;
      clearTimeout(timer);
      callback(err, conn as never);
    };

    const attempt = (): void => {
      this.#raw.getConnection((err, raw) => {
        if (err) return finish(scrubDriverError(asError(err)));
        const known = this.#guarded.get(raw);
        if (known) this.#idle.delete(known);
        if (settled) {
          // The caller gave up. A set-up connection goes back; a brand-new one is not worth keeping.
          if (known) known.release();
          else raw.destroy();
          return;
        }
        this.#prepare(raw, (problem, guarded) => {
          if (!problem && guarded) return finish(null, guarded);
          raw.destroy();
          if (problem instanceof PoolError) return finish(problem);
          // A dead connection: take another one, until the deadline.
          lastProblem = problem ?? undefined;
          if (settled || Date.now() >= deadline) return;
          attempt();
        });
      });
    };
    attempt();
  }

  /** Sets up a new connection, or checks one that has been idle. */
  #prepare(raw: RawPoolConnection, done: (problem: Error | null, guarded?: GuardedConnection) => void): void {
    const known = this.#guarded.get(raw);
    if (!known) {
      // mysql2 listens for 'error' once per pooled connection; a second one with no listener
      // would end the process.
      raw.on('error', (err: unknown) => {
        try {
          this.#onError?.(scrubDriverError(asError(err)));
        } catch {
          // onError must not throw; if it does, the process still must not die here.
        }
      });
      runSessionSetup(raw, this.#setup, (err) => {
        if (err) return done(new PoolError('session_setup', `could not set up a new database connection: ${err.message}`, { cause: err }));
        const guarded = new GuardedConnection(raw, (conn) => this.#idle.add(conn), this.#beforeQuery);
        this.#guarded.set(raw, guarded);
        // mysql2 takes a connection the server closed out of its pool by itself; forget it here too.
        const forget = (): void => void this.#idle.delete(guarded);
        raw.once('end', forget);
        raw.once('error', forget);
        done(null, guarded);
      });
      return;
    }
    if (Date.now() - known.lastUsed <= this.#idleCheckMs) return done(null, known);
    let answered = false;
    const timer = setTimeout(() => {
      if (answered) return;
      answered = true;
      done(new Error(`an idle connection did not answer a ping within ${this.#pingTimeoutMs} ms`));
    }, this.#pingTimeoutMs);
    raw.ping((err) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      if (err) return done(scrubDriverError(asError(err)));
      done(null, known);
    });
  }

  end(callback: (error: unknown) => void): void {
    if (this.#closed) return callback(null);
    this.#closed = true;
    clearInterval(this.#sweep);
    this.#idle.clear();
    this.#raw.end((err) => callback(err ? scrubDriverError(err) : null));
  }
}

/** Opens the pool for `url`. Connections are made on demand. */
export function createPool(url: string, opts: PoolOptions = {}): CloudyPool {
  return new GuardedPool(parseDatabaseUrl(url), opts);
}

// ------------------------------------------------------------------------------------------------
// A connection of one's own (named locks, the migration runner)
// ------------------------------------------------------------------------------------------------

export interface DedicatedResult {
  /** Rows of a statement that returns rows; empty otherwise. */
  rows: Record<string, unknown>[];
  /** Rows matched by an UPDATE/DELETE/INSERT; 0 for a statement that returns rows. */
  affectedRows: number;
}

/**
 * One connection outside the pool, set up like the pooled ones. For work that must stay on one
 * session: a named lock (it dies with its connection) and the migration runner.
 */
export interface DedicatedConnection {
  readonly threadId: number;
  /** False once the connection is closed, by us or by the server. */
  readonly open: boolean;
  run(sql: string, parameters?: readonly unknown[]): Promise<DedicatedResult>;
  /** Called once if the connection is lost (not when `close()`/`destroy()` is called here). */
  onLost(listener: (err: Error) => void): void;
  /** Says goodbye to the server; falls back to dropping the socket. Never throws. */
  close(): Promise<void>;
  destroy(): void;
}

export interface DedicatedConnectionOptions {
  applicationName?: string;
  extraSessionSetup?: readonly string[];
  /** See PoolOptions.beforeQuery (tests only). */
  beforeQuery?: (sql: string) => void;
}

class Dedicated implements DedicatedConnection {
  #open = true;
  #closedByUs = false;
  #lostWith: Error | undefined;
  readonly #listeners: ((err: Error) => void)[] = [];

  constructor(
    private readonly raw: RawConnection,
    private readonly beforeQuery: ((sql: string) => void) | undefined,
  ) {
    const lost = (err: Error): void => {
      if (!this.#open) return;
      this.#open = false;
      if (this.#closedByUs) return;
      this.#lostWith = err;
      for (const listener of this.#listeners.splice(0)) {
        try {
          listener(err);
        } catch {
          // A listener must not break the others.
        }
      }
    };
    raw.on('error', (err: unknown) => lost(scrubDriverError(asError(err))));
    raw.on('end', () => lost(new Error('the database connection was closed')));
  }

  get threadId(): number {
    return this.raw.threadId;
  }

  get open(): boolean {
    return this.#open;
  }

  run(sql: string, parameters: readonly unknown[] = []): Promise<DedicatedResult> {
    return new Promise((resolve, reject) => {
      let values: BoundValues;
      try {
        values = bindable([...parameters]);
        this.beforeQuery?.(sql);
      } catch (err) {
        reject(asError(err));
        return;
      }
      if (!this.#open) {
        reject(this.#lostWith ?? new Error('the database connection is closed'));
        return;
      }
      this.raw.query(sql, values, (err: unknown, result: unknown) => {
        if (err) return reject(scrubDriverError(asError(err)));
        if (Array.isArray(result)) return resolve({ rows: result as Record<string, unknown>[], affectedRows: 0 });
        const affected = (result as { affectedRows?: number } | null)?.affectedRows;
        resolve({ rows: [], affectedRows: typeof affected === 'number' ? affected : 0 });
      });
    });
  }

  onLost(listener: (err: Error) => void): void {
    if (this.#lostWith) {
      listener(this.#lostWith);
      return;
    }
    if (this.#open) this.#listeners.push(listener);
  }

  close(): Promise<void> {
    if (!this.#open) return Promise.resolve();
    this.#closedByUs = true;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.raw.destroy();
        this.#open = false;
        resolve();
      }, 2_000);
      this.raw.end(() => {
        clearTimeout(timer);
        this.#open = false;
        resolve();
      });
    });
  }

  destroy(): void {
    this.#closedByUs = true;
    this.#open = false;
    this.raw.destroy();
  }
}

/** Opens one connection outside the pool and sets it up. Remember to `close()` it. */
export function openDedicatedConnection(urlOrTarget: string | DatabaseTarget, opts: DedicatedConnectionOptions = {}): Promise<DedicatedConnection> {
  const target = typeof urlOrTarget === 'string' ? parseDatabaseUrl(urlOrTarget) : urlOrTarget;
  return new Promise((resolve, reject) => {
    const raw = mysql.createConnection(driverOptions(target, opts.applicationName ?? 'cloudy'));
    let settled = false;
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      raw.destroy();
      reject(scrubDriverError(asError(err)));
    };
    // Until the wrapper below takes over, an error must not go unheard.
    raw.on('error', fail);
    raw.connect((connectErr) => {
      if (connectErr) return fail(connectErr);
      runSessionSetup(raw, [...SESSION_SETUP, ...(opts.extraSessionSetup ?? [])], (setupErr) => {
        if (setupErr) return fail(new PoolError('session_setup', `could not set up a new database connection: ${setupErr.message}`, { cause: setupErr }));
        if (settled) return;
        settled = true;
        raw.removeListener('error', fail);
        resolve(new Dedicated(raw, opts.beforeQuery));
      });
    });
  });
}

// ------------------------------------------------------------------------------------------------
// The Kysely dialect
// ------------------------------------------------------------------------------------------------

/** What `databaseInfoOf()` knows about the database behind a Kysely handle. */
export interface DatabaseInfo {
  /** The database (schema) name, as in the URL. */
  readonly database: string;
  /** Opens a connection of its own to the same database (see DedicatedConnection). */
  openDedicated(opts?: DedicatedConnectionOptions): Promise<DedicatedConnection>;
}

class MariaDbAdapter extends MysqlAdapter {
  constructor(readonly info: DatabaseInfo) {
    super();
  }

  /** INSERT … RETURNING and DELETE … RETURNING exist on MariaDB (Kysely's MySQL adapter says no). */
  override get supportsReturning(): boolean {
    return true;
  }
}

class MariaDbQueryCompiler extends MysqlQueryCompiler {
  protected override visitUpdateQuery(node: UpdateQueryNode): void {
    if (node.returning) {
      throw new UnsupportedSqlError(
        'UPDATE … RETURNING does not exist on MariaDB: run the update, then read the row again in the same transaction by workspace_id and id',
      );
    }
    super.visitUpdateQuery(node);
  }

  protected override visitDeleteQuery(node: DeleteQueryNode): void {
    if (node.returning && (node.orderBy || node.limit)) {
      throw new UnsupportedSqlError(
        'DELETE … RETURNING with ORDER BY or LIMIT: Kysely writes RETURNING before them and MariaDB wants it last. Write this statement as a raw sql template',
      );
    }
    super.visitDeleteQuery(node);
  }

  protected override visitOnConflict(_node: OnConflictNode): void {
    throw new UnsupportedSqlError(
      'ON CONFLICT does not exist on MariaDB: use onDuplicateKeyUpdate(...), or insert and catch a duplicate key (isDuplicateKey) when the code must know which happened',
    );
  }

  protected override appendValue(parameter: unknown): void {
    assertBindable(parameter);
    super.appendValue(parameter);
  }

  protected override appendImmediateValue(value: unknown): void {
    if (value instanceof Date) {
      throw new UnsupportedSqlError('a Date cannot be written as a literal on MariaDB (it would become an ISO string the server refuses): bind it as a parameter');
    }
    super.appendImmediateValue(value);
  }
}

/** Kysely's MySQL dialect, corrected for MariaDB 11.8 (see the file header). */
export class MariaDbDialect extends MysqlDialect {
  readonly #info: DatabaseInfo;

  constructor(config: ConstructorParameters<typeof MysqlDialect>[0], info: DatabaseInfo) {
    super(config);
    this.#info = info;
  }

  override createAdapter(): MysqlAdapter {
    return new MariaDbAdapter(this.#info);
  }

  override createQueryCompiler(): QueryCompiler {
    return new MariaDbQueryCompiler();
  }
}

/** The Kysely instance over one pool. The pool is opened at the first query. */
export function createKysely(url: string, opts: PoolOptions = {}): Kysely<DB> {
  const target = parseDatabaseUrl(url);
  const info: DatabaseInfo = {
    database: target.database,
    openDedicated: (dedicated = {}) =>
      openDedicatedConnection(target, {
        applicationName: dedicated.applicationName ?? opts.applicationName ?? 'cloudy',
        extraSessionSetup: dedicated.extraSessionSetup ?? opts.extraSessionSetup ?? [],
        ...(opts.beforeQuery ? { beforeQuery: opts.beforeQuery } : {}),
      }),
  };
  return new Kysely<DB>({
    // Lazy: a script that never runs a query opens no pool, so nothing keeps the process alive.
    dialect: new MariaDbDialect({ pool: async () => new GuardedPool(target, opts) }, info),
    ...(opts.plugins ? { plugins: opts.plugins } : {}),
  });
}

/**
 * The database behind a Kysely handle made by `createKysely` (the root instance, a transaction or
 * a handle with extra plugins: they share one adapter).
 */
export function databaseInfoOf(db: Kysely<DB>): DatabaseInfo {
  const adapter = db.getExecutor().adapter;
  if (!(adapter instanceof MariaDbAdapter)) throw new Error('this database handle was not created by createKysely()');
  return adapter.info;
}
