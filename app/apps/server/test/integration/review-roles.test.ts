/**
 * What replaces the database roles of the Postgres version.
 *
 * On Postgres three roles kept the app, the engine and the migrations apart: the app role could
 * not TRUNCATE or delete from the ledger, could not switch off the single-owner rule, and the
 * engine role could not read the sign-in tables. Hostinger gives one database user with every
 * right on its database, so none of that can be a privilege any more. What holds now:
 *
 * - **Triggers** refuse the changes the roles used to refuse (tested in ./schema.test.ts and
 *   test/mariadb/schema.test.ts). This file checks that all of them exist.
 * - **The source never does what only a privilege used to stop.** TRUNCATE fires no trigger, and
 *   the two session variables that switch a guard off (@cloudy_maintenance,
 *   @cloudy_allow_additional_users) can be set by any connection. So the checks below read the
 *   source: no TRUNCATE anywhere, and the two variables only where they are allowed.
 * - **One pool, three names**: `owner`, `app` and `worker` are one connection user.
 *
 * Not replaceable, and accepted (to be recorded in an ADR): someone with the database password
 * can drop a trigger or truncate a table. The doctor reports a missing or changed trigger and a
 * missing or changed foreign key, by name (test/mariadb/doctor.test.ts).
 *
 * The checks that read the source are patterns, and a pattern can be written around. Each one is
 * therefore also run against lines that got past its first version (an owner handle reached
 * through another expression, a sign-in table in a join or a subquery, a trigger replaced
 * instead of dropped), so a weaker pattern fails here.
 *
 * The test that records which handle each HTTP route uses is test/integration/request-handles.test.ts.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { GUARD_TRIGGERS, REQUIRED_TRIGGERS } from '../../src/cli/doctor';
import { createDatabases } from '../../src/db/index';
import { useTestDatabase } from '../helpers/db';
import { createUser } from '../helpers/rows';

const tdb = useTestDatabase();

const SRC = join(import.meta.dirname, '..', '..', 'src');

/** Source files the app runs: TypeScript under src/ and the MariaDB migrations. */
function sourceFiles(): { rel: string; text: string }[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) return walk(p);
      return p.endsWith('.ts') || (p.endsWith('.sql') && p.includes('migrations-mariadb')) ? [p] : [];
    });
  return walk(SRC).map((file) => ({ rel: relative(SRC, file).replace(/\\/g, '/'), text: readFileSync(file, 'utf8') }));
}

/** `file:line: text` for every line of a source file that matches. */
function hits(pattern: RegExp, skip: (rel: string) => boolean = () => false): string[] {
  const out: string[] = [];
  for (const { rel, text } of sourceFiles()) {
    if (skip(rel)) continue;
    text.split(/\r?\n/).forEach((line, i) => {
      if (pattern.test(line)) out.push(`${rel}:${i + 1}: ${line.trim()}`);
    });
  }
  return out;
}

/**
 * The only code that may set @cloudy_maintenance, each path relative to apps/server/src:
 *
 * - maintenance/housekeeping.ts, the daily maintenance job: it thins out the records of posts that
 *   finished more than 30 days ago (attempts, all but the last state change) and old events
 *   (ADR 0019 §4);
 * - auth/remove-user.ts, which deletes the rows of an invited user's workspace when the owner
 *   deletes that user (ADR 0009 §3), after it has made sure nothing of theirs is in flight;
 * - auth/guest-posts.ts, which deletes one post of a guest of the demo when they ask for it (ADR
 *   0023 §5): only in a guest's workspace, never while the post is in flight.
 *
 * Each must set the variable on a connection of its own (`databaseInfoOf(db).openDedicated()`),
 * which is closed afterwards: never on a pooled connection, where one missed reset would leave a
 * session that can delete the ledger.
 */
const MAINTENANCE_MODULES: readonly string[] = ['auth/guest-posts.ts', 'auth/remove-user.ts', 'maintenance/housekeeping.ts'];

/** A file's text with every run of white space made one blank, so a rule cannot be dodged with a line break. */
const flat = (text: string): string => text.replace(/\s+/g, ' ');

/** `file: matched text` for every match of a pattern in the flattened text of each source file. */
function flatHits(pattern: RegExp, skip: (rel: string) => boolean = () => false): string[] {
  const out: string[] = [];
  for (const { rel, text } of sourceFiles()) {
    if (skip(rel)) continue;
    for (const m of flat(text).matchAll(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`))) out.push(`${rel}: ${m[0]}`);
  }
  return out;
}

// ---- the rules, as functions of a source text, so each can be tried on lines that must be caught

/** Statements that take a guard away: a trigger, a key or a table dropped, or a trigger replaced. */
const DESTRUCTIVE_DDL =
  /\b(?:drop (?:trigger|table|index|key|foreign key|constraint|primary key|database|schema)|create or replace (?:trigger|table)|alter table \S+ (?:disable keys|drop\b)|rename table)\b[^;'"`]{0,60}/i;

/** Ways of reaching the unchecked `owner` handle of a Databases object. */
const OWNER_HANDLE = [
  // property access, however the object was come by: dbs.owner, getDatabases().owner, x['owner']
  /\.\s*owner\b(?!\s*[:(])|\[\s*['"`]owner['"`]\s*\]/,
  // destructuring: const { owner } = …, const { owner: db } = …
  /\b(?:const|let|var)\s*\{[^}]*\bowner\b[^}]*\}\s*=/,
  /\bownerDb\b/,
];
function ownerHandleUses(text: string): string[] {
  const t = flat(text);
  return OWNER_HANDLE.flatMap((re) => [...t.matchAll(new RegExp(re.source, 'g'))].map((m) => m[0]));
}

const SIGN_IN = '(?:user|session|account|verification)';
const TABLE_METHODS =
  '(?:selectFrom|insertInto|updateTable|deleteFrom|replaceInto|mergeInto|using|innerJoin|leftJoin|rightJoin|fullJoin|crossJoin|innerJoinLateral|leftJoinLateral|crossJoinLateral|crossApply|outerApply)';
/** Where a text names a sign-in table as a table: in a query-builder call, or in SQL. */
function signInTableUses(text: string): string[] {
  const t = flat(text);
  const out: string[] = [];
  // Builder: the first argument of a table method, a string or an array of strings.
  const call = new RegExp(String.raw`\b${TABLE_METHODS}\(\s*(\[[^\]]*\]|['"\`][^'"\`]*['"\`])`, 'g');
  const named = new RegExp(String.raw`['"\`]${SIGN_IN}(?:\s+as\s+\w+)?['"\`]`);
  for (const m of t.matchAll(call)) if (named.test(m[1] as string)) out.push(m[0]);
  // SQL in a template: the whole template, wherever its lines break. A sign-in table as a bare
  // or backticked word (a value such as 'user' sits in quotes and is not one).
  const word = new RegExp(String.raw`(?:^|[\s,(\`\\])${SIGN_IN}(?=[\s,)\`.;\\]|$)`, 'i');
  for (const m of t.matchAll(/sql(?:<[^`]*?>)?`((?:[^`\\]|\\.)*)`/g)) if (word.test(m[1] as string)) out.push(`sql\`${(m[1] as string).slice(0, 80)}\``);
  // SQL in any other string: after a keyword that takes a table.
  const afterKeyword = new RegExp(String.raw`\b(?:from|join|into|update|table)\s+\`?${SIGN_IN}\b(?!\s*[:=])`, 'gi');
  for (const m of t.matchAll(/(['"])((?:(?!\1)[^\\]|\\.)*)\1/g)) for (const hit of (m[2] as string).matchAll(afterKeyword)) out.push(hit[0]);
  return out;
}

describe('what the source must never do', () => {
  it('never issues TRUNCATE (it fires no trigger, so it would empty the ledger without a trace)', () => {
    // The word itself is kept out of src/, comments included: there is no good reason to write it.
    expect(hits(/truncate/i)).toEqual([]);
  });

  it('sets the two guard-override variables only where that is allowed, and only on a connection of its own', () => {
    const inMigrations = (rel: string): boolean => rel.startsWith('db/migrations-mariadb/');
    // The triggers read the variables; the migrations are where they are defined.
    expect(hits(/cloudy_allow_additional_users/, inMigrations)).toEqual([]);
    expect(hits(/cloudy_maintenance/, (rel) => inMigrations(rel) || MAINTENANCE_MODULES.includes(rel))).toEqual([]);
    // And they are really there, so this test is looking for the right words.
    expect(hits(/@cloudy_allow_additional_users/).length).toBeGreaterThan(0);
    expect(hits(/@cloudy_maintenance/).length).toBeGreaterThan(0);
    // No other variable of ours switches anything: a new one must be added to this test.
    const variables = new Set(hits(/@cloudy_[a-z_]+/).flatMap((line) => line.match(/@cloudy_[a-z_]+/g) ?? []));
    expect([...variables].sort()).toEqual(['@cloudy_allow_additional_users', '@cloudy_maintenance']);
    // No statement in src/ changes a session at all, outside the pool's own setup (finding CONN-4).
    expect(flatHits(/\bset\s+(?:session\s|global\s|@@?\w)[^'"`]{0,40}/i, (rel) => rel === 'db/pool.ts' || inMigrations(rel) || MAINTENANCE_MODULES.includes(rel))).toEqual([]);
    // The maintenance module switches the guard off on a connection that is closed afterwards.
    const files = new Map(sourceFiles().map((f) => [f.rel, f.text]));
    for (const rel of MAINTENANCE_MODULES) {
      const text = files.get(rel);
      expect(text, `${rel} is listed as a maintenance module but does not exist`).toBeDefined();
      expect(text, `${rel}: open a connection of its own with databaseInfoOf(db).openDedicated()`).toMatch(/\bopenDedicated\s*\(/);
      expect(text, `${rel}: never set the override on a pooled connection`).not.toMatch(/\.connection\s*\(\s*\)/);
      expect(text, `${rel}: close the connection when done`).toMatch(/\.close\s*\(\s*\)/);
    }
  });

  it('never drops or replaces a trigger, a key or a table, and never loosens a check or the strict mode (finding TEST-2)', () => {
    // The migration runner reads these words in migration files to tell what a statement does;
    // it sends none of its own (checked below).
    const runner = (rel: string): boolean => rel === 'db/migrate.ts';
    // A migration that has to drop something is listed here, by file and statement, after review.
    const REVIEWED: readonly string[] = [
      // 0006 (ADR 0009 §2): the platform apps move to the install-wide platform_app (copied first,
      // sealed secrets as they were); the two references are re-made on it in the next statement.
      'db/migrations-mariadb/0006_invited_users.sql: ALTER TABLE channel DROP FOREIGN KEY channel_app_credential_fk',
      'db/migrations-mariadb/0006_invited_users.sql: ALTER TABLE oauth_state DROP FOREIGN KEY oauth_state_app_credential_fk',
      'db/migrations-mariadb/0006_invited_users.sql: DROP TABLE app_credential',
      // 0006 (ADR 0009 §1): user_insert_guard replaces the single-owner trigger; it is created first.
      'db/migrations-mariadb/0006_invited_users.sql: DROP TRIGGER IF EXISTS user_first_only',
      // 0010 (ADR 0012 §3c, 2026-11-26): the check on api_key.scopes is re-made in the next
      // statement, allowing the same scope names plus `campaigns` (and room for five).
      'db/migrations-mariadb/0010_api_key_campaigns_scope.sql: ALTER TABLE api_key DROP CONSTRAINT api_key_scopes_ck',
      // 0011 (ADR 0013 §10, 2026-11-26): the same check re-made in the next statement, allowing
      // the same scope names plus `submissions` (and room for six).
      'db/migrations-mariadb/0011_clip_submissions.sql: ALTER TABLE api_key DROP CONSTRAINT api_key_scopes_ck',
      // 0012 (ADR 0014, 2026-11-26): the timer kind and job queue checks re-made in the next
      // statement each, allowing the same values plus `take_back` / `cc.take_back`.
      'db/migrations-mariadb/0012_take_back.sql: ALTER TABLE engine_timer DROP CONSTRAINT engine_timer_kind_ck',
      'db/migrations-mariadb/0012_take_back.sql: ALTER TABLE queue_job DROP CONSTRAINT queue_job_queue_ck',
      // 0013 (ADR 0017, 2026-11-29): the submission platform check re-made in the next statement,
      // allowing the same platforms plus `facebook`.
      'db/migrations-mariadb/0013_facebook_submissions.sql: ALTER TABLE clip_submission DROP CONSTRAINT clip_submission_platform_ck',
      // 0014 (ADR 0018 §3, 2026-12-03): the one-asset-per-file key moves from sha256 to
      // live_sha256 (the sha256 of a file that was not freed); the new key and a plain lookup
      // index are made in the statements before.
      'db/migrations-mariadb/0014_free_files_and_retention.sql: ALTER TABLE asset DROP KEY asset_ws_sha_uq',
      // 0016 (ADR 0023 §3, 2026-12-30): the sign-up guard made again in one step, with a rule for
      // guests of the demo in front; for everyone else it is word for word what 0006 made.
      'db/migrations-mariadb/0016_guest_demo.sql: CREATE OR REPLACE TRIGGER user_insert_guard AFTER INSERT ON ',
    ];
    expect(flatHits(DESTRUCTIVE_DDL, runner)).toEqual(REVIEWED);
    expect(hits(/foreign_key_checks|unique_checks|check_constraint_checks/i)).toEqual([]);
    // sql_mode is set in one place, the pool; nothing else may loosen it for a session.
    expect(hits(/sql_mode\s*=/i, (rel) => rel === 'db/pool.ts')).toEqual([]);
    // Extra session statements and the statement hook are doors for tests only: src/ never passes any.
    expect(hits(/extraSessionSetup|beforeQuery/, (rel) => rel === 'db/pool.ts' || rel === 'db/index.ts')).toEqual([]);

    // The runner's own statements: the ledger and the catalogue, nothing else.
    const migrate = sourceFiles().find((f) => f.rel === 'db/migrate.ts')?.text ?? '';
    const own = [...flat(migrate).matchAll(/(['"`])((?:SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|REPLACE|RENAME|SET|GRANT)\b(?:(?!\1)[^\\]|\\.)*)\1/g)].map((m) => m[2] as string);
    expect(own.length).toBeGreaterThan(8);
    expect(own.filter((statement) => !/\b(schema_migrations|information_schema)\b/.test(statement))).toEqual([]);

    // The rule itself, on lines that got past its first version.
    for (const line of [
      'DROP TRIGGER attempt_no_delete',
      'drop\n   trigger   attempt_no_delete',
      'CREATE OR REPLACE TRIGGER attempt_no_delete BEFORE DELETE ON attempt FOR EACH ROW BEGIN END',
      'create or\nreplace trigger attempt_no_delete before delete on attempt for each row begin end',
      'ALTER TABLE attempt DROP INDEX attempt_one_open_per_part_uq',
      'ALTER TABLE attempt DROP KEY attempt_one_success_per_part_uq',
      'ALTER TABLE attempt DROP FOREIGN KEY attempt_part_fk',
      'alter table `attempt`\n  drop constraint attempt_accepted_has_id_ck',
      'DROP INDEX attempt_one_open_per_part_uq ON attempt',
      'DROP TABLE attempt',
      'CREATE OR REPLACE TABLE attempt (id INT)',
      'RENAME TABLE attempt TO attempt_old',
      'ALTER TABLE attempt DROP COLUMN won_part_id',
    ]) {
      expect(DESTRUCTIVE_DDL.test(flat(line)), line).toBe(true);
    }
    for (const line of ['CREATE TRIGGER x BEFORE DELETE ON attempt FOR EACH ROW BEGIN END', 'ALTER TABLE attempt ADD COLUMN note TEXT NULL', 'a raindrop table', 'CREATE INDEX x ON attempt (outcome)']) {
      expect(DESTRUCTIVE_DDL.test(flat(line)), line).toBe(false);
    }
  });

  it('uses the unchecked test handle `owner` nowhere (finding TEST-2)', () => {
    // In tests `dbs.owner` skips the workspace-filter check (it is the test's own handle). Code
    // under src/ must therefore never reach for it, or it would escape the proof. The LinkedIn
    // connector has a field of its own called `owner` (the post's author); nothing else does.
    const allowed = (rel: string): boolean => rel === 'db/index.ts' || rel.startsWith('connectors/linkedin/');
    const found = sourceFiles()
      .filter((f) => f.rel.endsWith('.ts') && !allowed(f.rel))
      .flatMap((f) => ownerHandleUses(f.text).map((use) => `${f.rel}: ${use}`));
    expect(found).toEqual([]);
    // The connector's own field is not a database handle: no file there touches the databases.
    expect(hits(/\bdbs\b|getDatabases|ownerDb|Databases\b/, (rel) => !rel.startsWith('connectors/linkedin/'))).toEqual([]);

    for (const line of [
      'deps.dbs.owner.selectFrom("delivery")',
      'ownerDb()',
      "getDatabases().owner.selectFrom('delivery')",
      'const { owner } = deps.dbs;',
      'const { app, owner: db } = getDatabases();',
      "deps.dbs['owner']",
      'databases.owner',
      'const db = dbs\n  .owner;',
      'const run = ownerDb;',
    ]) {
      expect(ownerHandleUses(line).length, line).toBeGreaterThan(0);
    }
    for (const line of ["role: 'owner'", "health_reason: 'Removed by the owner.'", 'owner: z.string().min(1),', 'const owner = authorOf(ctx.channel);', '// the owner signs in']) {
      expect(ownerHandleUses(line), line).toEqual([]);
    }
  });

  it('keeps the engine away from the sign-in tables (finding TEST-2)', () => {
    // On Postgres the engine's role had no right to read password hashes and session tokens.
    const found = sourceFiles()
      .filter((f) => f.rel.startsWith('engine/') && f.rel.endsWith('.ts'))
      .flatMap((f) => signInTableUses(f.text).map((use) => `${f.rel}: ${use}`));
    expect(found).toEqual([]);

    for (const line of [
      "db.selectFrom('user')",
      'db.selectFrom("session as s")',
      "db.selectFrom(['member', 'user'])",
      "db.selectFrom('member').crossJoin('user')",
      "db.selectFrom('member').innerJoin('account as a', 'a.userId', 'member.user_id')",
      "db.selectFrom('member').leftJoinLateral('verification', (j) => j.onTrue())",
      "db.deleteFrom(\n  'session',\n)",
      'sql`select id from user`',
      'sql`select p.id\n  from piece p\n  left join user u on u.id = p.author_id`',
      'sql`select 1 from member m inner join session s on s.userId = m.user_id`',
      'sql`select 1 from member m where exists (select 1 from account a where a.userId = m.user_id)`',
      'sql`select 1 from member m where m.user_id in (select id from user)`',
      'sql`select * from member, verification`',
      'sql<{ n: number }>`select count(*) as n from \\`user\\``',
      "CompiledQuery.raw('select id from user where id = ?', [id])",
      'conn.run("delete from session where expiresAt < now(3)")',
    ]) {
      expect(signInTableUses(line).length, line).toBeGreaterThan(0);
    }
    for (const line of [
      "actor: 'user',",
      "assertTransition('missed', 'publishing', { anyPartLive: f.live, actor: 'user', trigger: 'publish_now' });",
      "sql`select id from delivery where workspace_id = ${ws} and actor = 'user'`",
      "db.selectFrom('notification').select('user_id').where('workspace_id', '=', ws)",
      'sql`select user_id from notification where workspace_id = ${ws}`',
      "reason: 'Cancelled by the user from the session list.'",
    ]) {
      expect(signInTableUses(line), line).toEqual([]);
    }
  });

  it('opens connections in one place (finding WF-5)', () => {
    // Under test every statement is read on its way out because it leaves through the pool that
    // db/index.ts made (or a connection opened from it). Code that opened a pool or a connection
    // of its own from a URL would be outside that proof.
    expect(hits(/from 'mysql2/, (rel) => rel === 'db/pool.ts')).toEqual([]);
    expect(hits(/\bopenDedicatedConnection\b/, (rel) => ['db/pool.ts', 'db/index.ts', 'db/migrate.ts'].includes(rel))).toEqual([]);
    expect(hits(/\b(createKysely|createPool)\b/, (rel) => rel === 'db/pool.ts' || rel === 'db/index.ts')).toEqual([]);
    // createDatabases: the server's entry point and the command-line tools, by name.
    const callers = [...new Set(hits(/\bcreateDatabases\s*\(/, (rel) => rel === 'db/index.ts').map((line) => line.split(':')[0]))].sort();
    // cron/submitter.ts: the Content Rewards submit job (ADR 0013), a cron program like the publisher.
    expect(callers).toEqual(['cli/doctor.ts', 'cron/publisher.ts', 'cron/submitter.ts', 'main.ts']);
  });
});

describe('what the database still enforces', () => {
  it('every guard trigger exists, on the right table and event, and the doctor checks the same nine', async () => {
    const rows = await sql<{ name: string; tbl: string; timing: string; event: string }>`
      select trigger_name as name, event_object_table as tbl, action_timing as timing, event_manipulation as event
      from information_schema.triggers where trigger_schema = database() order by trigger_name`.execute(tdb().dbs.owner);
    expect(rows.rows).toEqual([
      { name: 'attempt_guard_insert', tbl: 'attempt', timing: 'BEFORE', event: 'INSERT' },
      { name: 'attempt_guard_update', tbl: 'attempt', timing: 'BEFORE', event: 'UPDATE' },
      { name: 'attempt_no_delete', tbl: 'attempt', timing: 'BEFORE', event: 'DELETE' },
      { name: 'delivery_state_change_no_delete', tbl: 'delivery_state_change', timing: 'BEFORE', event: 'DELETE' },
      { name: 'delivery_state_change_no_update', tbl: 'delivery_state_change', timing: 'BEFORE', event: 'UPDATE' },
      { name: 'event_no_delete', tbl: 'event', timing: 'BEFORE', event: 'DELETE' },
      { name: 'event_no_update', tbl: 'event', timing: 'BEFORE', event: 'UPDATE' },
      { name: 'part_guard', tbl: 'part', timing: 'BEFORE', event: 'UPDATE' },
      { name: 'user_insert_guard', tbl: 'user', timing: 'AFTER', event: 'INSERT' },
    ]);
    // The doctor looks for the same set, on the same tables and events (and at each body:
    // test/unit/migrations.test.ts and test/mariadb/doctor.test.ts).
    expect([...REQUIRED_TRIGGERS].sort()).toEqual(rows.rows.map((r) => r.name));
    expect([...GUARD_TRIGGERS].map((t) => ({ name: t.name, tbl: t.table, timing: t.timing, event: t.event })).sort((a, b) => a.name.localeCompare(b.name))).toEqual(rows.rows);
  });

  it('the override variables are off on every pooled connection, also after a test used one', async () => {
    const { dbs } = tdb();
    await createUser(dbs.owner);
    // Hold every connection of each pool at once and ask each session.
    for (const [db, size] of [
      [dbs.app, 8],
      [dbs.owner, 3],
    ] as const) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let ready = 0;
      const sessions = Array.from({ length: size }, () =>
        db.connection().execute(async (conn) => {
          const r = await sql<{ id: number; users: string | null; maintenance: string | null }>`
            select connection_id() as id, @cloudy_allow_additional_users as users, @cloudy_maintenance as maintenance`.execute(conn);
          if (++ready === size) release();
          await gate;
          return r.rows[0];
        }),
      );
      const rows = await Promise.all(sessions);
      expect(new Set(rows.map((r) => r?.id)).size).toBe(size);
      for (const row of rows) expect(row).toMatchObject({ users: null, maintenance: null });
    }
  });
});

describe('one pool, three names', () => {
  it('owner, app and worker are the same handle over one pool and one user', async () => {
    const { url } = tdb();
    const dbs = createDatabases(url, { max: 2 });
    try {
      expect(dbs.owner).toBe(dbs.app);
      expect(dbs.worker).toBe(dbs.app);
      expect(dbs.url).toBe(url);
      const who = await Promise.all([dbs.owner, dbs.app, dbs.worker].map((db) => sql<{ u: string }>`select current_user() as u`.execute(db)));
      expect(new Set(who.map((r) => r.rows[0]?.u)).size).toBe(1);
    } finally {
      await dbs.destroy();
      // Destroying twice is harmless.
      await dbs.destroy();
    }
  });

  it('still takes the three URLs of the old call sites when they are one and the same, and refuses them when they differ', async () => {
    const { url } = tdb();
    const same = createDatabases({ ownerUrl: url, appUrl: url, workerUrl: url }, { appMax: 1, workerMax: 1, ownerMax: 1 });
    try {
      expect(same.url).toBe(url);
      expect(same.app).toBe(same.owner);
      expect((await sql<{ one: number }>`select 1 as one`.execute(same.worker)).rows).toEqual([{ one: 1 }]);
    } finally {
      await same.destroy();
    }
    const other = new URL(url);
    other.username = 'someone_else';
    const elsewhere = other.toString();
    expect(() => createDatabases({ ownerUrl: url, appUrl: elsewhere, workerUrl: url })).toThrow(/three database URLs differ.*one database user/);
    expect(() => createDatabases({ ownerUrl: url, appUrl: url, workerUrl: elsewhere })).toThrow(/three database URLs differ/);
    // The message does not repeat the URLs (they hold the password).
    try {
      createDatabases({ ownerUrl: url, appUrl: elsewhere, workerUrl: url });
    } catch (err) {
      expect((err as Error).message).not.toContain(decodeURIComponent(new URL(url).password));
      expect((err as Error).message).not.toContain('someone_else');
    }
  });
});
