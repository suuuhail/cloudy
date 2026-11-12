/**
 * Database access (first-run.md §5-6).
 *
 * Three Kysely instances, one per role:
 * - `owner`  (DATABASE_URL): migrations, doctor checks, test setup. Superuser in dev.
 * - `app`    (APP_DATABASE_URL): API request handling. Subject to RLS: always go through
 *            `withWorkspace()` (or `withUser()` to resolve memberships).
 * - `worker` (WORKER_DATABASE_URL): engine, jobs, sweeper. BYPASSRLS: always filter by ids you own.
 *
 * `main.ts` calls `setDatabases(createDatabases(...))` once; route handlers then use
 * `withWorkspace(c.var.workspaceId, async (trx) => ...)`. Tests create their own with the helpers in
 * test/helpers/db.ts and either pass them explicitly (`withWorkspaceOn`) or `setDatabases()`.
 */
import { sql, type Kysely, type Transaction } from 'kysely';
import { createKysely, type PoolOptions } from './pool';
import type { DB } from './types';

export type { DB } from './types';
export type Trx = Transaction<DB>;
/** Anything that can run a query: the root instance or a transaction. */
export type Queryable = Kysely<DB> | Transaction<DB>;

export interface DatabaseUrls {
  ownerUrl: string;
  appUrl: string;
  workerUrl: string;
}

export interface Databases {
  owner: Kysely<DB>;
  app: Kysely<DB>;
  worker: Kysely<DB>;
  urls: DatabaseUrls;
  destroy(): Promise<void>;
}

export interface CreateDatabasesOptions {
  appMax?: number;
  workerMax?: number;
  ownerMax?: number;
  onError?: PoolOptions['onError'];
}

export function createDatabases(urls: DatabaseUrls, opts: CreateDatabasesOptions = {}): Databases {
  const owner = createKysely(urls.ownerUrl, { max: opts.ownerMax ?? 2, applicationName: 'cloudclipp-owner', onError: opts.onError });
  const app = createKysely(urls.appUrl, { max: opts.appMax ?? 10, applicationName: 'cloudclipp-app', onError: opts.onError });
  const worker = createKysely(urls.workerUrl, { max: opts.workerMax ?? 10, applicationName: 'cloudclipp-worker', onError: opts.onError });
  let destroyed = false;
  return {
    owner,
    app,
    worker,
    urls,
    async destroy() {
      if (destroyed) return;
      destroyed = true;
      await Promise.allSettled([owner.destroy(), app.destroy(), worker.destroy()]);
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

/**
 * Runs `fn` in a transaction scoped to one workspace on the given database:
 * `select set_config('app.workspace_id', id, true)` first, so RLS policies see only that workspace.
 * Pass `userId` to also set `app.user_id` (membership-based policies).
 */
export async function withWorkspaceOn<T>(
  db: Kysely<DB>,
  workspaceId: string,
  fn: (trx: Trx) => Promise<T>,
  opts: { userId?: string } = {},
): Promise<T> {
  if (!isUuid(workspaceId)) throw new Error('withWorkspace: workspaceId must be a uuid');
  return db.transaction().execute(async (trx) => {
    await sql`select set_config('app.workspace_id', ${workspaceId}, true)`.execute(trx);
    if (opts.userId !== undefined) await sql`select set_config('app.user_id', ${opts.userId}, true)`.execute(trx);
    return fn(trx);
  });
}

/** `withWorkspaceOn(appDb(), ...)`: the default for API route handlers (first-run.md §6). */
export function withWorkspace<T>(workspaceId: string, fn: (trx: Trx) => Promise<T>, opts: { userId?: string } = {}): Promise<T> {
  return withWorkspaceOn(appDb(), workspaceId, fn, opts);
}

/** Runs `fn` with only `app.user_id` set: the user's memberships and their workspaces are visible. */
export async function withUserOn<T>(db: Kysely<DB>, userId: string, fn: (trx: Trx) => Promise<T>): Promise<T> {
  if (!userId) throw new Error('withUser: userId is required');
  return db.transaction().execute(async (trx) => {
    await sql`select set_config('app.user_id', ${userId}, true)`.execute(trx);
    return fn(trx);
  });
}

export function withUser<T>(userId: string, fn: (trx: Trx) => Promise<T>): Promise<T> {
  return withUserOn(appDb(), userId, fn);
}

/** Serialises a value for a jsonb column (see the note in db/types.ts). */
export function toJson(value: unknown): string {
  return JSON.stringify(value ?? null);
}

/** Database server time (use for ledger timestamps to avoid clock skew between processes). */
export async function dbNow(db: Queryable): Promise<Date> {
  const r = await sql<{ now: Date }>`select now() as now`.execute(db);
  const row = r.rows[0];
  if (!row) throw new Error('select now() returned no row');
  return row.now;
}
