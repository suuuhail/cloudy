import { describe, expect, it } from 'vitest';
import { GUARD_TRIGGERS, triggerBodyHash } from '../../src/cli/doctor';
import { listMigrationFiles, migrationStatementKind, statementsOf } from '../../src/db/migrate';

/** A statement without its comment lines. */
const code = (statement: string): string => statement.replace(/^\s*--.*$/gm, '').trim();

describe('migration files (src/db/migrations-mariadb)', () => {
  it('are the MariaDB schema: uniquely numbered, in order, with a checksum', () => {
    const files = listMigrationFiles();
    expect(files.map((f) => f.file)).toEqual(['0001_auth.sql', '0002_core.sql', '0003_engine_and_connect.sql', '0004_job_queue.sql', '0005_claim_index_and_post_ids.sql', '0006_invited_users.sql', '0008_api_keys.sql', '0009_campaign_details.sql', '0010_api_key_campaigns_scope.sql', '0011_clip_submissions.sql', '0012_take_back.sql', '0013_facebook_submissions.sql', '0014_free_files_and_retention.sql', '0016_guest_demo.sql']);
    const versions = files.map((f) => Number(f.version));
    expect([...versions].sort((a, b) => a - b)).toEqual(versions);
    expect(new Set(versions).size).toBe(versions.length);
    for (const f of files) {
      expect(f.checksum).toMatch(/^[0-9a-f]{64}$/);
      // Checksums are taken over normalised line endings, so a CRLF checkout matches.
      expect(f.sql).not.toContain('\r');
    }
  });

  it('hold one statement between two `-- statement` lines', () => {
    // The runner sends one statement at a time (multipleStatements is off). A forgotten marker
    // would be a syntax error on the server; this finds it before a server is needed.
    let total = 0;
    for (const f of listMigrationFiles()) {
      const statements = statementsOf(f.sql);
      expect(statements.length, f.file).toBeGreaterThan(0);
      for (const s of statements) {
        total++;
        const body = code(s);
        expect(body, f.file).toMatch(/^(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE)\b/);
        if (/^CREATE (OR REPLACE )?TRIGGER\b/.test(body)) {
          // A trigger body has semicolons of its own and ends with END, without one.
          expect(body, f.file).toMatch(/\bEND$/);
          continue;
        }
        expect(body.replace(/;\s*$/, ''), `${f.file}: two statements without a marker between them?\n${body.slice(0, 200)}`).not.toContain(';');
      }
    }
    // 31 tables and 9 triggers, then the three ALTER TABLE statements of 0005, then the 15 of
    // 0006 (invited users: 4 tables, 6 ALTER TABLE, the copy into platform_app, a DROP TABLE, a
    // DELETE, and the new sign-up trigger before the old one is dropped), then the 2 tables of 0008
    // (API keys and clientRef, ADR 0011), then the 7 ALTER TABLE statements of 0009 (campaign
    // details, Campaign tools and the next-batch reminder, ADR 0012), then the 2 of 0010 (the
    // campaigns key scope), then the 6 of 0011 (Content Rewards submissions, ADR 0013: 2 tables,
    // 2 campaign columns, and the key scope check dropped and made again), then the 5 of 0012
    // (taking back a post the platform holds, ADR 0014: the take_back table, and the timer kind and
    // job queue checks each dropped and made again), then the 2 of 0013 (Facebook submissions,
    // ADR 0017: the platform check dropped and made again), then the 10 of 0014 (freed files and
    // retention, ADR 0018 and 0019: two asset columns, live_sha256 with its unique key, a lookup
    // index and the old key dropped, an index, the workspace's days and their check, maintenance_run),
    // then the 5 of 0016 (ADR 0023: the Sandbox's two tables, the mark on a guest's user, the guest
    // table, and the sign-up guard made again with a rule for guests).
    expect(total).toBe(97);
  });

  it('never use what MariaDB does not have, and never empty a table', () => {
    for (const f of listMigrationFiles()) {
      const body = statementsOf(f.sql).map(code).join('\n');
      expect(body, f.file).not.toMatch(/\bTRUNCATE\b/i);
      expect(body, f.file).not.toMatch(/::\w|\bILIKE\b|\bRETURNS TRIGGER\b|\bROW LEVEL SECURITY\b|\bCREATE (ROLE|POLICY|EXTENSION)\b/i);
      // Ids are VARCHAR(36): a stored generated column cannot be built from CHAR (error 1901).
      expect(body, f.file).not.toMatch(/\bCHAR\(36\)/);
      // Every table names its engine and the byte-exact collation.
      for (const s of statementsOf(f.sql).map(code).filter((x) => /^CREATE TABLE\b/.test(x))) {
        expect(s, f.file).toMatch(/ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;?$/);
      }
    }
  });

  it('hold only statements the runner can settle by itself after a crash (finding MIG-1)', () => {
    // If the process dies between sending a statement and recording the answer, the next run must
    // know whether the statement took effect without sending it again on a guess. It can, when
    // the statement's effect is visible in the database ('checkable': CREATE TABLE / TRIGGER /
    // INDEX, one ADD / DROP / RENAME) or the statement is safe to run twice ('repeatable': IF
    // [NOT] EXISTS, INSERT … ON DUPLICATE KEY UPDATE, or a `-- repeatable: <why>` line written by
    // the author). Anything else ('other': a plain INSERT, UPDATE x = x + 1, an ALTER TABLE with
    // several actions) would stop the migration and ask the owner: keep it out of this folder.
    const unsettled: string[] = [];
    for (const f of listMigrationFiles()) {
      statementsOf(f.sql).forEach((s, i) => {
        if (migrationStatementKind(s) === 'other') unsettled.push(`${f.file} statement ${i + 1}: ${code(s).slice(0, 80)}`);
      });
    }
    expect(unsettled, 'write the statement so that it is safe to run twice, or split it into single actions').toEqual([]);
  });

  it('define the guard triggers exactly as the doctor expects them (findings DOC-2, TEST-3)', () => {
    // The doctor compares each trigger in the database with a hash of its body. The hashes are
    // kept next to the doctor; this test holds them to the migration files, so a migration that
    // changes a trigger must change the hash too (and a reviewer sees both).
    const inFiles = new Map<string, { table: string; timing: string; event: string; body: string }>();
    for (const f of listMigrationFiles()) {
      for (const s of statementsOf(f.sql)) {
        // A later file may drop a trigger an earlier one made (0006 drops user_first_only).
        const dropped = /^DROP TRIGGER (?:IF EXISTS )?`?(\w+)`?;?$/.exec(code(s));
        if (dropped) {
          inFiles.delete(dropped[1] as string);
          continue;
        }
        // Or replace it whole (0016 does that with user_insert_guard): the last one counts.
        const m = /CREATE (?:OR REPLACE )?TRIGGER `?(\w+)`?\s+(BEFORE|AFTER)\s+(INSERT|UPDATE|DELETE)\s+ON\s+`?(\w+)`?\s+FOR EACH ROW\s+([\s\S]+)$/.exec(s);
        if (!m) {
          expect(s, f.file).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?TRIGGER/i);
          continue;
        }
        inFiles.set(m[1] as string, { timing: m[2] as string, event: m[3] as string, table: m[4] as string, body: triggerBodyHash(m[5] as string) });
      }
    }
    expect([...inFiles.keys()].sort()).toEqual(GUARD_TRIGGERS.map((t) => t.name).sort());
    for (const t of GUARD_TRIGGERS) expect({ name: t.name, ...inFiles.get(t.name) }, t.name).toEqual({ name: t.name, table: t.table, timing: t.timing, event: t.event, body: t.body });
    // White space does not count; anything else does.
    expect(triggerBodyHash('BEGIN\r\n  SET @a = 1;\nEND')).toBe(triggerBodyHash('BEGIN SET @a = 1; END'));
    expect(triggerBodyHash('BEGIN SET @a = 1; END')).not.toBe(triggerBodyHash('BEGIN SET @a = 2; END'));
    expect(triggerBodyHash('SET @nothing = 1')).not.toBe(GUARD_TRIGGERS[0]?.body);
  });
});

describe('migrationStatementKind', () => {
  it('knows which statements it can check, which are safe to run twice, and which are neither', () => {
    const kinds = (statements: string[]): string[] => statements.map((s) => `${migrationStatementKind(s)}: ${s}`);
    const checkable = [
      'CREATE TABLE `t` (id INT) ENGINE=InnoDB',
      'CREATE TRIGGER t_trg BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; END',
      'CREATE INDEX t_a_idx ON t (a)',
      'CREATE UNIQUE INDEX t_a_uq ON t (a)',
      'DROP TABLE t',
      'DROP TRIGGER t_trg',
      'DROP INDEX t_a_idx ON t',
      'RENAME TABLE a TO b',
      'ALTER TABLE t ADD COLUMN c INT NULL',
      'ALTER TABLE t ADD c INT NULL',
      'ALTER TABLE t ADD KEY t_c_idx (c)',
      'ALTER TABLE t ADD UNIQUE KEY t_c_uq (c)',
      'ALTER TABLE t ADD CONSTRAINT t_p_fk FOREIGN KEY (p) REFERENCES p (id)',
      'ALTER TABLE t ADD CONSTRAINT t_ck CHECK (c > 0)',
      'ALTER TABLE t DROP COLUMN c',
      'ALTER TABLE t DROP FOREIGN KEY t_p_fk',
      'ALTER TABLE t DROP CONSTRAINT t_ck',
      'ALTER TABLE t DROP KEY t_c_idx',
      'ALTER TABLE t RENAME COLUMN c TO d',
      '-- a comment first\nCREATE TABLE t (id INT);',
    ];
    const repeatable = [
      'CREATE TABLE IF NOT EXISTS t (id INT)',
      'CREATE OR REPLACE TABLE t (id INT)',
      'CREATE INDEX IF NOT EXISTS t_a_idx ON t (a)',
      'DROP TABLE IF EXISTS t',
      'DROP TRIGGER IF EXISTS t_trg',
      'ALTER TABLE t ADD COLUMN IF NOT EXISTS c INT NULL',
      'ALTER TABLE t MODIFY c BIGINT NOT NULL',
      "INSERT INTO t (id, v) VALUES (1, 'x') ON DUPLICATE KEY UPDATE v = 'x'",
      "-- repeatable: sets the same value whatever was there\nUPDATE t SET v = 'x' WHERE v IS NULL",
    ];
    const other = [
      "INSERT INTO t (id) VALUES (1)",
      'INSERT INTO t (id) SELECT id FROM u',
      'UPDATE t SET n = n + 1',
      'DELETE FROM t WHERE old = 1',
      // Several actions in one statement: some may have happened and some not.
      'ALTER TABLE t ADD COLUMN c INT NULL, ADD COLUMN d INT NULL',
      'ALTER TABLE t ADD PRIMARY KEY (id)',
      'ALTER TABLE t ADD COLUMN c DECIMAL(10,2) NULL, DROP COLUMN d',
      'CREATE VIEW v AS SELECT 1',
      '-- repeatable: no\nUPDATE t SET n = n + 1',
    ];
    expect(kinds(checkable)).toEqual(checkable.map((s) => `checkable: ${s}`));
    expect(kinds(repeatable)).toEqual(repeatable.map((s) => `repeatable: ${s}`));
    expect(kinds(other)).toEqual(other.map((s) => `other: ${s}`));
    // A comma inside parentheses or a string is not a second action.
    expect(migrationStatementKind('ALTER TABLE t ADD COLUMN c DECIMAL(10,2) NULL')).toBe('checkable');
    expect(migrationStatementKind("ALTER TABLE t ADD COLUMN c VARCHAR(9) NOT NULL DEFAULT 'a,b'")).toBe('checkable');
  });
});

describe('statementsOf', () => {
  it('splits on a line holding only the marker', () => {
    expect(statementsOf('CREATE TABLE a (id INT);\n-- statement\nCREATE TABLE b (id INT);\n')).toEqual(['CREATE TABLE a (id INT);', 'CREATE TABLE b (id INT);']);
    // Windows line endings and trailing blanks on the marker line.
    expect(statementsOf('CREATE TABLE a (id INT);\r\n-- statement  \r\nCREATE TABLE b (id INT);\r\n')).toEqual(['CREATE TABLE a (id INT);', 'CREATE TABLE b (id INT);']);
  });

  it('keeps a trigger body whole, and comments with their statement', () => {
    const trigger = 'CREATE TRIGGER t BEFORE UPDATE ON a FOR EACH ROW\nBEGIN\n  IF NEW.x <> OLD.x THEN\n    SIGNAL SQLSTATE \'45000\' SET MESSAGE_TEXT = \'no\';\n  END IF;\nEND';
    expect(statementsOf(`-- header comment\nCREATE TABLE a (x INT);\n-- statement\n-- why this trigger exists\n${trigger}\n`)).toEqual(['-- header comment\nCREATE TABLE a (x INT);', `-- why this trigger exists\n${trigger}`]);
  });

  it('drops parts that hold nothing but comments, and does not split on the marker inside a line', () => {
    expect(statementsOf('-- only a header\n-- statement\n\n-- statement\nCREATE TABLE a (id INT);\n-- statement\n-- trailing note\n')).toEqual(['CREATE TABLE a (id INT);']);
    expect(statementsOf('CREATE TABLE a (id INT); -- statement\n  -- statement about this\nCREATE TABLE b (id INT);')).toHaveLength(1);
    expect(statementsOf('')).toEqual([]);
  });
});
