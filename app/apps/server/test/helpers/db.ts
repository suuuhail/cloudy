/**
 * Temporary databases for integration tests (first-run.md §13.3).
 *
 * Each call creates a fresh database on the dev Postgres server (`npm run db:start`), applies every
 * migration as the owner role, optionally installs the pg-boss schema and queues, and returns Kysely
 * instances for the owner, app (RLS) and worker (BYPASSRLS) roles. `drop()` destroys the pools and
 * drops the database (`with (force)`).
 *
 *   import { useTestDatabase } from '../helpers/db';
 *   const tdb = useTestDatabase();                 // beforeAll create / afterAll drop
 *   it('…', async () => { await tdb().dbs.app.selectFrom('workspace')… });
 *
 * Or manually: `const t = await createTestDatabase(); try { … } finally { await t.drop(); }`.
 *
 * The server is found through TEST_DATABASE_URL, else DATABASE_URL from .env/env, else the dev default.
 * Databases are named `cc_test_<time>_<random>`; ones older than 2 hours (crashed runs) are dropped.
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll } from 'vitest';
import { readEnvSources } from '../../src/config/index';
import { createDatabases, type Databases } from '../../src/db/index';
import { migrate } from '../../src/db/migrate';
import { installQueues } from '../../src/engine/queues';

const DEFAULT_OWNER_URL = 'postgres://cloudclipp_owner:cloudclipp@127.0.0.1:54329/cloudclipp';
const PREFIX = 'cc_test_';
const STALE_MS = 2 * 3600 * 1000;

export interface TestDatabase {
  name: string;
  ownerUrl: string;
  appUrl: string;
  workerUrl: string;
  dbs: Databases;
  drop(): Promise<void>;
}

export interface CreateTestDatabaseOptions {
  /** Install the pg-boss schema and cc.* queues (engine/media tests). Default false. */
  queues?: boolean;
  /** Pool sizes (defaults are small: tests run in parallel). */
  appMax?: number;
  workerMax?: number;
}

function serverOwnerUrl(): string {
  const env = readEnvSources();
  return env.TEST_DATABASE_URL || env.DATABASE_URL || DEFAULT_OWNER_URL;
}

function withDatabase(url: string, db: string, user?: { name: string; password: string }): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  if (user) {
    u.username = user.name;
    u.password = user.password;
  }
  return u.toString();
}

async function adminQuery(ownerUrl: string, text: string): Promise<pg.QueryResult> {
  const client = new pg.Client({ connectionString: withDatabase(ownerUrl, 'postgres'), application_name: 'cloudclipp-test-admin' });
  await client.connect();
  try {
    return await client.query(text);
  } finally {
    await client.end();
  }
}

async function dropStale(ownerUrl: string): Promise<void> {
  const res = await adminQuery(ownerUrl, `select datname from pg_database where datname like '${PREFIX}%'`);
  const now = Date.now();
  for (const row of res.rows as { datname: string }[]) {
    const ts = Number.parseInt(row.datname.slice(PREFIX.length).split('_')[0] ?? '', 36);
    if (Number.isFinite(ts) && now - ts > STALE_MS) {
      await adminQuery(ownerUrl, `drop database if exists ${pg.escapeIdentifier(row.datname)} with (force)`).catch(() => undefined);
    }
  }
}

export async function createTestDatabase(opts: CreateTestDatabaseOptions = {}): Promise<TestDatabase> {
  const base = serverOwnerUrl();
  await dropStale(base).catch(() => undefined);
  const name = `${PREFIX}${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
  await adminQuery(base, `create database ${pg.escapeIdentifier(name)} encoding 'UTF8' template template0`);

  const ownerUrl = withDatabase(base, name);
  // Role passwords are the dev defaults created by migration 0001.
  const appUrl = withDatabase(base, name, { name: 'cloudclipp_app', password: 'cloudclipp' });
  const workerUrl = withDatabase(base, name, { name: 'cloudclipp_worker', password: 'cloudclipp' });

  try {
    await migrate(ownerUrl);
    if (opts.queues) await installQueues(workerUrl);
  } catch (err) {
    await adminQuery(base, `drop database if exists ${pg.escapeIdentifier(name)} with (force)`).catch(() => undefined);
    throw err;
  }

  const dbs = createDatabases({ ownerUrl, appUrl, workerUrl }, { appMax: opts.appMax ?? 4, workerMax: opts.workerMax ?? 4, ownerMax: 2 });
  let dropped = false;
  return {
    name,
    ownerUrl,
    appUrl,
    workerUrl,
    dbs,
    async drop() {
      if (dropped) return;
      dropped = true;
      await dbs.destroy();
      await adminQuery(base, `drop database if exists ${pg.escapeIdentifier(name)} with (force)`);
    },
  };
}

/** Vitest hook pair: a database for the whole test file. Call the returned getter inside tests. */
export function useTestDatabase(opts: CreateTestDatabaseOptions = {}): () => TestDatabase {
  let t: TestDatabase | undefined;
  beforeAll(async () => {
    t = await createTestDatabase(opts);
  });
  afterAll(async () => {
    await t?.drop();
  });
  return () => {
    if (!t) throw new Error('test database not ready (use it inside tests or hooks)');
    return t;
  };
}
