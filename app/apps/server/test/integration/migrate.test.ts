/**
 * The migration runner on MariaDB (src/db/migrate.ts): boot refuses while anything is pending,
 * changed, missing or half applied; `migrate` applies each file once, also when two runs start
 * together; and because MariaDB cannot roll back DDL, a file that stops in the middle is recorded
 * as half applied and resumed at the failing statement.
 *
 * Also here: what `migrate` refuses outright (a deleted file, a file numbered below an applied
 * one, a stray file name), what happens when the migration lock is lost on the way, and that the
 * lock is the same one whatever the letter case of the database name in the URL. What happens
 * when the process dies between sending a statement and recording the answer is in
 * test/mariadb/migrate-crash.test.ts.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabases, namedLockName, withNamedLock } from '../../src/db/index';
import {
  assertMigrationsCurrent,
  listMigrationFiles,
  migrate,
  MIGRATION_LOCK_PURPOSE,
  migrationStatus,
  parseMigrationResolution,
  PendingMigrationsError,
} from '../../src/db/migrate';
import { openDedicatedConnection } from '../../src/db/pool';
import { createEmptyTestDatabase, type EmptyTestDatabase } from '../helpers/db';

const cleanups: (() => Promise<unknown>)[] = [];
afterAll(async () => {
  for (const c of cleanups.reverse()) await c().catch(() => undefined);
});

async function emptyDatabase(): Promise<EmptyTestDatabase> {
  const db = await createEmptyTestDatabase();
  cleanups.push(() => db.drop());
  return db;
}

/** A migrations folder of our own. `files` maps a file name to its statements. */
async function folder(files: Record<string, string[]>): Promise<{ dir: string; write(name: string, statements: string[]): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'cloudy-migrations-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const write = (name: string, statements: string[]): Promise<void> => writeFile(join(dir, name), `-- a test migration\n${statements.join('\n-- statement\n')}\n`, 'utf8');
  for (const [name, statements] of Object.entries(files)) await write(name, statements);
  return { dir, write };
}

async function query(url: string, text: string): Promise<Record<string, unknown>[]> {
  const conn = await openDedicatedConnection(url);
  try {
    return (await conn.run(text)).rows;
  } finally {
    await conn.close();
  }
}

/**
 * Waits until a statement containing `part` is running in database `name` (up to 60 s). A fixed
 * wait was wrong on a busy server: the runner had not reached the statement yet.
 */
async function inFlight(url: string, name: string, part: string): Promise<void> {
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    const rows = await query(url, `SELECT COUNT(*) AS n FROM information_schema.processlist WHERE db = '${name}' AND info LIKE '%${part}%' AND info NOT LIKE '%processlist%'`);
    if (Number(rows[0]?.n) > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no statement with ${part} started in ${name}`);
}

const tables = async (url: string): Promise<string[]> =>
  (await query(url, "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name <> 'schema_migrations' ORDER BY table_name")).map((r) => String(r.name));

const table = (name: string): string => `CREATE TABLE ${name} (id INT NOT NULL, PRIMARY KEY (id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`;

describe('migration runner', () => {
  it('refuses to boot on pending migrations, applies them, and a second run is a no-op', async () => {
    const { url } = await emptyDatabase();
    const files = listMigrationFiles();
    await expect(assertMigrationsCurrent(url)).rejects.toBeInstanceOf(PendingMigrationsError);
    await expect(assertMigrationsCurrent(url)).rejects.toThrow(/pending: 0001_auth\.sql.*npm run migrate/);

    const log: string[] = [];
    const first = await migrate(url, { log: (line) => log.push(line) });
    expect(first.applied).toEqual(files.map((f) => f.file));
    expect(first).toMatchObject({ resumed: [], alreadyApplied: 0, recovered: [] });
    expect(log[0]).toMatch(/^applying 0001_auth\.sql \(\d+ statements\)$/);

    const status = await assertMigrationsCurrent(url);
    expect(status.applied.map((a) => a.version)).toEqual(files.map((f) => f.version));
    expect(status).toMatchObject({ pending: [], changed: [], missing: [], partial: [], outOfOrder: [] });
    const ledger = await query(url, 'SELECT version, statements_total, statements_done, statement_started, finished_at, applied_at FROM schema_migrations ORDER BY version');
    for (const row of ledger) {
      expect(row.statements_done).toBe(row.statements_total);
      expect(row.statement_started).toBe(row.statements_total);
      expect(row.finished_at).toBeInstanceOf(Date);
    }
    expect(await query(url, "SELECT table_collation AS c FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'schema_migrations'")).toEqual([{ c: 'utf8mb4_bin' }]);

    const second = await migrate(url);
    expect(second).toEqual({ applied: [], resumed: [], alreadyApplied: files.length, recovered: [] });

    // The status can also be read through the app's pool (the doctor does), with the same answer.
    const dbs = createDatabases(url, { max: 1 });
    try {
      expect(await migrationStatus(dbs.app)).toEqual(await migrationStatus(url));
      await expect(assertMigrationsCurrent(dbs.app)).resolves.toMatchObject({ pending: [] });
    } finally {
      await dbs.destroy();
    }
  });

  it('two runs at once do not interleave: every file is applied exactly once', async () => {
    const { url } = await emptyDatabase();
    const order: string[] = [];
    const [a, b] = await Promise.all([migrate(url, { log: (l) => order.push(`a ${l}`) }), migrate(url, { log: (l) => order.push(`b ${l}`) })]);
    const total = listMigrationFiles().length;
    expect(a.applied.length + b.applied.length).toBe(total);
    // One of them did all the work; the other waited for the lock and found nothing left.
    expect(Math.min(a.applied.length, b.applied.length)).toBe(0);
    expect(Math.max(a.alreadyApplied, b.alreadyApplied)).toBe(total);
    expect(new Set(order.map((l) => l[0])).size).toBe(1);
    expect((await assertMigrationsCurrent(url)).applied).toHaveLength(total);
  });

  it('a run that cannot get the migration lock says so instead of running alongside', async () => {
    const { url } = await emptyDatabase();
    const held = await withNamedLock(url, MIGRATION_LOCK_PURPOSE, async () => {
      await expect(migrate(url, { lockWaitMs: 300 })).rejects.toThrow(/another migration is running/);
      return tables(url);
    });
    // Nothing was created while the lock was held elsewhere.
    expect(held).toMatchObject({ acquired: true, value: [] });
  });

  it('refuses an applied file that changed, and reports a missing one', async () => {
    const { url } = await emptyDatabase();
    const m = await folder({ '0001_first.sql': [table('one')], '0002_second.sql': [table('two')] });
    expect((await migrate(url, { dir: m.dir })).applied).toEqual(['0001_first.sql', '0002_second.sql']);

    await m.write('0001_first.sql', [table('one'), table('sneaked_in')]);
    await expect(migrate(url, { dir: m.dir })).rejects.toThrow(/applied migrations changed on disk \(0001_first\.sql\).*add a new one/);
    await expect(assertMigrationsCurrent(url, m.dir)).rejects.toThrow(/changed after being applied: 0001_first\.sql/);
    expect(await tables(url)).toEqual(['one', 'two']);

    // Put it back; then lose the second file.
    await m.write('0001_first.sql', [table('one')]);
    await assertMigrationsCurrent(url, m.dir);
    await rm(join(m.dir, '0002_second.sql'));
    const status = await migrationStatus(url, m.dir);
    expect(status.missing).toEqual(['0002']);
    await expect(assertMigrationsCurrent(url, m.dir)).rejects.toThrow(/applied but missing on disk: 0002/);
    // The boot check does not send the owner to `npm run migrate`, which cannot help (finding MIG-5)…
    const boot = (await assertMigrationsCurrent(url, m.dir).catch((e: unknown) => e)) as Error;
    expect(boot.message).not.toMatch(/npm run migrate/);
    expect(boot.message).toMatch(/put the migration files back as they were applied/);
    // …and migrate says the same instead of "nothing to apply".
    await expect(migrate(url, { dir: m.dir })).rejects.toThrow(/refusing to migrate: the database has migrations whose files are missing on disk \(0002\)/);
    // Back in place, all is well again.
    await m.write('0002_second.sql', [table('two')]);
    expect(await migrate(url, { dir: m.dir })).toMatchObject({ applied: [], alreadyApplied: 2 });
  });

  it('refuses a half-applied file that was deleted, a file numbered below an applied one, and a stray file name (finding MIG-5)', async () => {
    // A file stops in the middle and is then deleted: "nothing to apply" would be a lie.
    const half = await emptyDatabase();
    const mh = await folder({ '0001_half.sql': [table('one'), 'THIS IS NOT SQL', table('three')] });
    await expect(migrate(half.url, { dir: mh.dir })).rejects.toThrow(/failed at statement 2 of 3/);
    await rm(join(mh.dir, '0001_half.sql'));
    await expect(migrate(half.url, { dir: mh.dir })).rejects.toThrow(/files are missing on disk \(0001\)/);
    const status = await migrationStatus(half.url, mh.dir);
    expect(status.partial).toEqual([{ version: '0001', name: 'half', file: null, statementsDone: 1, statementsTotal: 3, outcomeUnknown: false }]);
    await expect(assertMigrationsCurrent(half.url, mh.dir)).rejects.toThrow(/half applied: 0001 \(1 of 3 statements\); applied but missing on disk: 0001/);

    // 0001 and 0003 are applied; a 0002 that needs 0003's table arrives later.
    const { url } = await emptyDatabase();
    const m = await folder({ '0001_a.sql': [table('a')], '0003_c.sql': [table('c')] });
    expect((await migrate(url, { dir: m.dir })).applied).toEqual(['0001_a.sql', '0003_c.sql']);
    await m.write('0002_b.sql', ['ALTER TABLE c ADD COLUMN extra INT NULL']);
    const middle = await migrationStatus(url, m.dir);
    expect(middle.pending.map((f) => f.file)).toEqual(['0002_b.sql']);
    expect(middle.outOfOrder.map((f) => f.file)).toEqual(['0002_b.sql']);
    await expect(migrate(url, { dir: m.dir })).rejects.toThrow(/refusing to migrate: 0002_b\.sql is new, but migration 0003 is already applied.*next free number/s);
    await expect(assertMigrationsCurrent(url, m.dir)).rejects.toThrow(/pending: 0002_b\.sql.*numbered below one that is already applied/s);
    expect(await query(url, "SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'c'")).toEqual([{ c: 'id' }]);
    // Under the next free number it is applied, and a fresh install runs the same order.
    await rm(join(m.dir, '0002_b.sql'));
    await m.write('0004_b.sql', ['ALTER TABLE c ADD COLUMN extra INT NULL']);
    expect((await migrate(url, { dir: m.dir })).applied).toEqual(['0004_b.sql']);
    const fresh = await emptyDatabase();
    expect((await migrate(fresh.url, { dir: m.dir })).applied).toEqual(['0001_a.sql', '0003_c.sql', '0004_b.sql']);

    // A .sql file that does not follow the naming rule is an error, not something to skip.
    for (const stray of ['0002_AddIndex.sql', '0003-c.sql', '004_d.sql', '00005_e.sql', '0006_f.SQL', 'notes.sql']) {
      const bad = await folder({ '0001_a.sql': [table('a')], [stray]: [table('never')] });
      expect(() => listMigrationFiles(bad.dir), stray).toThrow(/must be named NNNN_lower_case_name\.sql/);
      expect(() => listMigrationFiles(bad.dir), stray).toThrow(stray);
      const db = await emptyDatabase();
      await expect(migrate(db.url, { dir: bad.dir }), stray).rejects.toThrow(/must be named/);
      await expect(assertMigrationsCurrent(db.url, bad.dir), stray).rejects.toThrow(/must be named/);
      expect(await tables(db.url)).toEqual([]);
    }
    // Other files in the folder are nobody's business.
    const withReadme = await folder({ '0001_a.sql': [table('a')], 'README.md': ['about these files'] });
    expect(listMigrationFiles(withReadme.dir).map((f) => f.file)).toEqual(['0001_a.sql']);
  });

  it('a run that loses the migration lock stops and says so, also when it happens during the last statement (finding MIG-4)', async () => {
    const { url, name } = await emptyDatabase();
    // One statement, three seconds long. (`-- repeatable:` is this test's word that it may run twice.)
    const m = await folder({ '0001_slow.sql': ['-- repeatable: test statement, dropped and made again\nCREATE OR REPLACE TABLE only_one ENGINE=InnoDB AS SELECT SLEEP(3) AS v'] });
    const log: string[] = [];
    const running = migrate(url, { dir: m.dir, log: (l) => log.push(l) }).then(
      (r) => `OK ${JSON.stringify(r)}`,
      (e: Error) => `ERR ${e.message}`,
    );
    await inFlight(url, name, 'SLEEP(3)');
    const lock = namedLockName(name, MIGRATION_LOCK_PURPOSE);
    const holder = Number((await query(url, `SELECT IS_USED_LOCK('${lock}') AS id`))[0]?.id);
    expect(holder).toBeGreaterThan(0);
    await query(url, `KILL ${holder}`);
    const outcome = await running;
    // Not "OK": the run worked without the lock for part of the time.
    expect(outcome).toMatch(/^ERR the migration lock was lost while migrating/);
    expect(outcome).toMatch(/npm run migrate -- --status/);
    // What it did is recorded, and the file is not marked finished by a run that was not alone.
    expect(await tables(url)).toEqual(['only_one']);
    expect((await migrationStatus(url, m.dir)).partial).toEqual([{ version: '0001', name: 'slow', file: '0001_slow.sql', statementsDone: 1, statementsTotal: 1, outcomeUnknown: false }]);
    await expect(assertMigrationsCurrent(url, m.dir)).rejects.toThrow(/half applied/);
    // The next run, holding the lock throughout, finishes it without sending anything again.
    const again = await migrate(url, { dir: m.dir });
    expect(again).toEqual({ applied: ['0001_slow.sql'], resumed: ['0001_slow.sql'], alreadyApplied: 0, recovered: [] });
    await assertMigrationsCurrent(url, m.dir);
  });

  it('a second run that starts while the first still has a statement in flight does not send that statement again (finding MIG-1)', async () => {
    const { url, name } = await emptyDatabase();
    const m = await folder({
      '0001_slow.sql': [
        'CREATE TABLE log (id INT NOT NULL AUTO_INCREMENT, v INT NOT NULL, PRIMARY KEY (id)) ENGINE=InnoDB',
        // A data statement that is not safe to run twice (the unit test keeps such a statement out of our own migrations).
        'INSERT INTO log (v) SELECT 2 + SLEEP(8)',
        'INSERT INTO log (v) VALUES (3)',
      ],
    });
    const first = migrate(url, { dir: m.dir }).then(
      (r) => `OK ${JSON.stringify(r)}`,
      (e: Error) => `ERR ${e.message}`,
    );
    await inFlight(url, name, 'SLEEP(8)');
    // The lock connection dies (the server closes it, the network drops) while statement 2 runs.
    const holder = Number((await query(url, `SELECT IS_USED_LOCK('${namedLockName(name, MIGRATION_LOCK_PURPOSE)}') AS id`))[0]?.id);
    await query(url, `KILL ${holder}`);
    // A second runner starts at once, gets the free lock, and finds statement 2 sent but not answered.
    const second = await migrate(url, { dir: m.dir, lockWaitMs: 5_000 }).then(
      (r) => `OK ${JSON.stringify(r)}`,
      (e: Error) => `ERR ${e.message}`,
    );
    expect(second).toMatch(/^ERR migration 0001_slow\.sql cannot go on at statement 2 of 3 by itself/);
    expect(second).toMatch(/npm run migrate -- --resolve 0001:2=applied/);
    expect(await first).toMatch(/^ERR the migration lock was lost while migrating/);
    // The statement ran once. The first runner recorded it when it came back, so the next run just goes on.
    expect((await query(url, 'SELECT v FROM log ORDER BY id')).map((r) => r.v)).toEqual([2]);
    const third = await migrate(url, { dir: m.dir });
    expect(third).toMatchObject({ applied: ['0001_slow.sql'], resumed: ['0001_slow.sql'] });
    expect((await query(url, 'SELECT v FROM log ORDER BY id')).map((r) => r.v)).toEqual([2, 3]);
    await assertMigrationsCurrent(url, m.dir);
  });

  it('the migration lock is one lock whatever the letter case of the database name in the URL (finding LOCK-1)', async () => {
    const { url, name } = await emptyDatabase();
    const fold = Number((await query(url, 'SELECT @@lower_case_table_names AS fold'))[0]?.fold);
    const held = await withNamedLock(url, MIGRATION_LOCK_PURPOSE, async (lock) => {
      // The name is built from what the server calls the database.
      expect(lock.name).toBe(`cloudy:${name}:migrate`);
      expect(Number((await query(url, `SELECT IS_USED_LOCK('cloudy:${name}:migrate') AS id`))[0]?.id)).toBeGreaterThan(0);
      if (fold === 0) return 'this server tells database names apart by case: a wrong-case URL does not connect at all';
      // Windows and macOS: the upper-case URL reaches the same database, and must meet the same lock.
      const upper = url.replace(name, name.toUpperCase());
      expect((await query(upper, 'SELECT COUNT(*) AS n FROM information_schema.schemata WHERE schema_name = DATABASE()'))[0]?.n).toBe(1);
      return migrate(upper, { lockWaitMs: 300 }).then(
        (r) => `OK ${JSON.stringify(r)}`,
        (e: Error) => `ERR ${e.message}`,
      );
    });
    expect(held).toMatchObject({ acquired: true, lost: false });
    if (fold !== 0) {
      expect(held).toMatchObject({ value: expect.stringMatching(/^ERR another migration is running on this database/) });
      // Nothing was created under the "other" lock.
      expect(await tables(url)).toEqual([]);
      // And the upper-case URL itself takes the lock under the server's spelling.
      const viaUpper = await withNamedLock(url.replace(name, name.toUpperCase()), 'case-test', async (lock) => lock.name);
      expect(viaUpper).toMatchObject({ acquired: true, value: `cloudy:${name}:case-test` });
    }
  });

  it('reads the owner’s answer for --resolve, and refuses one that does not fit', async () => {
    expect(parseMigrationResolution('0002:1=applied')).toEqual({ version: '0002', statement: 1, outcome: 'applied' });
    expect(parseMigrationResolution(' 0002_core.sql:12=not-applied ')).toEqual({ version: '0002', statement: 12, outcome: 'not-applied' });
    for (const bad of ['', '2:1=applied', '0002:0=applied', '0002:1=yes', '0002=applied', '0002:1']) expect(() => parseMigrationResolution(bad), bad).toThrow(/--resolve takes VERSION:STATEMENT=applied/);

    const { url } = await emptyDatabase();
    const m = await folder({ '0001_first.sql': [table('one')], '0002_second.sql': [table('two'), 'THIS IS NOT SQL'] });
    await expect(migrate(url, { dir: m.dir })).rejects.toThrow(/failed at statement 2 of 2/);
    // Nothing to resolve on a finished file, on a statement that is not the one it stopped at, or when the ledger already knows.
    await expect(migrate(url, { dir: m.dir, resolve: { version: '0001', statement: 1, outcome: 'applied' } })).rejects.toThrow(/migration 0001 is not half applied/);
    await expect(migrate(url, { dir: m.dir, resolve: { version: '0002', statement: 1, outcome: 'applied' } })).rejects.toThrow(/stopped at statement 2; only that statement can be resolved/);
    await expect(migrate(url, { dir: m.dir, resolve: { version: '0002', statement: 2, outcome: 'not-applied' } })).rejects.toThrow(/already says statement 2 of 0002_second\.sql did not run/);
    await expect(migrate(url, { dir: m.dir, resolve: { version: '0009', statement: 1, outcome: 'applied' } })).rejects.toThrow(/migration 0009 is not half applied/);
    expect((await migrationStatus(url, m.dir)).partial[0]).toMatchObject({ statementsDone: 1, outcomeUnknown: false });
  });

  it('a failure in the middle leaves a half-applied record that boot refuses and a rerun resumes', async () => {
    const { url } = await emptyDatabase();
    const broken = 'CREATE TABLE two (id INT NOT NULL, PRIMARY KEY (id), CONSTRAINT two_fk FOREIGN KEY (id) REFERENCES no_such_table (id)) ENGINE=InnoDB';
    const m = await folder({ '0001_first.sql': [table('zero')], '0002_broken.sql': [table('one'), broken, table('three')] });

    await expect(migrate(url, { dir: m.dir })).rejects.toThrow(/migration 0002_broken\.sql failed at statement 2 of 3: .*The 1 statements before it stay applied.*npm run migrate/s);
    // DDL is not rolled back: the first statement of the broken file is there, the third is not.
    expect(await tables(url)).toEqual(['one', 'zero']);

    const status = await migrationStatus(url, m.dir);
    expect(status.applied.map((a) => a.version)).toEqual(['0001']);
    expect(status.partial).toEqual([{ version: '0002', name: 'broken', file: '0002_broken.sql', statementsDone: 1, statementsTotal: 3, outcomeUnknown: false }]);
    expect(status.pending).toEqual([]);
    const refusal = await assertMigrationsCurrent(url, m.dir).then(
      () => null,
      (err: unknown) => err,
    );
    expect(refusal).toBeInstanceOf(PendingMigrationsError);
    expect((refusal as Error).message).toMatch(/half applied: 0002_broken\.sql \(1 of 3 statements\)/);

    // Running it again without a fix fails at the same statement and repeats nothing before it.
    await expect(migrate(url, { dir: m.dir })).rejects.toThrow(/failed at statement 2 of 3/);
    expect((await migrationStatus(url, m.dir)).partial[0]).toMatchObject({ statementsDone: 1 });

    // Editing a statement that is already applied is refused: the ledger knows what ran.
    await m.write('0002_broken.sql', [table('one_renamed'), table('two'), table('three')]);
    await expect(migrate(url, { dir: m.dir })).rejects.toThrow(/refusing to resume 0002_broken\.sql: its first 1 statements are already applied and were changed/);
    expect(await tables(url)).toEqual(['one', 'zero']);

    // Fixing the failing statement is the way forward: the rerun resumes there.
    await m.write('0002_broken.sql', [table('one'), table('two'), table('three')]);
    const log: string[] = [];
    const resumed = await migrate(url, { dir: m.dir, log: (l) => log.push(l) });
    expect(resumed).toEqual({ applied: ['0002_broken.sql'], resumed: ['0002_broken.sql'], alreadyApplied: 1, recovered: [] });
    expect(log).toEqual(['resuming 0002_broken.sql at statement 2 of 3']);
    expect(await tables(url)).toEqual(['one', 'three', 'two', 'zero']);
    const done = await assertMigrationsCurrent(url, m.dir);
    expect(done).toMatchObject({ partial: [], pending: [], changed: [] });
    expect(done.applied.map((a) => a.version)).toEqual(['0001', '0002']);
    // The ledger now holds the fixed file's checksum, so the file is settled like any other.
    expect(done.applied[1]?.checksum).toBe(listMigrationFiles(m.dir)[1]?.checksum);
    expect(await migrate(url, { dir: m.dir })).toEqual({ applied: [], resumed: [], alreadyApplied: 2, recovered: [] });
  });

  it('after a crash between running a statement and recording it, the rerun looks in the database instead of sending the statement again', async () => {
    const good = [table('one'), table('two'), table('three')];
    const stopAtTwo = [table('one'), 'THIS IS NOT SQL', table('three')];

    // Database A: the process "died" right after statement 2 ran, before it was recorded.
    const a = await emptyDatabase();
    const ma = await folder({ '0001_three.sql': stopAtTwo });
    await expect(migrate(a.url, { dir: ma.dir })).rejects.toThrow(/failed at statement 2 of 3/);
    await query(a.url, table('two'));
    await query(a.url, "UPDATE schema_migrations SET statement_started = 2 WHERE version = '0001'");
    await ma.write('0001_three.sql', good);
    expect((await migrationStatus(a.url, ma.dir)).partial).toEqual([{ version: '0001', name: 'three', file: '0001_three.sql', statementsDone: 1, statementsTotal: 3, outcomeUnknown: true }]);
    const log: string[] = [];
    const resumed = await migrate(a.url, { dir: ma.dir, log: (l) => log.push(l) });
    // It was not sent again, and the result and the log say which statement was taken as done (finding MIG-3).
    expect(resumed).toMatchObject({ applied: ['0001_three.sql'], resumed: ['0001_three.sql'], alreadyApplied: 0 });
    expect(resumed.recovered).toEqual([{ file: '0001_three.sql', statement: 2, what: expect.stringContaining('create table two: found in the database') }]);
    expect(log).toContainEqual(expect.stringMatching(/^0001_three\.sql statement 2: not sent again \(create table two/));
    expect(await tables(a.url)).toEqual(['one', 'three', 'two']);
    await assertMigrationsCurrent(a.url, ma.dir);

    // Database B: the same table is in the way, but the ledger knows statement 2 never ran
    // (the server answered with an error). Then "already exists" is a real conflict, not swallowed.
    const b = await emptyDatabase();
    const mb = await folder({ '0001_three.sql': stopAtTwo });
    await expect(migrate(b.url, { dir: mb.dir })).rejects.toThrow(/failed at statement 2 of 3/);
    await query(b.url, table('two'));
    await mb.write('0001_three.sql', good);
    await expect(migrate(b.url, { dir: mb.dir })).rejects.toThrow(/stops before statement 2 of 3: it would create table two, but the database is already in that state, and not by this migration\. Nothing was sent/);
    expect((await migrationStatus(b.url, mb.dir)).partial[0]).toMatchObject({ statementsDone: 1, outcomeUnknown: false });
    expect(await tables(b.url)).toEqual(['one', 'two']);
    await expect(assertMigrationsCurrent(b.url, mb.dir)).rejects.toThrow(/half applied/);
  });
});
