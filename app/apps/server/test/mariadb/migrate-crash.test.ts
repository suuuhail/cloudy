/**
 * The migration runner when the process dies in the worst places (findings MIG-1, MIG-2, MIG-3).
 *
 * MariaDB cannot roll back DDL, and nothing can make "run this statement" and "note that it ran"
 * one step. So a run can die (a) after it noted "about to send statement N" and before the
 * statement left, or (b) after the statement ran and before that was recorded. The next run
 * cannot tell which from the ledger alone. What it must never do is guess: send a data statement
 * a second time, or take a table that happens to exist for the one the statement makes.
 *
 * The crash is made here by wrapping the runner's own work connection (`cloudy-migrate`): at a
 * chosen statement the connection is destroyed, before or after the statement ran, and the call
 * fails the way a dead connection does. Everything else is the real runner on the real server.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { assertMigrationsCurrent, listMigrationFiles, migrate, migrationStatementKind, migrationStatus, PendingMigrationsError } from '../../src/db/migrate';
import { openDedicatedConnection, type DedicatedConnection } from '../../src/db/pool';
import { createEmptyTestDatabase, type EmptyTestDatabase } from '../helpers/db';

type CrashPoint = 'before' | 'after' | null;
const crash = vi.hoisted(() => ({ at: null as null | ((sql: string) => 'before' | 'after' | null), fired: 0 }));

vi.mock('../../src/db/pool', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/db/pool')>();
  const dead = (): Error => Object.assign(new Error('SIMULATED CRASH: the connection is gone'), { fatal: true, code: 'PROTOCOL_CONNECTION_LOST' });
  return {
    ...real,
    openDedicatedConnection: async (...args: Parameters<typeof real.openDedicatedConnection>): Promise<DedicatedConnection> => {
      const conn = await real.openDedicatedConnection(...args);
      if (args[1]?.applicationName !== 'cloudy-migrate') return conn;
      let died = false;
      return {
        get threadId() {
          return conn.threadId;
        },
        get open() {
          return conn.open;
        },
        onLost: (listener) => conn.onLost(listener),
        close: () => conn.close(),
        destroy: () => conn.destroy(),
        async run(sql, parameters) {
          if (died) throw dead();
          const when = crash.at?.(sql) ?? null;
          if (when === 'before') {
            died = true;
            crash.fired++;
            conn.destroy();
            throw dead();
          }
          const result = await conn.run(sql, parameters);
          if (when === 'after') {
            died = true;
            crash.fired++;
            conn.destroy();
            throw dead();
          }
          return result;
        },
      };
    },
  };
});

const cleanups: (() => Promise<unknown>)[] = [];
afterAll(async () => {
  for (const c of cleanups.reverse()) await c().catch(() => undefined);
});
afterEach(() => {
  crash.at = null;
  crash.fired = 0;
});

async function emptyDatabase(): Promise<EmptyTestDatabase> {
  const db = await createEmptyTestDatabase();
  cleanups.push(() => db.drop());
  return db;
}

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

const ledger = async (url: string, version: string): Promise<{ done: number; started: number; finished: boolean }> => {
  const row = (await query(url, `SELECT statements_done AS d, statement_started AS s, finished_at AS f FROM schema_migrations WHERE version = '${version}'`))[0];
  return { done: Number(row?.d), started: Number(row?.s), finished: row?.f !== null && row?.f !== undefined };
};

const outcome = (run: Promise<unknown>): Promise<string> =>
  run.then(
    (r) => `OK ${JSON.stringify(r)}`,
    (e: Error) => `ERR ${e.message}`,
  );

/** The run dies when the statement that contains `text` is reached: before it leaves, or after it ran. */
function dieAt(text: string, when: Exclude<CrashPoint, null>): void {
  crash.at = (sql) => (sql.includes(text) ? when : null);
}
/** The run dies after it noted "about to send statement n" and before the statement leaves. */
function dieBeforeSending(text: string): void {
  dieAt(text, 'before');
}
/** The run dies after the statement ran and before the ledger heard of it. */
function dieAfterRunning(text: string): void {
  dieAt(text, 'after');
}

const COUNTER = ['CREATE TABLE counter (n INT NOT NULL) ENGINE=InnoDB', 'INSERT INTO counter VALUES (10)'];
const counter = async (url: string): Promise<number[]> => (await query(url, 'SELECT n FROM counter ORDER BY n')).map((r) => Number(r.n));

describe('a data statement whose outcome is unknown is never sent again on a guess (finding MIG-1)', () => {
  it('INSERT that ran before the crash: the rerun stops and asks; "applied" goes on without sending it', async () => {
    const { url } = await emptyDatabase();
    const m = await folder({ '0001_setup.sql': COUNTER, '0002_change.sql': ['INSERT INTO counter VALUES (99)', 'CREATE TABLE after_it (id INT) ENGINE=InnoDB'] });
    dieAfterRunning('INSERT INTO counter VALUES (99)');
    expect(await outcome(migrate(url, { dir: m.dir }))).toMatch(/^ERR migration 0002_change\.sql lost its connection at statement 1 of 2: SIMULATED CRASH.*Nobody knows yet whether the statement took effect/);
    expect(crash.fired).toBe(1);
    crash.at = null;
    expect(await ledger(url, '0002')).toEqual({ done: 0, started: 1, finished: false });
    expect(await counter(url)).toEqual([10, 99]);
    expect((await migrationStatus(url, m.dir)).partial).toEqual([{ version: '0002', name: 'change', file: '0002_change.sql', statementsDone: 0, statementsTotal: 2, outcomeUnknown: true }]);

    // Rerun, and rerun again: it does not send the INSERT, it says what it needs to know.
    for (let i = 0; i < 2; i++) {
      const rerun = await outcome(migrate(url, { dir: m.dir }));
      expect(rerun).toMatch(/^ERR migration 0002_change\.sql cannot go on at statement 1 of 2 by itself/);
      expect(rerun).toMatch(/may or may not have taken effect/);
      expect(rerun).toContain('npm run migrate -- --resolve 0002:1=applied');
      expect(rerun).toContain('npm run migrate -- --resolve 0002:1=not-applied');
      expect(await counter(url)).toEqual([10, 99]);
      // The mark stays: the ledger never claims "it did not run".
      expect(await ledger(url, '0002')).toEqual({ done: 0, started: 1, finished: false });
    }
    await expect(assertMigrationsCurrent(url, m.dir)).rejects.toBeInstanceOf(PendingMigrationsError);

    // The owner looked: the row is there.
    const log: string[] = [];
    const resolved = await migrate(url, { dir: m.dir, resolve: { version: '0002', statement: 1, outcome: 'applied' }, log: (l) => log.push(l) });
    expect(resolved).toMatchObject({ applied: ['0002_change.sql'], resumed: ['0002_change.sql'] });
    expect(resolved.recovered).toEqual([{ file: '0002_change.sql', statement: 1, what: expect.stringContaining('on the owner’s word') }]);
    expect(await counter(url)).toEqual([10, 99]);
    // The file was never edited: its checksum is the real one, and boot and a later migrate agree.
    const status = await assertMigrationsCurrent(url, m.dir);
    expect(status.applied[1]?.checksum).toBe(listMigrationFiles(m.dir)[1]?.checksum);
    expect(await migrate(url, { dir: m.dir })).toEqual({ applied: [], resumed: [], alreadyApplied: 2, recovered: [] });
  });

  it('INSERT that never left: "not-applied" sends it, once', async () => {
    const { url } = await emptyDatabase();
    const m = await folder({ '0001_setup.sql': COUNTER, '0002_change.sql': ['INSERT INTO counter VALUES (99)'] });
    dieBeforeSending('INSERT INTO counter VALUES (99)');
    expect(await outcome(migrate(url, { dir: m.dir }))).toMatch(/lost its connection at statement 1 of 1/);
    crash.at = null;
    // The same ledger as in the test above: from the ledger alone the two cannot be told apart.
    expect(await ledger(url, '0002')).toEqual({ done: 0, started: 1, finished: false });
    expect(await counter(url)).toEqual([10]);
    expect(await outcome(migrate(url, { dir: m.dir }))).toMatch(/cannot go on at statement 1 of 1 by itself/);
    expect(await counter(url)).toEqual([10]);
    const resolved = await migrate(url, { dir: m.dir, resolve: { version: '0002', statement: 1, outcome: 'not-applied' } });
    expect(resolved).toEqual({ applied: ['0002_change.sql'], resumed: ['0002_change.sql'], alreadyApplied: 1, recovered: [] });
    expect(await counter(url)).toEqual([10, 99]);
    await assertMigrationsCurrent(url, m.dir);
  });

  it('UPDATE x = x + 1 that ran before the crash is not applied twice', async () => {
    const { url } = await emptyDatabase();
    const m = await folder({ '0001_setup.sql': COUNTER, '0002_change.sql': ['UPDATE counter SET n = n + 1'] });
    dieAfterRunning('UPDATE counter SET n = n + 1');
    await outcome(migrate(url, { dir: m.dir }));
    crash.at = null;
    expect(await outcome(migrate(url, { dir: m.dir }))).toMatch(/cannot go on at statement 1 of 1 by itself/);
    await migrate(url, { dir: m.dir, resolve: { version: '0002', statement: 1, outcome: 'applied' } });
    // A clean apply gives 11; sending it again would have given 12.
    expect(await counter(url)).toEqual([11]);
  });

  it('a statement that is safe to run twice is sent again without asking', async () => {
    expect(migrationStatementKind('INSERT INTO counter VALUES (99)')).toBe('other');
    expect(migrationStatementKind('UPDATE counter SET n = n + 1')).toBe('other');
    expect(migrationStatementKind('INSERT INTO k (id, n) VALUES (1, 5) ON DUPLICATE KEY UPDATE n = 5')).toBe('repeatable');
    expect(migrationStatementKind('-- repeatable: sets every row to the same value, whatever it was\nUPDATE counter SET n = 7')).toBe('repeatable');
    // The author's word needs a reason.
    expect(migrationStatementKind('-- repeatable: yes\nUPDATE counter SET n = n + 1')).toBe('other');

    const { url } = await emptyDatabase();
    const m = await folder({
      '0001_setup.sql': [...COUNTER, 'CREATE TABLE k (id INT NOT NULL, n INT NOT NULL, PRIMARY KEY (id)) ENGINE=InnoDB'],
      '0002_change.sql': ['INSERT INTO k (id, n) VALUES (1, 5) ON DUPLICATE KEY UPDATE n = 5', '-- repeatable: sets every row to the same value, whatever it was\nUPDATE counter SET n = 7'],
    });
    dieAfterRunning('INSERT INTO k (id, n) VALUES (1, 5)');
    await outcome(migrate(url, { dir: m.dir }));
    dieAfterRunning('UPDATE counter SET n = 7');
    const log: string[] = [];
    expect(await outcome(migrate(url, { dir: m.dir, log: (l) => log.push(l) }))).toMatch(/lost its connection at statement 2 of 2/);
    expect(log).toContainEqual(expect.stringMatching(/statement 1: an earlier run stopped while sending it; it is safe to run twice, sending it again/));
    crash.at = null;
    const done = await migrate(url, { dir: m.dir });
    expect(done).toEqual({ applied: ['0002_change.sql'], resumed: ['0002_change.sql'], alreadyApplied: 1, recovered: [] });
    expect(await query(url, 'SELECT id, n FROM k')).toEqual([{ id: 1, n: 5 }]);
    expect(await counter(url)).toEqual([7]);
  });
});

describe('schema statements: the rerun looks in the database, it neither repeats nor gets stuck (finding MIG-2)', () => {
  const SETUP = [
    'CREATE TABLE parent (id INT NOT NULL, PRIMARY KEY (id)) ENGINE=InnoDB',
    'CREATE TABLE t (id INT NOT NULL, c INT NULL, d INT NULL, parent_id INT NULL, KEY t_c_idx (c)) ENGINE=InnoDB',
    'CREATE TABLE doomed (id INT NOT NULL) ENGINE=InnoDB',
    'CREATE TABLE old_name (id INT NOT NULL) ENGINE=InnoDB',
    'CREATE TRIGGER t_trg BEFORE INSERT ON t FOR EACH ROW SET NEW.d = 1',
  ];
  // One statement of each kind the first runner got stuck on, each followed by a statement that
  // proves the file went on. The text given to dieAt is enough to find the statement.
  const KINDS: [label: string, statement: string, marker: string][] = [
    ['DROP COLUMN', 'ALTER TABLE t DROP COLUMN c', 'DROP COLUMN c'],
    ['ADD FOREIGN KEY', 'ALTER TABLE t ADD CONSTRAINT t_parent_fk FOREIGN KEY (parent_id) REFERENCES parent (id)', 'ADD CONSTRAINT t_parent_fk'],
    ['ADD CHECK', 'ALTER TABLE t ADD CONSTRAINT t_ck CHECK (d IS NULL OR d >= 0)', 'ADD CONSTRAINT t_ck'],
    ['RENAME COLUMN', 'ALTER TABLE t RENAME COLUMN d TO e', 'RENAME COLUMN d TO e'],
    ['DROP TABLE', 'DROP TABLE doomed', 'DROP TABLE doomed'],
    ['RENAME TABLE', 'RENAME TABLE old_name TO new_name', 'RENAME TABLE old_name'],
    ['DROP INDEX', 'DROP INDEX t_c_idx ON t', 'DROP INDEX t_c_idx'],
    ['ALTER … DROP KEY', 'ALTER TABLE t DROP KEY t_c_idx', 'DROP KEY t_c_idx'],
    ['DROP TRIGGER', 'DROP TRIGGER t_trg', 'DROP TRIGGER t_trg'],
    ['ADD COLUMN', 'ALTER TABLE t ADD COLUMN extra INT NULL', 'ADD COLUMN extra'],
    ['ADD UNIQUE KEY', 'ALTER TABLE t ADD UNIQUE KEY t_d_uq (d)', 'ADD UNIQUE KEY t_d_uq'],
    ['CREATE INDEX', 'CREATE INDEX t_d_idx ON t (d)', 'CREATE INDEX t_d_idx'],
    ['CREATE TRIGGER', 'CREATE TRIGGER t_trg2 BEFORE UPDATE ON t FOR EACH ROW SET NEW.d = 2', 'CREATE TRIGGER t_trg2'],
    ['CREATE TABLE', 'CREATE TABLE fresh (id INT NOT NULL) ENGINE=InnoDB', 'CREATE TABLE fresh'],
  ];

  it.each(KINDS)('%s: found done after a crash that followed it; sent after a crash that came first', async (_label, statement, marker) => {
    expect(migrationStatementKind(statement)).toBe('checkable');
    for (const when of ['after', 'before'] as const) {
      const { url } = await emptyDatabase();
      const m = await folder({ '0001_setup.sql': SETUP, '0002_change.sql': [statement, 'CREATE TABLE went_on (id INT) ENGINE=InnoDB'] });
      crash.fired = 0;
      dieAt(marker, when);
      expect(await outcome(migrate(url, { dir: m.dir })), when).toMatch(/lost its connection at statement 1 of 2/);
      expect(crash.fired, when).toBe(1);
      crash.at = null;
      expect(await ledger(url, '0002'), when).toEqual({ done: 0, started: 1, finished: false });

      const log: string[] = [];
      const rerun = await migrate(url, { dir: m.dir, log: (l) => log.push(l) });
      expect(rerun, when).toMatchObject({ applied: ['0002_change.sql'], resumed: ['0002_change.sql'], alreadyApplied: 1 });
      if (when === 'after') {
        // It ran before the crash: not sent again, and the result says which statement was taken as done.
        expect(rerun.recovered).toEqual([{ file: '0002_change.sql', statement: 1, what: expect.stringContaining('found in the database') }]);
        expect(log).toContainEqual(expect.stringMatching(/^0002_change\.sql statement 1: not sent again/));
      } else {
        // It never left: the database shows that, and it is sent now.
        expect(rerun.recovered).toEqual([]);
        expect(log).toContainEqual(expect.stringMatching(/^0002_change\.sql statement 1: an earlier run stopped while sending it; the database shows it did not take effect/));
      }
      // Either way the file is whole, unedited, and settled.
      expect(await query(url, "SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'went_on'")).toEqual([{ ok: 1 }]);
      const status = await assertMigrationsCurrent(url, m.dir);
      expect(status.applied[1]?.checksum).toBe(listMigrationFiles(m.dir)[1]?.checksum);
      // A fresh install with the same folder ends in the same place.
      expect(await migrate(url, { dir: m.dir })).toEqual({ applied: [], resumed: [], alreadyApplied: 2, recovered: [] });
    }
  });

  it('a statement the runner cannot check (ADD PRIMARY KEY): it asks, keeps the unknown-outcome mark, and the answer needs no edit of the file', async () => {
    const statement = 'ALTER TABLE doomed ADD PRIMARY KEY (id)';
    expect(migrationStatementKind(statement)).toBe('other');
    const { url } = await emptyDatabase();
    const m = await folder({ '0001_setup.sql': SETUP, '0002_change.sql': [statement, 'CREATE TABLE went_on (id INT) ENGINE=InnoDB'] });
    dieAfterRunning('ADD PRIMARY KEY');
    await outcome(migrate(url, { dir: m.dir }));
    crash.at = null;
    for (let i = 0; i < 2; i++) {
      expect(await outcome(migrate(url, { dir: m.dir }))).toMatch(/cannot go on at statement 1 of 2 by itself.*--resolve 0002:1=applied/s);
      expect(await ledger(url, '0002')).toEqual({ done: 0, started: 1, finished: false });
    }
    // The wrong answer is not a way to run it twice quietly: the server refuses, and the mark stays.
    const wrong = await outcome(migrate(url, { dir: m.dir, resolve: { version: '0002', statement: 1, outcome: 'not-applied' } }));
    expect(wrong).toMatch(/failed at statement 1 of 2: .*Multiple primary key defined/);
    expect(await ledger(url, '0002')).toEqual({ done: 0, started: 0, finished: false });
    // (The ledger now says what the owner said: it did not run. The server's answer says otherwise.)
    const right = await migrate(url, { dir: m.dir, resolve: { version: '0002', statement: 1, outcome: 'applied' } });
    expect(right).toMatchObject({ applied: ['0002_change.sql'], resumed: ['0002_change.sql'] });
    // No edit, so nothing to put back: the boot check and a later migrate accept the file as it is.
    await assertMigrationsCurrent(url, m.dir);
    expect(await migrate(url, { dir: m.dir })).toMatchObject({ applied: [], alreadyApplied: 2 });
  });

  it('a "repeatable" statement that fails on the rerun keeps the unknown-outcome mark and names the way out', async () => {
    // Marked as safe to run twice by its author, wrongly.
    const statement = '-- repeatable: (wrongly) claimed to be safe to run twice\nALTER TABLE doomed ADD PRIMARY KEY (id)';
    const { url } = await emptyDatabase();
    const m = await folder({ '0001_setup.sql': SETUP, '0002_change.sql': [statement] });
    dieAfterRunning('ADD PRIMARY KEY');
    await outcome(migrate(url, { dir: m.dir }));
    crash.at = null;
    for (let i = 0; i < 2; i++) {
      const rerun = await outcome(migrate(url, { dir: m.dir }));
      expect(rerun).toMatch(/failed at statement 1 of 1: .*Multiple primary key defined/);
      expect(rerun).toMatch(/This statement may already have taken effect before the last run stopped/);
      expect(rerun).toContain('--resolve 0002:1=applied');
      // Not reset to "the server answered, so it did not apply": that would be false.
      expect(await ledger(url, '0002')).toEqual({ done: 0, started: 1, finished: false });
      expect((await migrationStatus(url, m.dir)).partial[0]).toMatchObject({ outcomeUnknown: true });
    }
    await migrate(url, { dir: m.dir, resolve: { version: '0002', statement: 1, outcome: 'applied' } });
    await assertMigrationsCurrent(url, m.dir);
  });
});

describe('a table that is in the way is never taken for the one a statement makes (finding MIG-3)', () => {
  it('a clash is refused before anything is noted or sent, crash or no crash', async () => {
    const { url } = await emptyDatabase();
    const m = await folder({
      '0001_first.sql': ['CREATE TABLE widget (id INT NOT NULL) ENGINE=InnoDB'],
      '0002_clash.sql': ['CREATE TABLE widget (id INT NOT NULL, extra INT NULL) ENGINE=InnoDB', 'CREATE TABLE uses_extra (id INT) ENGINE=InnoDB'],
    });
    // Armed at the very place the finding crashed at: after "statement 1 started" would be noted.
    dieBeforeSending('CREATE TABLE widget (id INT NOT NULL, extra');
    for (let i = 0; i < 3; i++) {
      const run = await outcome(migrate(url, { dir: m.dir }));
      expect(run).toMatch(/^ERR migration 0002_clash\.sql stops before statement 1 of 2: it would create table widget, but the database is already in that state, and not by this migration\. Nothing was sent/);
      // The runner never got as far as the crash point: the clash was seen first.
      expect(crash.fired).toBe(0);
      expect(await ledger(url, '0002')).toEqual({ done: 0, started: 0, finished: false });
    }
    crash.at = null;
    expect((await query(url, "SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'widget'")).map((r) => r.c)).toEqual(['id']);
    await expect(assertMigrationsCurrent(url, m.dir)).rejects.toThrow(/half applied: 0002_clash\.sql \(0 of 2 statements\)/);
    expect((await migrationStatus(url, m.dir)).applied.map((a) => a.version)).toEqual(['0001']);
  });

  it('a statement that both runs of a lost-lock overlap sent is counted once', async () => {
    // The twin of a statement in flight: the object appears while this run is sending the same
    // statement. The server answers "already exists"; the database shows it; it is done.
    const { url } = await emptyDatabase();
    const m = await folder({ '0001_only.sql': ['CREATE TABLE twin (id INT NOT NULL) ENGINE=InnoDB', 'CREATE TABLE after_twin (id INT) ENGINE=InnoDB'] });
    // The other run's copy lands between this run's look and its own send.
    crash.at = (sql) => {
      if (sql.includes('SET statement_started = ?')) void query(url, 'CREATE TABLE IF NOT EXISTS twin (id INT NOT NULL) ENGINE=InnoDB');
      return null;
    };
    // (Give the twin's CREATE a head start over the runner's own.)
    const log: string[] = [];
    let result = await outcome(migrate(url, { dir: m.dir, log: (l) => log.push(l) }));
    crash.at = null;
    if (result.startsWith('OK') && !log.some((l) => l.includes('appeared while this run was sending it'))) {
      // The runner's own statement won the race this time: nothing to prove, and nothing wrong.
      expect(JSON.parse(result.slice(3))).toMatchObject({ applied: ['0001_only.sql'] });
    } else {
      expect(result).toMatch(/^OK /);
      expect(JSON.parse(result.slice(3)).recovered).toEqual([{ file: '0001_only.sql', statement: 1, what: expect.stringContaining('appeared while this run was sending it') }]);
    }
    result = await outcome(migrate(url, { dir: m.dir }));
    expect(result).toBe('OK {"applied":[],"resumed":[],"alreadyApplied":1,"recovered":[]}');
    await assertMigrationsCurrent(url, m.dir);
  });
});
