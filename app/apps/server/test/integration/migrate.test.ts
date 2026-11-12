/**
 * The migration runner (first-run.md §5): boot refuses while migrations are pending; migrate is
 * idempotent and serialised.
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { readEnvSources } from '../../src/config/index';
import { assertMigrationsCurrent, migrate, migrationStatus, PendingMigrationsError } from '../../src/db/migrate';

const base = readEnvSources().TEST_DATABASE_URL || readEnvSources().DATABASE_URL || 'postgres://cloudclipp_owner:cloudclipp@127.0.0.1:54329/cloudclipp';
const name = `cc_test_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
const url = (() => {
  const u = new URL(base);
  u.pathname = `/${name}`;
  return u.toString();
})();

async function admin(sql: string) {
  const u = new URL(base);
  u.pathname = '/postgres';
  const c = new pg.Client({ connectionString: u.toString() });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

afterAll(async () => {
  await admin(`drop database if exists ${pg.escapeIdentifier(name)} with (force)`);
});

describe('migration runner', () => {
  it('refuses to boot on pending migrations, then applies them once, even concurrently', async () => {
    await admin(`create database ${pg.escapeIdentifier(name)} encoding 'UTF8' template template0`);
    await expect(assertMigrationsCurrent(url)).rejects.toBeInstanceOf(PendingMigrationsError);
    await expect(assertMigrationsCurrent(url)).rejects.toThrow(/npm run migrate/);

    const [a, b] = await Promise.all([migrate(url), migrate(url)]);
    expect(a.applied.length + b.applied.length).toBe((await migrationStatus(url)).applied.length);
    expect(Math.min(a.applied.length, b.applied.length)).toBe(0);

    const status = await assertMigrationsCurrent(url);
    expect(status.pending).toEqual([]);
    expect((await migrate(url)).applied).toEqual([]);
  });
});
