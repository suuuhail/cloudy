/**
 * Temporary databases for tests.
 *
 * Each call creates a fresh database on the dev MariaDB (`npm run db:start`), builds it with the
 * real `migrate()`, and returns database handles. `drop()` closes the pools and drops the
 * database.
 *
 *   import { useTestDatabase } from '../helpers/db';
 *   const tdb = useTestDatabase();                 // beforeAll create / afterAll drop
 *   it('…', async () => { await tdb().dbs.app.selectFrom('channel').where('workspace_id', '=', ws)… });
 *
 * Or by hand: `const t = await createTestDatabase(); try { … } finally { await t.drop(); }`.
 *
 * The three handles:
 * - `dbs.app` and `dbs.worker` are what the code under test uses: one handle over one pool, as in
 *   production. That pool carries the workspace-filter check (./workspace-filter.ts): the text of
 *   every statement is read on its way to the server, whatever built it (the query builder, a raw
 *   template, `CompiledQuery.raw`, a handle without plugins, a dedicated connection opened from
 *   the handle), and a statement on a tenant table without a `workspace_id` condition fails the
 *   test. It is on by default; `{ workspaceFilter: false }` switches it off for one test file
 *   while that area is being converted.
 * - `dbs.owner` is the test's own handle: a second, small pool without the check, for setting
 *   rows up and looking at them across workspaces. Same database, same user (there are no roles
 *   on MariaDB). Code under src/ never uses it (a static test checks).
 *
 * The server is found through TEST_DATABASE_URL, else DATABASE_URL (when it is a mysql:// URL),
 * else the dev default. Its user must be allowed to create databases (root on the dev server).
 *
 * Databases are named `cc_test_<time>_<random>`. While a test database is in use its process
 * holds the server-wide lock `cloudy-test:<name>`. A run that is killed (Ctrl+C, a crashed
 * worker) cannot drop its databases, but its locks die with it: the next run drops every
 * `cc_test_` database of exactly that name form whose lock is free and that is older than a
 * minute. Nothing else on the server is touched, whatever it is called.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll } from 'vitest';
import { DEV_DATABASE_URL, readEnvSources } from '../../src/config/index';
import { createDatabases, type Databases } from '../../src/db/index';
import { migrate } from '../../src/db/migrate';
import { databaseUrlProblem, openDedicatedConnection, parseDatabaseUrl, type DedicatedConnection } from '../../src/db/pool';
import { createWorkspaceFilter, type WorkspaceFilter } from './workspace-filter';

const PREFIX = 'cc_test_';
/** Exactly the names this helper makes: the time in base 36 (8 or 9 characters), then 8 hex digits. */
const NAME_RE = /^cc_test_([0-9a-z]{8,9})_[0-9a-f]{8}$/;
/** A leftover is dropped once it is this old (and nobody holds its lock). */
const LEFTOVER_MS = 60_000;
/** No test database was made before this; a "time" before it is some other word. */
const EARLIEST = Date.UTC(2024, 0, 1);

/** The lock a process holds for as long as it uses the test database `name`. */
export const testDatabaseLockName = (name: string): string => `cloudy-test:${name}`;

/**
 * When the test database `name` was made, or null when the name is not one of ours (wrong form,
 * or a "time" that is before 2024 or in the future).
 */
export function testDatabaseCreatedAt(name: string, now = Date.now()): number | null {
  const m = NAME_RE.exec(name);
  if (!m?.[1]) return null;
  const at = Number.parseInt(m[1], 36);
  return Number.isSafeInteger(at) && at >= EARLIEST && at <= now ? at : null;
}

export interface TestDatabase {
  name: string;
  /** The connection URL of this database. */
  url: string;
  /** The same URL three times: kept so tests written for the three Postgres roles still read. */
  ownerUrl: string;
  appUrl: string;
  workerUrl: string;
  dbs: Databases;
  /** The workspace-filter check on the pool behind `dbs.app` / `dbs.worker` (see the file header). */
  workspaceFilter: WorkspaceFilter;
  drop(): Promise<void>;
}

export interface CreateTestDatabaseOptions {
  /** Kept for the old call sites; the job queue is a table now, so there is nothing to install. */
  queues?: boolean;
  /** Size of the pool behind `dbs.app` / `dbs.worker`: appMax + workerMax (defaults 4 + 4), unless `max` is given. */
  appMax?: number;
  workerMax?: number;
  max?: number;
  /**
   * The workspace-filter check on the pool behind `dbs.app` and `dbs.worker`. Default true. Pass false to switch
   * it off for one test file (and say why in a comment next to it).
   */
  workspaceFilter?: boolean;
  /**
   * Let every connection of this database add users after the first (the single-owner trigger
   * reads a session variable, and a pool has many sessions). For suites that sign up more than
   * one user through the API. For a single extra row, `createUser()` in ./rows.ts is enough.
   */
  allowAdditionalUsers?: boolean;
}

/** The server tests run on: any database of it will do, only host and user are used. */
export function testServerUrl(): string {
  const env = readEnvSources();
  if (env.TEST_DATABASE_URL) return env.TEST_DATABASE_URL;
  // While the port is under way a developer's .env may still hold the old postgres:// URL.
  if (env.DATABASE_URL && databaseUrlProblem(env.DATABASE_URL) === null) return env.DATABASE_URL;
  return DEV_DATABASE_URL;
}

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

/** A connection to the server that depends on no database of ours existing. */
async function adminConnection(serverUrl: string): Promise<DedicatedConnection> {
  const target = parseDatabaseUrl(serverUrl);
  try {
    return await openDedicatedConnection({ ...target, database: 'information_schema' }, { applicationName: 'cloudy-test-admin' });
  } catch (err) {
    throw new Error(`The test MariaDB is not answering on ${target.host}:${target.port} (${err instanceof Error ? err.message : String(err)}). Start it with: npm run db:start`, {
      cause: err,
    });
  }
}

async function admin(serverUrl: string, statement: string): Promise<Record<string, unknown>[]> {
  const conn = await adminConnection(serverUrl);
  try {
    return (await conn.run(statement)).rows;
  } finally {
    await conn.close();
  }
}

/**
 * Drops the test databases that crashed or killed runs left behind: our name form, older than a
 * minute, and nobody holding the database's lock. Returns the names it dropped.
 */
export async function dropLeftoverTestDatabases(serverUrl = testServerUrl()): Promise<string[]> {
  const conn = await adminConnection(serverUrl);
  const dropped: string[] = [];
  try {
    // `_` is a LIKE wildcard: escaped, so only names that start with our prefix come back.
    const rows = (await conn.run("SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE 'cc\\\\_test\\\\_%'")).rows;
    const now = Date.now();
    for (const row of rows) {
      const name = String(row.name);
      const createdAt = testDatabaseCreatedAt(name, now);
      if (createdAt === null || now - createdAt < LEFTOVER_MS) continue;
      // 1 = nobody holds it. A run that still uses the database holds it (0); NULL = the server could not say.
      const free = (await conn.run('SELECT IS_FREE_LOCK(?) AS free', [testDatabaseLockName(name)])).rows[0]?.free;
      if (Number(free) !== 1) continue;
      await conn.run(`DROP DATABASE IF EXISTS \`${name}\``).then(
        () => dropped.push(name),
        () => undefined,
      );
    }
  } finally {
    await conn.close();
  }
  return dropped;
}

/**
 * Takes the lock that marks `name` as in use and keeps its connection alive (the server closes a
 * silent connection after 20 s, and the lock would go with it). The timer does not keep the
 * process running; when the process ends, however it ends, the lock is gone.
 */
async function holdTestDatabase(serverUrl: string, name: string): Promise<() => Promise<void>> {
  const conn = await adminConnection(serverUrl);
  try {
    const got = (await conn.run('SELECT GET_LOCK(?, 0) AS got', [testDatabaseLockName(name)])).rows[0]?.got;
    if (Number(got) !== 1) throw new Error(`could not mark the test database ${name} as in use`);
  } catch (err) {
    conn.destroy();
    throw err;
  }
  const beat = setInterval(() => void conn.run('SELECT 1').catch(() => undefined), 5_000);
  beat.unref();
  return async () => {
    clearInterval(beat);
    // Released by name first: the server lets go of a closed connection's locks a moment after
    // the close has returned here, and on a busy server that moment can be long.
    await conn.run('SELECT RELEASE_LOCK(?)', [testDatabaseLockName(name)]).catch(() => undefined);
    await conn.close();
  };
}

export interface EmptyTestDatabase {
  name: string;
  url: string;
  drop(): Promise<void>;
}

/** A new database with nothing in it (for the tests of the migration runner itself). */
export async function createEmptyTestDatabase(): Promise<EmptyTestDatabase> {
  const server = testServerUrl();
  await dropLeftoverTestDatabases(server).catch(() => undefined);
  const name = `${PREFIX}${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
  // The lock first, then the database: there is no moment at which it exists unmarked.
  const letGo = await holdTestDatabase(server, name);
  try {
    await admin(server, `CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  } catch (err) {
    await letGo();
    throw err;
  }
  let dropped = false;
  return {
    name,
    url: withDatabase(server, name),
    async drop() {
      if (dropped) return;
      dropped = true;
      try {
        await admin(server, `DROP DATABASE IF EXISTS \`${name}\``);
      } finally {
        await letGo();
      }
    },
  };
}

export async function createTestDatabase(opts: CreateTestDatabaseOptions = {}): Promise<TestDatabase> {
  const empty = await createEmptyTestDatabase();
  try {
    await migrate(empty.url);
  } catch (err) {
    await empty.drop().catch(() => undefined);
    throw err;
  }

  const workspaceFilter = createWorkspaceFilter({ database: empty.name, enabled: opts.workspaceFilter ?? true });
  const session = opts.allowAdditionalUsers ? { extraSessionSetup: ["SET @cloudy_allow_additional_users = 'on'"] } : {};
  let dbs: Databases;
  try {
    // What the code under test gets: one pool, read by the workspace-filter check below Kysely.
    const checked = createDatabases(empty.url, {
      max: opts.max ?? (opts.appMax ?? 4) + (opts.workerMax ?? 4),
      beforeQuery: workspaceFilter.beforeQuery,
      ...session,
    });
    // The test's own handle: its own small pool, same database and user, no check.
    const own = createDatabases(empty.url, { max: 3, ...session });
    dbs = {
      owner: own.owner,
      app: checked.app,
      worker: checked.worker,
      url: empty.url,
      async destroy() {
        await checked.destroy();
        await own.destroy();
      },
    };
  } catch (err) {
    await empty.drop().catch(() => undefined);
    throw err;
  }

  let dropped = false;
  return {
    name: empty.name,
    url: empty.url,
    ownerUrl: empty.url,
    appUrl: empty.url,
    workerUrl: empty.url,
    dbs,
    workspaceFilter,
    async drop() {
      if (dropped) return;
      dropped = true;
      await dbs.destroy();
      await empty.drop();
    },
  };
}

/**
 * Vitest hook pair: a database for the whole test file. Call the returned getter inside tests.
 * After every test it fails the test if a query broke the workspace-filter rule, also when the
 * code under test caught the error.
 */
export function useTestDatabase(opts: CreateTestDatabaseOptions = {}): () => TestDatabase {
  let t: TestDatabase | undefined;
  beforeAll(async () => {
    t = await createTestDatabase(opts);
  });
  afterEach(() => {
    t?.workspaceFilter.assertClean();
  });
  afterAll(async () => {
    await t?.drop();
  });
  return () => {
    if (!t) throw new Error('test database not ready (use it inside tests or hooks)');
    return t;
  };
}
