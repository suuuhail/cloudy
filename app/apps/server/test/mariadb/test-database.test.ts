/**
 * The test database helper's own housekeeping (test/helpers/db.ts; findings DB-1, DB-2).
 *
 * - It drops what crashed or killed runs left behind, and nothing else: only databases named
 *   exactly as the helper names them, older than a minute, whose "in use" lock nobody holds. A
 *   database that merely starts with `cc_test_` is not touched.
 * - A run that is killed cannot clean up, but its locks die with it, so the next run does, without
 *   waiting hours.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { openDedicatedConnection, parseDatabaseUrl, type DedicatedConnection } from '../../src/db/pool';
import { createEmptyTestDatabase, createTestDatabase, dropLeftoverTestDatabases, testDatabaseCreatedAt, testDatabaseLockName, testServerUrl } from '../helpers/db';
import { sleep } from './helpers';

const made: string[] = [];
let adminConn: DedicatedConnection | undefined;

async function admin(): Promise<DedicatedConnection> {
  // (The server closes this one too when the test is silent for 20 s: open another then.)
  if (!adminConn?.open) adminConn = await openDedicatedConnection({ ...parseDatabaseUrl(testServerUrl()), database: 'information_schema' });
  return adminConn;
}
async function run(statement: string, parameters: unknown[] = []): Promise<Record<string, unknown>[]> {
  return (await (await admin()).run(statement, parameters)).rows;
}
async function createByHand(name: string): Promise<string> {
  await run(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  made.push(name);
  return name;
}
const exists = async (name: string): Promise<boolean> => (await run('SELECT 1 AS ok FROM information_schema.schemata WHERE schema_name = ?', [name])).length === 1;
const lockIsFree = async (name: string): Promise<boolean> => Number((await run('SELECT IS_FREE_LOCK(?) AS free', [testDatabaseLockName(name)]))[0]?.free) === 1;
const hex = (bytes: number): string => randomBytes(bytes).toString('hex');
const stamped = (ageMs: number): string => `cc_test_${(Date.now() - ageMs).toString(36)}_${hex(4)}`;

afterAll(async () => {
  for (const name of made) await run(`DROP DATABASE IF EXISTS \`${name}\``).catch(() => undefined);
  await adminConn?.close();
});

describe('test databases', () => {
  it('knows its own names from names that only look alike (finding DB-1)', () => {
    const now = Date.UTC(2026, 10, 13);
    const real = `cc_test_${now.toString(36)}_4fb40001`;
    expect(testDatabaseCreatedAt(real, now + 1)).toBe(now);
    // A word of letters and digits is a number in base 36, far in the past: not a time of ours.
    for (const name of [
      'cc_test_data_4fb401',
      'cc_test_staging_4fb41',
      'cc_test_backup_00000000',
      'cc_test_fixtures_4fb40001',
      `cc_test_${now.toString(36)}_4fb4000`, // 7 hex digits
      `cc_test_${now.toString(36)}_4fb4000g`, // not hex
      `cc_test_${now.toString(36)}_4FB40001`, // upper case
      `cc_test_${now.toString(36)}_4fb40001_copy`,
      `cc_testx${now.toString(36)}_4fb40001`,
      `xcc_test_${now.toString(36)}_4fb40001`,
      `cc_test_${now.toString(36)}`,
      'cc_test_00000001_4fb40001', // 1970
      `cc_test_${Date.UTC(2023, 11, 31).toString(36)}_4fb40001`, // before the helper existed
      '',
    ]) {
      expect(testDatabaseCreatedAt(name, now + 1), name).toBeNull();
    }
    // A time in the future is not ours either (a clock that jumped, or another word).
    expect(testDatabaseCreatedAt(`cc_test_${(now + 60_000).toString(36)}_4fb40001`, now)).toBeNull();
  });

  it('drops leftovers of killed runs after a minute, and nothing that is in use, young, or not its own (findings DB-1, DB-2)', async () => {
    // Not ours by name: left alone whatever their age.
    const word = await createByHand(`cc_test_data_${hex(3)}`);
    const longWord = await createByHand(`cc_test_staging_${hex(3).slice(0, 5)}`);
    const future = await createByHand(`cc_test_${(Date.now() + 3_600_000).toString(36)}_${hex(4)}`);
    // Ours by name:
    const crashedLongAgo = await createByHand(stamped(3 * 3_600_000)); // nobody holds its lock
    const crashedTwoMinutesAgo = await createByHand(stamped(120_000)); // nobody holds its lock
    const justCreated = await createByHand(stamped(20_000)); // younger than a minute
    const inUse = await createByHand(stamped(2 * 3_600_000)); // old, but a run still holds its lock
    const killed = await createByHand(stamped(90_000)); // its run is killed below

    const serverUrl = testServerUrl();
    const holder = await openDedicatedConnection({ ...parseDatabaseUrl(serverUrl), database: 'information_schema' });
    const doomed = await openDedicatedConnection({ ...parseDatabaseUrl(serverUrl), database: 'information_schema' });
    try {
      expect(Number((await holder.run('SELECT GET_LOCK(?, 0) AS got', [testDatabaseLockName(inUse)])).rows[0]?.got)).toBe(1);
      expect(Number((await doomed.run('SELECT GET_LOCK(?, 0) AS got', [testDatabaseLockName(killed)])).rows[0]?.got)).toBe(1);

      // (Other test files run next to this one and do the same housekeeping when they start: a
      // leftover may be dropped by one of them first. What counts is that it is gone, and what is kept.)
      const first = await dropLeftoverTestDatabases(serverUrl);
      for (const kept of [word, longWord, future, justCreated, inUse, killed]) {
        expect(first, kept).not.toContain(kept);
        expect(await exists(kept), kept).toBe(true);
      }
      expect(await exists(crashedLongAgo)).toBe(false);
      expect(await exists(crashedTwoMinutesAgo)).toBe(false);

      // The run that held `killed` dies without cleaning up (Ctrl+C, a crashed worker): the
      // socket just goes. Its database is a leftover from that moment on.
      doomed.destroy();
      for (let waited = 0; waited < 5_000 && (await exists(killed)); waited += 250) {
        await sleep(250);
        const dropped = await dropLeftoverTestDatabases(serverUrl);
        expect(dropped).not.toContain(inUse);
      }
      expect(await exists(killed)).toBe(false);
      // The one in use is still there.
      expect(await exists(inUse)).toBe(true);
    } finally {
      await holder.close();
      doomed.destroy();
    }
    // Once its holder is gone it goes too, at the next run's first step (which is what
    // createEmptyTestDatabase() does before it makes a database).
    const next = await createEmptyTestDatabase();
    try {
      expect(await exists(inUse)).toBe(false);
      for (const kept of [word, longWord, future, justCreated]) expect(await exists(kept), kept).toBe(true);
    } finally {
      await next.drop();
    }
  });

  it('holds the lock of a database for as long as it is in use, past the server’s 20 s idle limit, and lets go when it is dropped', async () => {
    const empty = await createEmptyTestDatabase();
    const full = await createTestDatabase();
    try {
      expect(testDatabaseCreatedAt(empty.name)).not.toBeNull();
      expect(await lockIsFree(empty.name)).toBe(false);
      expect(await lockIsFree(full.name)).toBe(false);
      // Nothing touches the test database for longer than the server keeps a silent connection.
      await sleep(22_000);
      expect(await lockIsFree(empty.name)).toBe(false);
      expect(await lockIsFree(full.name)).toBe(false);
      // Another run's housekeeping leaves both alone, however old they are by then.
      const dropped = await dropLeftoverTestDatabases();
      expect(dropped).not.toContain(empty.name);
      expect(dropped).not.toContain(full.name);
    } finally {
      await empty.drop();
      await full.drop();
    }
    expect(await lockIsFree(empty.name)).toBe(true);
    expect(await lockIsFree(full.name)).toBe(true);
    expect(await exists(empty.name)).toBe(false);
    expect(await exists(full.name)).toBe(false);
    // Dropping twice is harmless.
    await empty.drop();
    await full.drop();
  }, 180_000); // 22 s of waiting plus two databases made and dropped, which is slow while other suites run
});
