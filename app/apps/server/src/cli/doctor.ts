/**
 * Environment checks (first-run.md §12). `npm run doctor` prints them; GET /api/doctor returns the
 * same list for the Settings page.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { sql, type Kysely } from 'kysely';
import type { DoctorCheck, DoctorResponse, DoctorStatus } from '@cloudclipp/shared';
import { loadConfigOrExit, type Config } from '../config/index';
import { createDatabases, type Databases } from '../db/index';
import { migrationStatus } from '../db/migrate';
import { parseDatabaseUrl, SESSION_LOCK_WAIT_SECONDS, SESSION_SQL_MODE } from '../db/pool';
import { resolveMediaToolPaths } from '../media/bundled-tools';
import { checkMediaListenerReachable } from '../media/reachability';
import { SCHEMA_FOREIGN_KEYS, TENANT_TABLES, TENANT_WORKSPACE_KEYS, type DB } from '../db/types';
import { keyIdFor, decodeKek } from '../vault/index';
import { isMainModule } from './is-main';
import { guestLoginCheck } from './guest-login-check';
import { outboundProxyCheck } from './outbound-proxy-check';

const GB = 1024 ** 3;

export interface GuardTrigger {
  readonly name: string;
  readonly table: string;
  readonly timing: 'BEFORE' | 'AFTER';
  readonly event: 'INSERT' | 'UPDATE' | 'DELETE';
  /** sha256 of the trigger's body (BEGIN … END) as the migrations define it, see `triggerBodyHash`. */
  readonly body: string;
}

/**
 * The triggers that enforce what the engine relies on (engine.md §8, ADR 0009): who may become a user,
 * the part and attempt ledger guards, and the append-only logs. With one database user nothing
 * stops a trigger from being dropped or replaced by hand, so the doctor checks each one: that it
 * exists, on its table, at its moment, and that its body is the one the migrations define (a
 * trigger of the right name that does nothing must not pass).
 *
 * A test compares the hashes with the migration files and with a freshly migrated database. A
 * migration that changes a trigger changes its hash here.
 */
export const GUARD_TRIGGERS: readonly GuardTrigger[] = [
  { name: 'user_insert_guard', table: 'user', timing: 'AFTER', event: 'INSERT', body: 'd33dc2cf23e80fb0154ff01991e186e90aeee1b2f5e36cd7ea3152e4c2b35c23' },
  { name: 'part_guard', table: 'part', timing: 'BEFORE', event: 'UPDATE', body: '0c87770f7bf3206bd3cb9e39d09381a1fb7d993e872713974d435b2e2883b9f9' },
  { name: 'attempt_guard_insert', table: 'attempt', timing: 'BEFORE', event: 'INSERT', body: 'cc73d09f566523b689726f49eafbbfcef97f6b6cfbe71d1bd025bf2f890c3156' },
  { name: 'attempt_guard_update', table: 'attempt', timing: 'BEFORE', event: 'UPDATE', body: 'd7925d40a0f101423c10907b39e28cbd961fdd4846ecd6e622f69b15827281c3' },
  { name: 'attempt_no_delete', table: 'attempt', timing: 'BEFORE', event: 'DELETE', body: '8913aafcf7f7f81de66dcd452b07234fb07413b39ddd013362563c635738c0b6' },
  { name: 'delivery_state_change_no_update', table: 'delivery_state_change', timing: 'BEFORE', event: 'UPDATE', body: 'a2144edd7cacdd0a4fbaca4a9d4260448f6a09f6a0adc180f76d1d9433e712e6' },
  { name: 'delivery_state_change_no_delete', table: 'delivery_state_change', timing: 'BEFORE', event: 'DELETE', body: '740a392f49bb05b62bff7f4fa421b196a55ba35b4da73b7f28ee2582a655d007' },
  { name: 'event_no_update', table: 'event', timing: 'BEFORE', event: 'UPDATE', body: '063364d8b596c40da70168c27dc3b832ca5de2a208d785c739c945739421aa82' },
  { name: 'event_no_delete', table: 'event', timing: 'BEFORE', event: 'DELETE', body: '86c6ca0070437602284ab0a6f92269b1317dbf4fa32f2ae867d40c4b76f3c71f' },
];

/** The names of GUARD_TRIGGERS. */
export const REQUIRED_TRIGGERS: readonly string[] = GUARD_TRIGGERS.map((t) => t.name);

/**
 * sha256 of a trigger body with every run of white space made one blank, so that line endings
 * and indentation do not count. `body` is what information_schema.triggers.action_statement
 * holds: the text from BEGIN to END.
 */
export function triggerBodyHash(body: string): string {
  return createHash('sha256').update(body.replace(/\s+/g, ' ').trim()).digest('hex');
}

/** Oldest MariaDB the SQL in this app runs on (INSERT … RETURNING, SKIP LOCKED, JSON, CHECK). */
const MIN_MARIADB: readonly [number, number] = [10, 6];

/** `11.8.9-MariaDB-log` -> [11, 8]; null when the server is not MariaDB. */
export function mariadbVersion(versionText: string): [number, number] | null {
  if (!/mariadb/i.test(versionText)) return null;
  const m = /(\d+)\.(\d+)\.\d+-MariaDB/i.exec(versionText) ?? /^(\d+)\.(\d+)/.exec(versionText);
  return m?.[1] && m[2] ? [Number(m[1]), Number(m[2])] : null;
}

/** What a login may do to the schema of one database, read from its grants. */
export interface LoginRights {
  /** DROP on the database or on a table of it (or on everything). */
  drop: boolean;
  /** ALTER on the database or on a table of it. */
  alter: boolean;
  /** TRIGGER on the database or on a table of it: add and remove triggers. */
  trigger: boolean;
  /** Which of SELECT, INSERT, UPDATE and DELETE the login does not have on the whole database. */
  missing: string[];
  /** The login also holds roles; their rights are not in its own grants. */
  roles: boolean;
}

/**
 * A line of SHOW GRANTS cut before `IDENTIFIED` (the password hash follows it) and before the
 * account (` TO user@host`): what is left names privileges and the object, nothing else.
 */
export function maskGrant(line: string): string {
  const cut = line.search(/\sIDENTIFIED\b/i);
  const kept = cut === -1 ? line : line.slice(0, cut);
  const to = kept.search(/\sTO\s/i);
  return (to === -1 ? kept : kept.slice(0, to)).trim();
}

/** `_` and `%` are wildcards in the database part of a grant; `\_` and `\%` are the characters. */
function grantCoversDatabase(pattern: string, database: string): boolean {
  if (pattern === '*') return true;
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i] as string;
    if (ch === '\\' && i + 1 < pattern.length) re += (pattern[++i] as string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    else if (ch === '%') re += '.*';
    else if (ch === '_') re += '.';
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  // Database names compare without case on some servers: when in doubt, the grant applies.
  return new RegExp(`^${re}$`, 'i').test(database);
}

/**
 * Reads what a login may do to `database` out of its SHOW GRANTS lines. Every line is masked
 * first (`maskGrant`), so neither a password hash nor the account is ever looked at.
 */
export function loginRights(grants: readonly string[], database: string): LoginRights {
  const rights: LoginRights = { drop: false, alter: false, trigger: false, missing: [], roles: false };
  const whole = new Set<string>();
  for (const line of grants) {
    const grant = maskGrant(line);
    const m = /^GRANT\s+(.+?)\s+ON\s+(?:(TABLE|FUNCTION|PROCEDURE|PACKAGE(?:\s+BODY)?)\s+)?(\S.*)$/i.exec(grant);
    if (!m) {
      // `GRANT role TO account` has no ON: a role, whose own grants are not shown here.
      if (/^GRANT\s/i.test(grant)) rights.roles = true;
      continue;
    }
    if (m[2] && !/^TABLE$/i.test(m[2])) continue; // rights on a routine
    const object = /^(\*|`(?:[^`]|``)*`)\.(\*|`(?:[^`]|``)*`)$/.exec((m[3] as string).trim());
    if (!object) continue;
    const databasePart = (object[1] as string) === '*' ? '*' : (object[1] as string).slice(1, -1).replace(/``/g, '`');
    if (!grantCoversDatabase(databasePart, database)) continue;
    const onWholeDatabase = object[2] === '*';
    // Privileges, without their column lists: `SELECT (a, b), INSERT` -> SELECT, INSERT.
    const privileges = (m[1] as string)
      .replace(/\([^)]*\)/g, '')
      .split(',')
      .map((x) => x.trim().replace(/\s+/g, ' ').toUpperCase())
      .filter((x) => x !== '');
    for (const privilege of privileges) {
      const all = privilege === 'ALL PRIVILEGES' || privilege === 'ALL';
      if (all || privilege === 'DROP') rights.drop = true;
      if (all || privilege === 'ALTER') rights.alter = true;
      if (all || privilege === 'TRIGGER') rights.trigger = true;
      if (onWholeDatabase) {
        if (all) for (const needed of RUNTIME_PRIVILEGES) whole.add(needed);
        else whole.add(privilege);
      }
    }
  }
  rights.missing = RUNTIME_PRIVILEGES.filter((needed) => !whole.has(needed));
  return rights;
}

/** What the restricted login of the running app needs on the database, and all it should have. */
export const RUNTIME_PRIVILEGES: readonly string[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];

export interface DoctorDeps {
  config: Config;
  /**
   * The database handle of the running app: the login the app connects with (APP_DATABASE_URL
   * when it is set, else DATABASE_URL). Version, session settings and the login's own grants are
   * read through it.
   */
  db: Kysely<DB>;
  /**
   * A handle on the login that owns the tables (DATABASE_URL), for the checks of the schema
   * itself: the migration ledger, the guard triggers and the tenancy keys. A login without the
   * TRIGGER right is not shown any trigger, so a restricted login cannot make that check.
   * Default: `db` when there is one login; with a second login the doctor opens DATABASE_URL
   * itself for these checks and closes it again.
   */
  schemaDb?: Kysely<DB>;
  /**
   * How many YouTube apps the install has. The default reads `platform_app` (ADR 0009 §2: the
   * apps belong to the install); a test may pass its own count.
   */
  countYoutubeApps?: () => Promise<number>;
  fetch?: typeof fetch;
  /** Skip network checks (tests). */
  offline?: boolean;
}

function check(id: string, label: string, status: DoctorStatus, detail: string): DoctorCheck {
  return { id, label, status, detail };
}

async function timed<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => (t = setTimeout(() => rej(new Error(`timed out after ${ms} ms`)), ms)))]);
  } finally {
    if (t) clearTimeout(t);
  }
}

function runVersion(cmd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, ['-version'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve(out.split(/\r?\n/)[0] ?? '') : reject(new Error(`exit ${code}`))));
  });
}

function nodeVersionOk(v: string): boolean {
  const [maj = 0, min = 0] = v.split('.').map(Number);
  return maj > 22 || (maj === 22 && min >= 12);
}

export async function runDoctor(deps: DoctorDeps): Promise<DoctorResponse> {
  const { config } = deps;
  const f = deps.fetch ?? fetch;
  const checks: DoctorCheck[] = [];
  // One login (the default): every check runs on `db`. Two logins: the schema checks run on the
  // owning login, opened here for the length of this call unless the caller handed one in.
  const twoLogins = config.APP_DATABASE_URL !== undefined && config.APP_DATABASE_URL !== config.DATABASE_URL;
  let opened: Databases | undefined;
  let schemaDb = deps.schemaDb ?? deps.db;
  if (!deps.schemaDb && twoLogins) {
    opened = createDatabases(config.DATABASE_URL, { max: 1 });
    schemaDb = opened.app;
  }
  try {
    return await runChecks(deps, checks, f, schemaDb, twoLogins);
  } finally {
    await opened?.destroy().catch(() => undefined);
  }
}

/**
 * The running app's login, as information: which of the two forms is configured, and whether
 * that login could drop or alter tables or change triggers. Nothing of the grants themselves is
 * printed (they hold the account and a password hash).
 */
async function loginNote(db: Kysely<DB>, twoLogins: boolean): Promise<{ text: string; concern: boolean }> {
  const which = twoLogins ? 'The running app uses APP_DATABASE_URL, a second login' : 'The running app uses DATABASE_URL (one login, the default)';
  let rights: LoginRights;
  try {
    const database = (await timed(sql<{ db: string | null }>`select database() as db`.execute(db), 5000)).rows[0]?.db ?? '';
    const grants = await timed(sql<Record<string, unknown>>`show grants`.execute(db), 5000);
    // One column per row, named after the account: only its value is read.
    rights = loginRights(grants.rows.map((row) => String(Object.values(row)[0] ?? '')), database);
  } catch {
    // The driver's own words could name the account: not repeated here.
    return { text: `${which}; its rights could not be read.`, concern: false };
  }
  const can = [rights.drop ? 'DROP' : '', rights.alter ? 'ALTER' : '', rights.trigger ? 'change triggers' : ''].filter((x) => x !== '');
  const roles = rights.roles ? ' It also holds roles, whose rights are not counted here.' : '';
  if (!twoLogins) {
    return {
      text: `${which}. It ${can.length ? `can ${can.join(', ')}` : 'cannot DROP, ALTER or change triggers'}, as the login that owns the tables. Optional: APP_DATABASE_URL takes a second login with only ${RUNTIME_PRIVILEGES.join(', ')}.${roles}`,
      concern: false,
    };
  }
  const lacks = rights.missing.length ? ` It does not have ${rights.missing.join(', ')} on the whole database; the app needs ${RUNTIME_PRIVILEGES.join(', ')}.` : '';
  if (can.length === 0) return { text: `${which}. It cannot DROP, ALTER or change triggers.${lacks}${roles}`, concern: rights.missing.length > 0 };
  return {
    text: `${which}, but it can still ${can.join(', ')}. Give it only ${RUNTIME_PRIVILEGES.join(', ')} on the database, or leave APP_DATABASE_URL empty.${lacks}${roles}`,
    concern: true,
  };
}

async function runChecks(deps: DoctorDeps, checks: DoctorCheck[], f: typeof fetch, schemaDb: Kysely<DB>, twoLogins: boolean): Promise<DoctorResponse> {
  const { config } = deps;

  // Node
  const nodeV = process.versions.node;
  checks.push(check('node', 'Node.js version', nodeVersionOk(nodeV) ? 'pass' : 'fail', `v${nodeV} (needs >= 22.12)`));

  // Database
  let dbOk = false;
  let version: [number, number] | null = null;
  try {
    const r = await timed(sql<{ v: string }>`select version() as v`.execute(deps.db), 5000);
    dbOk = true;
    const text = r.rows[0]?.v ?? '?';
    version = mariadbVersion(text);
    // Host, user and database as the app understood its database URL (never the password): a
    // password with an unencoded # or @ shows up here as a wrong host or user.
    const t = parseDatabaseUrl(twoLogins && config.APP_DATABASE_URL ? config.APP_DATABASE_URL : config.DATABASE_URL);
    const where = `${t.user}@${t.host}:${t.port}/${t.database}`;
    const login = await loginNote(deps.db, twoLogins);
    const oldEnough = version !== null && (version[0] > MIN_MARIADB[0] || (version[0] === MIN_MARIADB[0] && version[1] >= MIN_MARIADB[1]));
    checks.push(
      check(
        'db',
        'Database reachable',
        // The login is information: it never fails the check, and only a second login that is
        // not restricted (or lacks what the app needs) is worth a warning.
        oldEnough ? (login.concern ? 'warn' : 'pass') : 'fail',
        oldEnough ? `MariaDB ${text} (${where}). ${login.text}` : `${text} (${where}): Cloudy needs MariaDB ${MIN_MARIADB[0]}.${MIN_MARIADB[1]} or later.`,
      ),
    );
  } catch (err) {
    checks.push(check('db', 'Database reachable', 'fail', `${err instanceof Error ? err.message : String(err)}. Run npm run db:start.`));
  }

  if (dbOk) {
    try {
      const s = await timed(migrationStatus(schemaDb), 5000);
      const bad = s.pending.length + s.changed.length + s.missing.length + s.partial.length;
      const half = s.partial.map((p) => `${p.file ?? p.version} stopped after ${p.statementsDone} of ${p.statementsTotal} statements`).join('; ');
      checks.push(
        check(
          'migrations',
          'Migrations current',
          bad === 0 ? 'pass' : 'fail',
          bad === 0
            ? `${s.applied.length} applied`
            : `${s.pending.length} pending, ${s.changed.length} changed, ${s.missing.length} missing${half ? `, half applied: ${half}` : ''}. ${
                s.changed.length || s.missing.length ? 'Put the migration files back as they were applied (never edit or delete an applied migration).' : 'Run npm run migrate.'
              }`,
        ),
      );
    } catch (err) {
      checks.push(check('migrations', 'Migrations current', 'fail', err instanceof Error ? err.message : String(err)));
    }

    // Session settings: what db/pool.ts sets on every connection, read back from one of them.
    try {
      // The isolation variable was renamed in MariaDB 11.1.
      const isolation = version && (version[0] > 11 || (version[0] === 11 && version[1] >= 1)) ? sql.raw('@@session.transaction_isolation') : sql.raw('@@session.tx_isolation');
      const r = await timed(
        sql<{ tz: string; iso: string; mode: string; lock_wait: number; coll: string; idle: number; json: unknown }>`
          select @@session.time_zone as tz, ${isolation} as iso, @@session.sql_mode as mode,
                 @@session.innodb_lock_wait_timeout as lock_wait, @@collation_connection as coll, @@session.wait_timeout as idle,
                 json_object('probe', 1) as json`.execute(deps.db),
        5000,
      );
      const row = r.rows[0];
      const problems: string[] = [];
      if (!row) problems.push('the server returned no settings');
      else {
        if (row.tz !== '+00:00') problems.push(`time zone is ${row.tz}, expected +00:00`);
        if (row.iso !== 'READ-COMMITTED') problems.push(`isolation is ${row.iso}, expected READ-COMMITTED`);
        const modes = new Set(String(row.mode).split(','));
        const missingModes = SESSION_SQL_MODE.split(',').filter((m) => !modes.has(m));
        if (missingModes.length) problems.push(`sql_mode lacks ${missingModes.join(', ')}`);
        if (Number(row.lock_wait) !== SESSION_LOCK_WAIT_SECONDS) problems.push(`lock wait is ${row.lock_wait} s, expected ${SESSION_LOCK_WAIT_SECONDS} s`);
        if (row.coll !== 'utf8mb4_bin') problems.push(`connection collation is ${row.coll}, expected utf8mb4_bin`);
        // The driver parses JSON only when the server marks the value as JSON (MariaDB's extended
        // column metadata). Without that every JSON column would arrive as text.
        if (typeof row.json !== 'object' || row.json === null) problems.push('JSON values arrive as text, not parsed (the server does not send JSON column metadata)');
        // The pool keeps a free connection for 8 s; the server must not close it sooner.
        if (Number(row.idle) < 10) problems.push(`the server closes idle connections after ${row.idle} s, sooner than the pool expects (10 s or more)`);
      }
      checks.push(
        check(
          'db_session',
          'Database session settings',
          problems.length ? 'fail' : 'pass',
          problems.length ? problems.join('; ') : `UTC, READ COMMITTED, strict sql_mode, ${SESSION_LOCK_WAIT_SECONDS} s lock wait; the server closes idle connections after ${row?.idle ?? '?'} s`,
        ),
      );
    } catch (err) {
      checks.push(check('db_session', 'Database session settings', 'fail', err instanceof Error ? err.message : String(err)));
    }

    // Guard triggers: present, where they belong, and with the body the migrations define.
    try {
      const r = await timed(
        sql<{ name: string; tbl: string; timing: string; event: string; body: string }>`
          select trigger_name as name, event_object_table as tbl, action_timing as timing, event_manipulation as event, action_statement as body
          from information_schema.triggers where trigger_schema = database()`.execute(schemaDb),
        5000,
      );
      const present = new Map(r.rows.map((x) => [x.name, x]));
      const missing: string[] = [];
      const wrong: string[] = [];
      for (const t of GUARD_TRIGGERS) {
        const found = present.get(t.name);
        if (!found) missing.push(t.name);
        else if (found.tbl !== t.table || found.timing !== t.timing || found.event !== t.event) {
          wrong.push(`${t.name} is ${found.timing} ${found.event} on ${found.tbl}, expected ${t.timing} ${t.event} on ${t.table}`);
        } else if (triggerBodyHash(String(found.body)) !== t.body) wrong.push(`${t.name} does not do what the migrations define (its body was changed)`);
      }
      const problems: string[] = [];
      if (missing.length) problems.push(`missing: ${missing.join(', ')}`);
      if (wrong.length) problems.push(`changed: ${wrong.join('; ')}`);
      checks.push(
        check(
          'db_guards',
          'Ledger and sign-up triggers',
          problems.length ? 'fail' : 'pass',
          problems.length ? `${problems.join('. ')}. Run npm run migrate; if they were dropped or changed by hand, restore the database from a backup.` : `${GUARD_TRIGGERS.length} triggers present and unchanged`,
        ),
      );
    } catch (err) {
      checks.push(check('db_guards', 'Ledger and sign-up triggers', 'fail', err instanceof Error ? err.message : String(err)));
    }

    // Tenancy keys: there is no row-level security on MariaDB. What keeps a row from pointing into
    // another workspace is a composite foreign key onto the parent's unique (workspace_id, id) key.
    // Both are checked by name: every foreign key of the schema and each table's workspace key.
    try {
      const withColumn = await timed(
        sql<{ name: string }>`select table_name as name from information_schema.columns where table_schema = database() and column_name = 'workspace_id'`.execute(schemaDb),
        5000,
      );
      const unique = await timed(
        sql<{ tbl: string; name: string; columns: string }>`
          select table_name as tbl, index_name as name, group_concat(column_name order by seq_in_index) as columns
          from information_schema.statistics
          where table_schema = database() and non_unique = 0
          group by table_name, index_name`.execute(schemaDb),
        5000,
      );
      const foreign = await timed(
        sql<{ name: string; tbl: string; parent: string; columns: string; parent_columns: string; on_delete: string }>`
          select k.constraint_name as name, k.table_name as tbl, k.referenced_table_name as parent,
                 group_concat(k.column_name order by k.ordinal_position) as columns,
                 group_concat(k.referenced_column_name order by k.ordinal_position) as parent_columns,
                 max(r.delete_rule) as on_delete
          from information_schema.key_column_usage k
          join information_schema.referential_constraints r
            on r.constraint_schema = k.constraint_schema and r.constraint_name = k.constraint_name and r.table_name = k.table_name
          where k.table_schema = database() and r.constraint_schema = database() and k.referenced_table_name is not null
          group by k.constraint_name, k.table_name, k.referenced_table_name`.execute(schemaDb),
        5000,
      );
      const format = await timed(
        sql<{ name: string; engine: string | null; coll: string | null }>`
          select table_name as name, engine as engine, table_collation as coll from information_schema.tables
          where table_schema = database() and table_type = 'BASE TABLE'`.execute(schemaDb),
        5000,
      );
      const hasColumn = new Set(withColumn.rows.map((x) => x.name));
      const problems: string[] = [];
      const absent = TENANT_TABLES.filter((t) => !hasColumn.has(t));
      if (absent.length) problems.push(`no workspace_id column on: ${absent.join(', ')}`);

      // The key the composite foreign keys point at: exactly this one, not any key that starts with workspace_id.
      const uniqueKeys = new Set(unique.rows.map((u) => `${u.tbl}:${u.columns}`));
      const tenant = new Set<string>(TENANT_TABLES);
      const unkeyed = [...hasColumn]
        .filter((t) => {
          const key = tenant.has(t) ? TENANT_WORKSPACE_KEYS[t as keyof typeof TENANT_WORKSPACE_KEYS] : undefined;
          return !uniqueKeys.has(`${t}:${key ? key.columns : 'workspace_id,id'}`);
        })
        .sort();
      if (unkeyed.length) {
        problems.push(`no unique key on exactly (workspace_id, id) on: ${unkeyed.map((t) => (tenant.has(t) ? `${t} (${TENANT_WORKSPACE_KEYS[t as keyof typeof TENANT_WORKSPACE_KEYS].name})` : t)).join(', ')}`);
      }

      const found = new Map(foreign.rows.map((f) => [`${f.tbl}.${f.name}`, f]));
      const lost: string[] = [];
      const altered: string[] = [];
      for (const [name, tbl, columns, parent, parentColumns, onDelete] of SCHEMA_FOREIGN_KEYS) {
        const fk = found.get(`${tbl}.${name}`);
        if (!fk) lost.push(name);
        else if (fk.columns !== columns || fk.parent !== parent || fk.parent_columns !== parentColumns || fk.on_delete !== onDelete) {
          altered.push(`${name} is (${fk.columns}) -> ${fk.parent} (${fk.parent_columns}) on delete ${fk.on_delete.toLowerCase()}, expected (${columns}) -> ${parent} (${parentColumns}) on delete ${onDelete.toLowerCase()}`);
        }
      }
      if (lost.length) problems.push(`missing foreign keys: ${lost.join(', ')}`);
      if (altered.length) problems.push(`changed foreign keys: ${altered.join('; ')}`);
      // A reference between two tenant tables that does not carry the workspace, whoever added it.
      const loose = foreign.rows
        .filter((f) => tenant.has(f.tbl) && tenant.has(f.parent) && !(f.columns.startsWith('workspace_id,') && f.parent_columns.startsWith('workspace_id,')))
        .map((f) => f.name)
        .sort();
      if (loose.length) problems.push(`foreign keys between tenant tables that do not start with workspace_id on both sides: ${loose.join(', ')}`);

      const unlisted = [...hasColumn].filter((t) => !tenant.has(t)).sort();
      if (unlisted.length) problems.push(`tables with workspace_id that the app does not know: ${unlisted.join(', ')}`);
      const wrongFormat = format.rows.filter((x) => x.engine !== 'InnoDB' || x.coll !== 'utf8mb4_bin').map((x) => x.name).sort();
      if (wrongFormat.length) problems.push(`not InnoDB with utf8mb4_bin: ${wrongFormat.join(', ')}`);
      checks.push(
        check(
          'db_tenancy',
          'Workspace keys on tenant tables',
          problems.length ? 'fail' : 'pass',
          problems.length
            ? `${problems.join('; ')}. Run npm run migrate; if keys were dropped by hand, restore the database from a backup.`
            : `${TENANT_TABLES.length} tenant tables keyed by workspace, ${SCHEMA_FOREIGN_KEYS.length} foreign keys in place`,
        ),
      );
    } catch (err) {
      checks.push(check('db_tenancy', 'Workspace keys on tenant tables', 'fail', err instanceof Error ? err.message : String(err)));
    }
  }

  // KEK
  try {
    const id = keyIdFor(decodeKek(config.CLOUDCLIPP_KEK));
    checks.push(check('kek', 'Encryption key (CLOUDCLIPP_KEK)', 'warn', `present (key id ${id}). Back it up separately from database backups: losing it forces every channel to reconnect.`));
  } catch {
    checks.push(check('kek', 'Encryption key (CLOUDCLIPP_KEK)', 'fail', 'missing or invalid. Run npm run setup.'));
  }

  // ffmpeg / ffprobe: the same programs the media service runs (configured, else bundled by npm, else on PATH).
  const tools = resolveMediaToolPaths(config);
  for (const [id, label, cmd] of [
    ['ffmpeg', 'ffmpeg', tools.ffmpegPath],
    ['ffprobe', 'ffprobe', tools.ffprobePath],
  ] as const) {
    try {
      const first = await timed(runVersion(cmd), 10_000);
      checks.push(check(id, label, 'pass', first));
    } catch {
      checks.push(
        check(
          id,
          label,
          'fail',
          `not found (${cmd}). Run npm install in the repository root (it installs ${id === 'ffmpeg' ? 'ffmpeg-static' : '@ffprobe-installer/ffprobe'}), or set ${id === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH'}.`,
        ),
      );
    }
  }

  // The outbound proxy (docs/adr/0008-outbound-proxy.md): set or not, working, which country, and does cron use it too.
  checks.push(await outboundProxyCheck({ config, ...(deps.offline ? { offline: true } : {}) }));

  // The Sandbox and the guest demo (ADR 0023): does the cron publisher have the Sandbox on too?
  checks.push(await guestLoginCheck(config, deps.db));

  // Disk space in DATA_DIR
  try {
    let dir = config.dataDir;
    while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
    const s = await statfs(dir);
    const free = s.bavail * s.bsize;
    const status: DoctorStatus = free < 1 * GB ? 'fail' : free < 5 * GB ? 'warn' : 'pass';
    checks.push(check('disk', 'Disk space in DATA_DIR', status, `${(free / GB).toFixed(1)} GB free at ${dir}`));
  } catch (err) {
    checks.push(check('disk', 'Disk space in DATA_DIR', 'warn', err instanceof Error ? err.message : String(err)));
  }

  // Instagram Graph version
  checks.push(
    check(
      'instagram_version',
      'Instagram Graph API version',
      /^v\d+\.\d+$/.test(config.INSTAGRAM_GRAPH_VERSION) ? 'pass' : 'fail',
      `pinned to ${config.INSTAGRAM_GRAPH_VERSION}`,
    ),
  );

  // LinkedIn API version (a month, YYYYMM; LinkedIn retires each one about a year after release)
  checks.push(
    check(
      'linkedin_version',
      'LinkedIn API version',
      /^\d{6}$/.test(config.LINKEDIN_API_VERSION) ? 'pass' : 'fail',
      `pinned to ${config.LINKEDIN_API_VERSION}`,
    ),
  );

  // YouTube app credential
  if (dbOk) {
    try {
      // The install's platform apps (ADR 0009 §2): one table for every workspace, no workspace_id.
      const n = deps.countYoutubeApps
        ? await deps.countYoutubeApps()
        : Number((await sql<{ n: number }>`select count(*) as n from platform_app where platform = 'youtube'`.execute(deps.db)).rows[0]?.n ?? 0);
      checks.push(
        check('youtube_app', 'YouTube app credential', n > 0 ? 'pass' : 'warn', n > 0 ? 'saved' : 'not set: add your Google client in Settings → Platform apps to connect YouTube.'),
      );
    } catch (err) {
      checks.push(check('youtube_app', 'YouTube app credential', 'warn', err instanceof Error ? err.message : String(err)));
    }
  }

  if (!deps.offline) {
    // APP_URL reachable
    try {
      const res = await f(config.APP_URL, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(3000) });
      checks.push(check('app_url', 'APP_URL reachable', 'pass', `${config.APP_URL} answered ${res.status}`));
    } catch {
      checks.push(check('app_url', 'APP_URL reachable', 'warn', `${config.APP_URL} did not answer (is npm run dev / npm start running?)`));
    }

    // MEDIA_PUBLIC_URL
    if (!config.MEDIA_PUBLIC_URL) {
      checks.push(check('media_public_url', 'Public media URL (MEDIA_PUBLIC_URL)', 'warn', 'not set: Instagram needs it. See docs/guides/public-media-tunnel.md.'));
    } else {
      // Only our media listener sets the x-cloudclipp-media marker, so a tunnel's own error page
      // (502/530, another app) is not mistaken for it.
      const r = await checkMediaListenerReachable(config.MEDIA_PUBLIC_URL, { fetch: f, timeoutMs: 5000 });
      // With a relay (MEDIA_RELAY_URL), the check goes through it: a pass proves the whole path.
      const viaRelay = config.mediaOnMainAddress && config.MEDIA_RELAY_URL !== undefined;
      const hint = !r.ok && viaRelay ? ' Check the media relay on the US proxy server (docs/us-proxy-server.md).' : '';
      checks.push(
        check('media_public_url', viaRelay ? 'Public media URL (MEDIA_RELAY_URL)' : 'Public media URL (MEDIA_PUBLIC_URL)', r.ok ? 'pass' : 'fail', `${config.MEDIA_PUBLIC_URL}: ${r.detail}${hint}`),
      );
    }

    // Clock skew against googleapis.com
    try {
      const before = Date.now();
      const res = await f('https://www.googleapis.com/', { method: 'HEAD', signal: AbortSignal.timeout(5000) });
      const after = Date.now();
      const date = res.headers.get('date');
      if (!date) throw new Error('no Date header');
      const skew = Math.abs(Date.parse(date) - (before + after) / 2) / 1000;
      const status: DoctorStatus = skew <= 30 ? 'pass' : skew <= 120 ? 'warn' : 'fail';
      checks.push(check('clock', 'Clock skew', status, `${skew.toFixed(1)} s against googleapis.com`));
    } catch {
      checks.push(check('clock', 'Clock skew', 'warn', 'could not reach googleapis.com to compare clocks'));
    }
  }

  return {
    checks,
    summary: {
      pass: checks.filter((c) => c.status === 'pass').length,
      warn: checks.filter((c) => c.status === 'warn').length,
      fail: checks.filter((c) => c.status === 'fail').length,
    },
  };
}

async function main(): Promise<void> {
  const config = loadConfigOrExit();
  // The login the running app would use; with a second login the doctor opens DATABASE_URL
  // itself for the schema checks.
  const dbs = createDatabases(config.runtimeDatabaseUrl, { max: 2 });
  try {
    const res = await runDoctor({ config, db: dbs.app });
    const icon = { pass: 'PASS', warn: 'WARN', fail: 'FAIL' } as const;
    for (const c of res.checks) console.log(`${icon[c.status]}  ${c.label}: ${c.detail}`);
    console.log(`\n${res.summary.pass} pass, ${res.summary.warn} warn, ${res.summary.fail} fail`);
    if (res.summary.fail > 0) process.exitCode = 1;
  } finally {
    await dbs.destroy();
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
