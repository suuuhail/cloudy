/**
 * Helper for the tests in this folder that speak to MariaDB below the app's own pool: a database
 * per test file, built by the real `migrate()` (test/helpers/db.ts), plus plain mysql2
 * connections to it.
 *
 * The plain connections return dates as text (`dateStrings`), so a test can look at exactly what
 * the server stored. They are set up like Cloudy's own connections otherwise: UTC, READ
 * COMMITTED, byte-exact collation. Tests of what the app's pool does use `tdb().dbs` instead.
 */
import mysql, { type Connection } from 'mysql2/promise';
import { afterAll, beforeAll } from 'vitest';
import { ERRNO } from '../../src/db/errors';
import { parseDatabaseUrl, SESSION_SETUP } from '../../src/db/pool';
import { createTestDatabase, type CreateTestDatabaseOptions, type TestDatabase } from '../helpers/db';

export interface MariaTestDb extends TestDatabase {
  /** A new plain connection to the test database. Closed automatically after the file. */
  connect(): Promise<Connection>;
}

export async function openPlainConnection(url: string): Promise<Connection> {
  const conn = await mysql.createConnection({ ...parseDatabaseUrl(url), dateStrings: true, timezone: 'Z', charset: 'UTF8MB4_BIN' });
  for (const statement of SESSION_SETUP) await conn.query(statement);
  return conn;
}

export function useMariaDb(opts: CreateTestDatabaseOptions = {}): () => MariaTestDb {
  let db: MariaTestDb | null = null;
  const opened: Connection[] = [];

  beforeAll(async () => {
    const t = await createTestDatabase(opts);
    db = {
      ...t,
      connect: async () => {
        const c = await openPlainConnection(t.url);
        opened.push(c);
        return c;
      },
    };
  });

  afterAll(async () => {
    for (const c of opened) await c.end().catch(() => c.destroy());
    await db?.drop();
  });

  return () => {
    if (!db) throw new Error('useMariaDb(): the database is only available inside tests');
    return db;
  };
}

/** The error number MariaDB refused a statement with, or null if it was accepted. */
export async function refusal(run: () => Promise<unknown>): Promise<{ errno: number; message: string } | null> {
  try {
    await run();
    return null;
  } catch (err) {
    const e = err as { errno?: number; message?: string };
    return { errno: e.errno ?? -1, message: e.message ?? String(err) };
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const ER_DUP_ENTRY = ERRNO.duplicateKey;
export const ER_NO_REFERENCED_ROW = ERRNO.foreignKeyChild;
export const ER_ROW_IS_REFERENCED = ERRNO.foreignKeyParent;
export const ER_SIGNAL = ERRNO.signal;
export const ER_DEADLOCK = ERRNO.deadlock;
export const ER_CONSTRAINT_FAILED = ERRNO.checkViolation;
