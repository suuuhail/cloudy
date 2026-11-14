/**
 * SQL migration runner for MariaDB (ADR 0003).
 *
 * - Files: `db/migrations-mariadb/NNNN_name.sql`, applied in version order. Statements in a file
 *   are separated by a line holding only `-- statement` (a trigger body has semicolons of its
 *   own, and the driver sends one statement at a time). Any other `.sql` file in the folder is an
 *   error, not something to skip.
 * - **DDL cannot be rolled back on MariaDB**: every CREATE or ALTER commits by itself. So the
 *   ledger `schema_migrations` records progress per statement. A file that stopped in the middle
 *   stays "half applied" (`finished_at` is NULL): the app refuses to start on it, and the next
 *   `npm run migrate` resumes at the statement that failed.
 * - **A statement is never sent twice on a guess.** Before a statement is sent the ledger notes
 *   that it is about to be (`statement_started`). If the process dies before the answer is
 *   recorded, nobody knows whether the statement took effect. The next run then:
 *     - looks in the database when the statement is one whose effect can be seen there (CREATE
 *       TABLE / TRIGGER / INDEX, ADD or DROP of a column, key or constraint, DROP TABLE, RENAME):
 *       the object's absence was checked before the statement was first sent, so finding it now
 *       proves the statement ran, and not finding it proves it did not;
 *     - sends it again when it is safe to run twice (IF [NOT] EXISTS, MODIFY, INSERT … ON
 *       DUPLICATE KEY UPDATE, or a statement carrying a `-- repeatable: <why>` comment line);
 *     - otherwise stops and asks the owner, who answers with
 *       `npm run migrate -- --resolve 0002:1=applied` (or `=not-applied`).
 *   A test (test/unit/migrations.test.ts) keeps every statement in the folder in one of the
 *   first two groups, so the question is never put for a migration of ours.
 * - Fixing a half-applied file: the statements already applied must stay exactly as they are
 *   (the ledger keeps a checksum of them); the failing statement and everything after it may be
 *   edited. A file that was applied completely must never change or disappear: add a new file.
 * - Files are applied in order only: a new file numbered below one that is already applied is
 *   refused (a fresh install would run them in the other order).
 * - Serialised with the named lock `cloudy:<database>:migrate`, so two runs never interleave.
 *   The database name is part of the lock name because named locks are global to the server.
 *   A run that loses the lock stops before its next statement and reports it.
 * - Never runs at boot: `assertMigrationsCurrent()` refuses to start when a file is pending,
 *   changed, missing or half applied.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CompiledQuery } from 'kysely';
import { MIGRATIONS_DIR } from '../config/paths';
import { dbErrno, isConnectionLost } from './errors';
import { NamedLockLostError, withNamedLock, type NamedLock, type NamedLockResult, type Queryable } from './index';
import { openDedicatedConnection } from './pool';

/** The purpose part of the migration lock's name (`cloudy:<database>:migrate`). */
export const MIGRATION_LOCK_PURPOSE = 'migrate';

export interface MigrationFile {
  version: string;
  name: string;
  file: string;
  sql: string;
  /** sha256 of the whole file with line endings normalised. */
  checksum: string;
}

export interface PartialMigration {
  version: string;
  name: string;
  /** The file on disk, or null when it is gone. */
  file: string | null;
  statementsDone: number;
  statementsTotal: number;
  /**
   * True when statement `statementsDone + 1` was sent and its answer never recorded (the process
   * died in between): it may or may not have taken effect.
   */
  outcomeUnknown: boolean;
}

export interface MigrationStatus {
  /** Migrations applied completely. */
  applied: { version: string; name: string; checksum: string }[];
  pending: MigrationFile[];
  /** Completely applied migrations whose file content changed since. */
  changed: MigrationFile[];
  /** Versions in the ledger with no file. */
  missing: string[];
  /** Migrations that stopped in the middle (DDL cannot be rolled back). */
  partial: PartialMigration[];
  /** Pending files numbered below a version that is already in the ledger. `migrate` refuses them. */
  outOfOrder: MigrationFile[];
}

const FILE_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;

/**
 * The migration files of `dir`, in version order. Throws on a `.sql` file whose name is not
 * `NNNN_lower_case_name.sql` (it would otherwise be skipped without a word) and on a version
 * used twice.
 */
export function listMigrationFiles(dir = MIGRATIONS_DIR): MigrationFile[] {
  const all = readdirSync(dir);
  const stray = all.filter((f) => /\.sql$/i.test(f) && !FILE_RE.test(f)).sort();
  if (stray.length) {
    throw new Error(`migration files must be named NNNN_lower_case_name.sql (four digits, then lower-case letters, digits and underscores): ${stray.join(', ')}`);
  }
  const files = all.filter((f) => FILE_RE.test(f)).sort();
  const seen = new Set<string>();
  return files.map((file) => {
    const m = FILE_RE.exec(file);
    if (!m || !m[1] || !m[2]) throw new Error(`bad migration file name ${file}`);
    if (seen.has(m[1])) throw new Error(`duplicate migration version ${m[1]}`);
    seen.add(m[1]);
    // Normalise line endings so a CRLF checkout has the same checksum.
    const sql = readFileSync(join(dir, file), 'utf8').replace(/\r\n/g, '\n');
    return { version: m[1], name: m[2], file, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  });
}

/**
 * A migration file's statements, in order. They are separated by a line holding only
 * `-- statement`; a part with nothing but comments is dropped.
 */
export function statementsOf(sqlText: string): string[] {
  return sqlText
    .replace(/\r\n/g, '\n')
    .split(/^-- statement[ \t]*$/m)
    .map((part) => part.trim())
    .filter((part) => part.replace(/^\s*--.*$/gm, '').trim() !== '');
}

/** Checksum of a run of statements: what the ledger keeps for the part of a file already applied. */
function statementsChecksum(statements: readonly string[]): string {
  const hash = createHash('sha256');
  for (const s of statements) hash.update(createHash('sha256').update(s).digest('hex')).update('\n');
  return hash.digest('hex');
}

// ------------------------------------------------------------------------------------------------
// What a statement is, for the question "did it run?"
// ------------------------------------------------------------------------------------------------

type Run = (sql: string, parameters?: readonly unknown[]) => Promise<Record<string, unknown>[]>;

/** How the runner finds out whether a statement took effect, by looking at the database. */
interface Probe {
  /** "create table widget", for messages. */
  readonly what: string;
  /** True when the statement's effect is in the database. */
  present(run: Run): Promise<boolean>;
}

export type MigrationStatementKind =
  /** Its effect can be seen in the database: the runner checks instead of guessing. */
  | 'checkable'
  /** Safe to send twice. */
  | 'repeatable'
  /** Neither: after an unknown outcome the owner must say what happened. */
  | 'other';

interface Classified {
  kind: MigrationStatementKind;
  probe?: Probe;
}

const ID = '`?([A-Za-z0-9_$]+)`?';
const re = (source: string): RegExp => new RegExp(source.replace(/ID/g, ID).replace(/ /g, '\\s+'), 'i');

const NOT_A_COLUMN = new Set(['constraint', 'unique', 'key', 'index', 'primary', 'foreign', 'fulltext', 'spatial', 'check', 'period', 'partition', 'system', 'column', 'if']);

async function exists(run: Run, text: string, parameters: readonly unknown[]): Promise<boolean> {
  return (await run(text, parameters)).length > 0;
}

const tableThere = (run: Run, table: string): Promise<boolean> =>
  exists(run, 'SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ? LIMIT 1', [table]);
const triggerThere = (run: Run, name: string): Promise<boolean> =>
  exists(run, 'SELECT 1 AS ok FROM information_schema.triggers WHERE trigger_schema = DATABASE() AND trigger_name = ? LIMIT 1', [name]);
const indexThere = (run: Run, table: string, name: string): Promise<boolean> =>
  exists(run, 'SELECT 1 AS ok FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ? LIMIT 1', [table, name]);
const columnThere = (run: Run, table: string, name: string): Promise<boolean> =>
  exists(run, 'SELECT 1 AS ok FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ? LIMIT 1', [table, name]);
const constraintThere = (run: Run, table: string, name: string): Promise<boolean> =>
  exists(run, 'SELECT 1 AS ok FROM information_schema.table_constraints WHERE constraint_schema = DATABASE() AND table_name = ? AND constraint_name = ? LIMIT 1', [table, name]);

const made = (what: string, there: (run: Run) => Promise<boolean>): Classified => ({ kind: 'checkable', probe: { what, present: there } });
const removed = (what: string, there: (run: Run) => Promise<boolean>): Classified => ({ kind: 'checkable', probe: { what, present: async (run) => !(await there(run)) } });
const REPEATABLE: Classified = { kind: 'repeatable' };
const OTHER: Classified = { kind: 'other' };

/** True when `text` has a comma outside parentheses and quotes (an ALTER TABLE with several actions). */
function hasTopLevelComma(text: string): boolean {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ',' && depth === 0) return true;
  }
  return false;
}

function classify(statement: string): Classified {
  // The author's word that a data statement is safe to run twice.
  if (/^[ \t]*--[ \t]*repeatable:[ \t]*\S.{9,}$/im.test(statement)) return REPEATABLE;
  const text = statement
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*--.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/;$/, '')
    .trim();
  let m: RegExpExecArray | null;

  if (/^create (or replace )?(temporary )?table\b/i.test(text)) {
    if (/^create or replace\b/i.test(text) || /^create (temporary )?table if not exists\b/i.test(text)) return REPEATABLE;
    m = re('^create table ID\\b').exec(text);
    if (m?.[1]) {
      const table = m[1];
      return made(`create table ${table}`, (run) => tableThere(run, table));
    }
    return OTHER;
  }
  if (/^create (or replace )?trigger\b/i.test(text)) {
    if (/^create or replace\b/i.test(text) || /^create trigger if not exists\b/i.test(text)) return REPEATABLE;
    m = re('^create trigger ID\\b').exec(text);
    if (m?.[1]) {
      const name = m[1];
      return made(`create trigger ${name}`, (run) => triggerThere(run, name));
    }
    return OTHER;
  }
  if (/^create (or replace )?(unique |fulltext |spatial )?index\b/i.test(text)) {
    if (/^create or replace\b/i.test(text) || /\bindex if not exists\b/i.test(text)) return REPEATABLE;
    m = re('^create (?:unique |fulltext |spatial )?index ID on ID\\b').exec(text);
    if (m?.[1] && m[2]) {
      const [name, table] = [m[1], m[2]];
      return made(`create index ${name} on ${table}`, (run) => indexThere(run, table, name));
    }
    return OTHER;
  }
  if ((m = re('^drop table (if exists )?ID$').exec(text))) {
    if (m[1]) return REPEATABLE;
    const table = m[2] as string;
    return removed(`drop table ${table}`, (run) => tableThere(run, table));
  }
  if ((m = re('^drop trigger (if exists )?ID$').exec(text))) {
    if (m[1]) return REPEATABLE;
    const name = m[2] as string;
    return removed(`drop trigger ${name}`, (run) => triggerThere(run, name));
  }
  if ((m = re('^drop index (if exists )?ID on ID$').exec(text))) {
    if (m[1]) return REPEATABLE;
    const [name, table] = [m[2] as string, m[3] as string];
    return removed(`drop index ${name} on ${table}`, (run) => indexThere(run, table, name));
  }
  if ((m = re('^rename table ID to ID$').exec(text))) {
    const [from, to] = [m[1] as string, m[2] as string];
    return made(`rename table ${from} to ${to}`, async (run) => (await tableThere(run, to)) && !(await tableThere(run, from)));
  }
  if ((m = re('^alter table ID (.+)$').exec(text))) {
    const table = m[1] as string;
    const action = (m[2] as string).trim();
    // One action only: with several, some may have happened and some not.
    if (hasTopLevelComma(action)) return OTHER;
    if (/\bif (not )?exists\b/i.test(action) || /^modify\b/i.test(action)) return REPEATABLE;
    let a: RegExpExecArray | null;
    if ((a = re('^add (?:unique )?(?:key|index) ID\\s*\\(').exec(action))) {
      const name = a[1] as string;
      return made(`add key ${name} to ${table}`, (run) => indexThere(run, table, name));
    }
    if ((a = re('^add constraint ID (?:foreign key|check|unique|primary key)\\b').exec(action))) {
      const name = a[1] as string;
      return made(`add constraint ${name} to ${table}`, (run) => constraintThere(run, table, name));
    }
    if ((a = re('^add (?:column )?ID ').exec(action)) && a[1] && !NOT_A_COLUMN.has(a[1].toLowerCase())) {
      const name = a[1];
      return made(`add column ${name} to ${table}`, (run) => columnThere(run, table, name));
    }
    if ((a = re('^drop foreign key ID$').exec(action)) || (a = re('^drop constraint ID$').exec(action))) {
      const name = a[1] as string;
      return removed(`drop constraint ${name} of ${table}`, (run) => constraintThere(run, table, name));
    }
    if ((a = re('^drop (?:key|index) ID$').exec(action))) {
      const name = a[1] as string;
      return removed(`drop key ${name} of ${table}`, (run) => indexThere(run, table, name));
    }
    if ((a = re('^drop (?:column )?ID$').exec(action)) && a[1] && !NOT_A_COLUMN.has(a[1].toLowerCase())) {
      const name = a[1];
      return removed(`drop column ${name} of ${table}`, (run) => columnThere(run, table, name));
    }
    if ((a = re('^rename column ID to ID$').exec(action))) {
      const [from, to] = [a[1] as string, a[2] as string];
      return made(`rename column ${from} of ${table} to ${to}`, async (run) => (await columnThere(run, table, to)) && !(await columnThere(run, table, from)));
    }
    return OTHER;
  }
  if (/^replace\b/i.test(text) || (/^insert\b/i.test(text) && /\bon duplicate key update\b/i.test(text))) return REPEATABLE;
  return OTHER;
}

/**
 * How the runner treats a statement after a crash left its outcome unknown: 'checkable' (it
 * looks in the database), 'repeatable' (it sends it again) or 'other' (it stops and asks).
 * A test keeps every statement of our own migrations out of 'other'.
 */
export function migrationStatementKind(statement: string): MigrationStatementKind {
  return classify(statement).kind;
}

// ------------------------------------------------------------------------------------------------
// The ledger
// ------------------------------------------------------------------------------------------------

// `statement_started` is the number of the statement last sent to the server. When it is ahead
// of `statements_done`, the process died between sending a statement and recording the answer,
// and nobody knows whether that statement took effect.
const LEDGER_DDL = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version VARCHAR(4) NOT NULL,
  name VARCHAR(255) NOT NULL,
  checksum VARCHAR(64) NOT NULL,
  statements_total INT NOT NULL,
  statements_done INT NOT NULL DEFAULT 0,
  statement_started INT NOT NULL DEFAULT 0,
  done_checksum VARCHAR(64) NOT NULL,
  applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finished_at DATETIME(3) NULL,
  PRIMARY KEY (version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`;

interface LedgerRow {
  version: string;
  name: string;
  checksum: string;
  statementsTotal: number;
  statementsDone: number;
  statementStarted: number;
  doneChecksum: string;
  finished: boolean;
}

async function readLedger(run: Run): Promise<LedgerRow[]> {
  const found = await run("SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'schema_migrations'");
  if (found.length === 0) return [];
  const rows = await run(
    'SELECT version, name, checksum, statements_total, statements_done, statement_started, done_checksum, finished_at FROM schema_migrations ORDER BY version',
  );
  return rows.map((r) => ({
    version: String(r.version),
    name: String(r.name),
    checksum: String(r.checksum),
    statementsTotal: Number(r.statements_total),
    statementsDone: Number(r.statements_done),
    statementStarted: Number(r.statement_started),
    doneChecksum: String(r.done_checksum),
    finished: r.finished_at !== null && r.finished_at !== undefined,
  }));
}

function computeStatus(ledger: LedgerRow[], files: MigrationFile[]): MigrationStatus {
  const byVersion = new Map(ledger.map((row) => [row.version, row]));
  const fileByVersion = new Map(files.map((f) => [f.version, f]));
  const highest = ledger.reduce((max, row) => Math.max(max, Number(row.version)), 0);
  const pending = files.filter((f) => !byVersion.has(f.version));
  return {
    applied: ledger.filter((row) => row.finished).map((row) => ({ version: row.version, name: row.name, checksum: row.checksum })),
    pending,
    changed: files.filter((f) => {
      const row = byVersion.get(f.version);
      return row !== undefined && row.finished && row.checksum !== f.checksum;
    }),
    missing: ledger.filter((row) => !fileByVersion.has(row.version)).map((row) => row.version),
    partial: ledger
      .filter((row) => !row.finished)
      .map((row) => ({
        version: row.version,
        name: row.name,
        file: fileByVersion.get(row.version)?.file ?? null,
        statementsDone: row.statementsDone,
        statementsTotal: row.statementsTotal,
        outcomeUnknown: row.statementStarted > row.statementsDone,
      })),
    outOfOrder: pending.filter((f) => Number(f.version) < highest),
  };
}

/**
 * Reads the migration status. `source` is a connection URL (a connection is opened and closed
 * for the call) or a database handle (the read goes through its pool).
 */
export async function migrationStatus(source: string | Queryable, dir = MIGRATIONS_DIR): Promise<MigrationStatus> {
  const files = listMigrationFiles(dir);
  if (typeof source !== 'string') {
    const run: Run = async (text, parameters = []) => (await source.executeQuery<Record<string, unknown>>(CompiledQuery.raw(text, [...parameters]))).rows;
    return computeStatus(await readLedger(run), files);
  }
  const conn = await openDedicatedConnection(source, { applicationName: 'cloudy-migrate-status' });
  try {
    return computeStatus(await readLedger(async (text, parameters) => (await conn.run(text, parameters)).rows), files);
  } finally {
    await conn.close();
  }
}

/** What to do about a status that is not current, in the owner's words. */
function advice(status: MigrationStatus): string {
  if (status.changed.length || status.missing.length) {
    // `npm run migrate` cannot fix these and says so: do not send the owner in a circle.
    return 'An applied migration must never be edited or deleted: put the migration files back as they were applied (from the repository), then start again.';
  }
  if (status.outOfOrder.length) {
    return 'A new migration is numbered below one that is already applied: give it the next free number, then run `npm run migrate` and start again.';
  }
  return 'Run `npm run migrate` and start again.';
}

export class PendingMigrationsError extends Error {
  constructor(readonly status: MigrationStatus) {
    const parts: string[] = [];
    if (status.partial.length) {
      parts.push(`half applied: ${status.partial.map((p) => `${p.file ?? p.version} (${p.statementsDone} of ${p.statementsTotal} statements)`).join(', ')}`);
    }
    if (status.pending.length) parts.push(`pending: ${status.pending.map((p) => p.file).join(', ')}`);
    if (status.changed.length) parts.push(`changed after being applied: ${status.changed.map((p) => p.file).join(', ')}`);
    if (status.missing.length) parts.push(`applied but missing on disk: ${status.missing.join(', ')}`);
    super(`Database schema is not current (${parts.join('; ')}). ${advice(status)}`);
    this.name = 'PendingMigrationsError';
  }
}

/**
 * Boot check: throws PendingMigrationsError unless every migration is applied completely and
 * unchanged. A half-applied file counts as not current.
 */
export async function assertMigrationsCurrent(source: string | Queryable, dir = MIGRATIONS_DIR): Promise<MigrationStatus> {
  const status = await migrationStatus(source, dir);
  if (status.pending.length || status.changed.length || status.missing.length || status.partial.length) throw new PendingMigrationsError(status);
  return status;
}

// ------------------------------------------------------------------------------------------------
// Applying
// ------------------------------------------------------------------------------------------------

/** A statement the runner did not send again, because the database shows it had already run. */
export interface RecoveredStatement {
  file: string;
  /** 1-based. */
  statement: number;
  /** What it does and how that was seen: "create table widget: it is there". */
  what: string;
}

export interface MigrateResult {
  /** Files completed by this run, including ones it resumed. */
  applied: string[];
  /** Of those, the files that had been half applied before. */
  resumed: string[];
  /** Files that were already applied completely. */
  alreadyApplied: number;
  /**
   * Statements whose outcome was unknown after an earlier run died, and that were found in the
   * database (so not sent again), or settled by the owner with `resolve`. Worth a look.
   */
  recovered: RecoveredStatement[];
}

/** The owner's answer for a statement whose outcome is unknown. */
export interface MigrationResolution {
  /** The migration's version, `0002`. */
  version: string;
  /** The statement, 1-based: the one after the last statement recorded as done. */
  statement: number;
  /** 'applied': it took effect, go on after it. 'not-applied': it did not, send it. */
  outcome: 'applied' | 'not-applied';
}

export interface MigrateOptions {
  dir?: string;
  log?: (line: string) => void;
  /** How long to wait for another migration run to finish (default 60 s). */
  lockWaitMs?: number;
  /** Settles one statement of a half-applied file before migrating (`npm run migrate -- --resolve 0002:1=applied`). */
  resolve?: MigrationResolution;
}

/** `0002:1=applied` -> a MigrationResolution; throws with the expected form otherwise. */
export function parseMigrationResolution(text: string): MigrationResolution {
  const m = /^(\d{4})(?:_[a-z0-9_]+(?:\.sql)?)?:(\d+)=(applied|not-applied)$/.exec(text.trim());
  if (!m || !m[1] || !m[2] || Number(m[2]) < 1) throw new Error('--resolve takes VERSION:STATEMENT=applied or VERSION:STATEMENT=not-applied, for example 0002:1=applied');
  return { version: m[1], statement: Number(m[2]), outcome: m[3] as 'applied' | 'not-applied' };
}

const resolveHint = (file: MigrationFile, n: number): string =>
  `Look at the database, then run \`npm run migrate -- --resolve ${file.version}:${n}=applied\` if it took effect (it is skipped) or \`npm run migrate -- --resolve ${file.version}:${n}=not-applied\` if it did not (it is sent).`;

async function applyFile(run: Run, lock: NamedLock, file: MigrationFile, row: LedgerRow | undefined, log: (line: string) => void, recovered: RecoveredStatement[]): Promise<void> {
  const statements = statementsOf(file.sql);
  let done = 0;
  let unknownOutcome = false;
  if (!row) {
    log(`applying ${file.file} (${statements.length} statements)`);
    await run('INSERT INTO schema_migrations (version, name, checksum, statements_total, statements_done, statement_started, done_checksum) VALUES (?, ?, ?, ?, 0, 0, ?)', [
      file.version,
      file.name,
      file.checksum,
      statements.length,
      statementsChecksum([]),
    ]);
  } else {
    done = row.statementsDone;
    if (done > statements.length || statementsChecksum(statements.slice(0, done)) !== row.doneChecksum) {
      throw new Error(
        `refusing to resume ${file.file}: its first ${done} statements are already applied and were changed on disk. ` +
          'Put them back as they were; only the failing statement and the ones after it may be edited.',
      );
    }
    unknownOutcome = row.statementStarted > done;
    log(`resuming ${file.file} at statement ${done + 1} of ${statements.length}`);
    await run('UPDATE schema_migrations SET name = ?, checksum = ?, statements_total = ? WHERE version = ?', [file.name, file.checksum, statements.length, file.version]);
  }

  const recordDone = (n: number): Promise<unknown> =>
    run('UPDATE schema_migrations SET statements_done = ?, statement_started = ?, done_checksum = ? WHERE version = ?', [n, n, statementsChecksum(statements.slice(0, n)), file.version]);

  for (let i = done; i < statements.length; i++) {
    // Never send a statement without the migration lock.
    lock.throwIfLost();
    const n = i + 1;
    const statement = statements[i] as string;
    const { kind, probe } = classify(statement);
    // True while nobody knows whether an earlier run's copy of this statement took effect.
    let unknown = unknownOutcome && i === done;

    if (unknown) {
      if (probe) {
        // Its absence was checked before it was first sent (below), so what is there now is its doing.
        if (await probe.present(run)) {
          const what = `${probe.what}: found in the database, so it ran before the last run stopped`;
          log(`${file.file} statement ${n}: not sent again (${what})`);
          recovered.push({ file: file.file, statement: n, what });
          await recordDone(n);
          continue;
        }
        log(`${file.file} statement ${n}: an earlier run stopped while sending it; the database shows it did not take effect (${probe.what}), sending it`);
        unknown = false;
      } else if (kind === 'repeatable') {
        log(`${file.file} statement ${n}: an earlier run stopped while sending it; it is safe to run twice, sending it again`);
      } else {
        throw new Error(
          `migration ${file.file} cannot go on at statement ${n} of ${statements.length} by itself: an earlier run stopped between sending this statement and recording the answer, ` +
            `so it may or may not have taken effect, and it is not a statement that is safe to send twice. ${resolveHint(file, n)}`,
        );
      }
    } else {
      if (probe && (await probe.present(run))) {
        // Nothing is sent and nothing is noted: the ledger stays "statement not started".
        throw new Error(
          `migration ${file.file} stops before statement ${n} of ${statements.length}: it would ${probe.what}, but the database is already in that state, and not by this migration. ` +
            `Nothing was sent. The ${i} statements before it stay applied. Correct statement ${n} (or the database) and run \`npm run migrate\` again.`,
        );
      }
      await run('UPDATE schema_migrations SET statement_started = ? WHERE version = ?', [n, file.version]);
    }

    try {
      await run(statement);
    } catch (err) {
      // The server refused the statement: it did not take effect. A broken connection says nothing.
      const answered = dbErrno(err) !== undefined && !isConnectionLost(err);
      // Absent before the statement was sent, there now: it was made by this statement's twin (a
      // run that lost the migration lock and was still sending). Count it as done.
      if (answered && probe && (await probe.present(run).catch(() => false))) {
        const what = `${probe.what}: appeared while this run was sending it (another run completed it)`;
        log(`${file.file} statement ${n}: ${what}`);
        recovered.push({ file: file.file, statement: n, what });
        await recordDone(n);
        continue;
      }
      const message = err instanceof Error ? err.message : String(err);
      const before = `The ${i} statements before it stay applied (MariaDB cannot roll back DDL).`;
      if (!answered) {
        throw new Error(
          `migration ${file.file} lost its connection at statement ${n} of ${statements.length}: ${message}. Nobody knows yet whether the statement took effect. ${before} ` +
            'Run `npm run migrate` again: it checks before it sends anything.',
          { cause: err },
        );
      }
      if (unknown) {
        // The earlier copy's outcome is still unknown: keep the mark, do not claim "it did not run".
        throw new Error(
          `migration ${file.file} failed at statement ${n} of ${statements.length}: ${message}. ${before} ` +
            `This statement may already have taken effect before the last run stopped. ${resolveHint(file, n)}`,
          { cause: err },
        );
      }
      await run('UPDATE schema_migrations SET statement_started = ? WHERE version = ?', [i, file.version]).catch(() => undefined);
      throw new Error(`migration ${file.file} failed at statement ${n} of ${statements.length}: ${message}. ${before} Fix statement ${n} and run \`npm run migrate\` again.`, { cause: err });
    }
    // It ran: say so, whatever happened to the lock meanwhile (the next step looks at the lock).
    await recordDone(n);
  }
  // A file is finished only by a run that held the lock to the end.
  lock.throwIfLost();
  await run('UPDATE schema_migrations SET finished_at = CURRENT_TIMESTAMP(3) WHERE version = ?', [file.version]);
}

/** Records the owner's answer for one statement of a half-applied file. */
async function applyResolution(run: Run, resolution: MigrationResolution, files: MigrationFile[], ledger: LedgerRow[], log: (line: string) => void, recovered: RecoveredStatement[]): Promise<void> {
  const row = ledger.find((r) => r.version === resolution.version);
  const file = files.find((f) => f.version === resolution.version);
  const label = `--resolve ${resolution.version}:${resolution.statement}=${resolution.outcome}`;
  if (!row || row.finished) throw new Error(`${label}: migration ${resolution.version} is not half applied; there is nothing to resolve`);
  if (!file) throw new Error(`${label}: the file of migration ${resolution.version} is missing on disk; put it back first`);
  if (resolution.statement !== row.statementsDone + 1) {
    throw new Error(`${label}: migration ${file.file} stopped at statement ${row.statementsDone + 1}; only that statement can be resolved`);
  }
  const statements = statementsOf(file.sql);
  if (resolution.statement > statements.length) throw new Error(`${label}: ${file.file} has only ${statements.length} statements`);
  if (statementsChecksum(statements.slice(0, row.statementsDone)) !== row.doneChecksum) {
    throw new Error(`${label}: the first ${row.statementsDone} statements of ${file.file} were changed on disk. Put the file back as it was first.`);
  }
  if (resolution.outcome === 'applied') {
    // Recorded from the file as it stands, unedited: the checksum stays the real file's.
    await run('UPDATE schema_migrations SET statements_done = ?, statement_started = ?, done_checksum = ? WHERE version = ?', [
      resolution.statement,
      resolution.statement,
      statementsChecksum(statements.slice(0, resolution.statement)),
      file.version,
    ]);
    row.statementsDone = resolution.statement;
    row.statementStarted = resolution.statement;
    row.doneChecksum = statementsChecksum(statements.slice(0, resolution.statement));
    const what = 'recorded as applied on the owner’s word (--resolve)';
    log(`${file.file} statement ${resolution.statement}: ${what}`);
    recovered.push({ file: file.file, statement: resolution.statement, what });
    return;
  }
  if (row.statementStarted <= row.statementsDone) throw new Error(`${label}: the ledger already says statement ${resolution.statement} of ${file.file} did not run; just run \`npm run migrate\``);
  await run('UPDATE schema_migrations SET statement_started = ? WHERE version = ?', [row.statementsDone, file.version]);
  row.statementStarted = row.statementsDone;
  log(`${file.file} statement ${resolution.statement}: recorded as not applied on the owner’s word (--resolve); it will be sent`);
}

const LOCK_LOST =
  'the migration lock was lost while migrating (its connection was closed or stopped answering), so this run stopped: another run may have worked at the same time. ' +
  'What was done is recorded. Check with `npm run migrate -- --status`, then run `npm run migrate` again.';

/**
 * Applies pending migrations and resumes a half-applied one, under the migration lock. Refuses
 * (and changes nothing) when an applied file changed or is missing on disk, or a new file is
 * numbered below an applied one. Fails if the lock is lost on the way.
 */
export async function migrate(databaseUrl: string, opts: MigrateOptions = {}): Promise<MigrateResult> {
  const log = opts.log ?? (() => undefined);
  const files = listMigrationFiles(opts.dir);
  const lockWaitMs = opts.lockWaitMs ?? 60_000;

  let held: NamedLockResult<MigrateResult>;
  try {
    held = await withNamedLock(
    databaseUrl,
    MIGRATION_LOCK_PURPOSE,
    async (lock): Promise<MigrateResult> => {
      // The work has a connection of its own: a long statement must not hold up the lock's heartbeat.
      const conn = await openDedicatedConnection(databaseUrl, { applicationName: 'cloudy-migrate' });
      const run: Run = async (text, parameters) => (await conn.run(text, parameters)).rows;
      try {
        await run(LEDGER_DDL);
        const ledger = await readLedger(run);
        const status = computeStatus(ledger, files);
        if (status.changed.length) {
          throw new Error(
            `refusing to migrate: applied migrations changed on disk (${status.changed.map((c) => c.file).join(', ')}). ` +
              'Never edit an applied migration; add a new one.',
          );
        }
        if (status.missing.length) {
          // Also the half-applied file that was deleted: "nothing to apply" would be a lie.
          throw new Error(
            `refusing to migrate: the database has migrations whose files are missing on disk (${status.missing.join(', ')}). ` +
              'Never delete an applied migration: put the files back as they were applied.',
          );
        }
        if (status.outOfOrder.length) {
          const highest = ledger.reduce((max, row) => (Number(row.version) > Number(max) ? row.version : max), '0000');
          throw new Error(
            `refusing to migrate: ${status.outOfOrder.map((f) => f.file).join(', ')} is new, but migration ${highest} is already applied. ` +
              'Migrations run in order (a fresh install would run them the other way round): give the new file the next free number.',
          );
        }
        const result: MigrateResult = { applied: [], resumed: [], alreadyApplied: status.applied.length, recovered: [] };
        if (opts.resolve) await applyResolution(run, opts.resolve, files, ledger, log, result.recovered);
        const rows = new Map(ledger.map((row) => [row.version, row]));
        for (const file of files) {
          const row = rows.get(file.version);
          if (row?.finished) continue;
          await applyFile(run, lock, file, row, log, result.recovered);
          result.applied.push(file.file);
          if (row) result.resumed.push(file.file);
        }
        return result;
      } finally {
        await conn.close();
      }
    },
    { waitMs: lockWaitMs },
    );
  } catch (err) {
    // A step found the lock gone and stopped (see applyFile).
    if (err instanceof NamedLockLostError) throw new Error(LOCK_LOST, { cause: err });
    throw err;
  }
  if (!held.acquired) throw new Error(`another migration is running on this database (could not take the migration lock within ${Math.round(lockWaitMs / 1000)} s)`);
  // Everything this run did is recorded, but at the end it was not alone any more.
  if (held.lost) throw new Error(LOCK_LOST);
  return held.value;
}
