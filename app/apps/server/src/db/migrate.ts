/**
 * SQL migration runner (first-run.md §5).
 *
 * - Files: `db/migrations/NNNN_name.sql`, applied in version order, each inside its own transaction.
 * - Recorded in `schema_migrations (version, name, checksum, applied_at)`.
 * - Serialised with `pg_advisory_lock`, so two `npm run migrate` runs never interleave.
 * - Never runs at boot: `assertMigrationsCurrent()` refuses to start when anything is pending.
 * - Applied files must not change: a checksum mismatch is reported as an error.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { MIGRATIONS_DIR } from '../config/paths';

/** Arbitrary constant key for pg_advisory_lock (ASCII "ccmigrat"). */
export const MIGRATION_LOCK_KEY = 0x63636d6967726174n;

export interface MigrationFile {
  version: string;
  name: string;
  file: string;
  sql: string;
  checksum: string;
}

export interface MigrationStatus {
  applied: { version: string; name: string; checksum: string }[];
  pending: MigrationFile[];
  /** Applied migrations whose file content changed since. */
  changed: MigrationFile[];
  /** Applied versions with no file. */
  missing: string[];
}

const FILE_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;

export function listMigrationFiles(dir = MIGRATIONS_DIR): MigrationFile[] {
  const files = readdirSync(dir)
    .filter((f) => FILE_RE.test(f))
    .sort();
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

const LEDGER_DDL = `create table if not exists schema_migrations (
  version text primary key,
  name text not null,
  checksum text not null,
  applied_at timestamptz not null default now()
)`;

async function readApplied(client: pg.ClientBase): Promise<MigrationStatus['applied'] | null> {
  const exists = await client.query<{ ok: boolean }>(`select to_regclass('public.schema_migrations') is not null as ok`);
  if (!exists.rows[0]?.ok) return null;
  const res = await client.query<{ version: string; name: string; checksum: string }>(
    'select version, name, checksum from schema_migrations order by version',
  );
  return res.rows;
}

function computeStatus(applied: MigrationStatus['applied'], files: MigrationFile[]): MigrationStatus {
  const byVersion = new Map(applied.map((a) => [a.version, a]));
  const fileVersions = new Set(files.map((f) => f.version));
  return {
    applied,
    pending: files.filter((f) => !byVersion.has(f.version)),
    changed: files.filter((f) => {
      const a = byVersion.get(f.version);
      return a !== undefined && a.checksum !== f.checksum;
    }),
    missing: applied.filter((a) => !fileVersions.has(a.version)).map((a) => a.version),
  };
}

/** Reads the migration status with any role that can read schema_migrations. */
export async function migrationStatus(databaseUrl: string, dir = MIGRATIONS_DIR): Promise<MigrationStatus> {
  const client = new pg.Client({ connectionString: databaseUrl, application_name: 'cloudclipp-migrate-status' });
  await client.connect();
  try {
    return computeStatus((await readApplied(client)) ?? [], listMigrationFiles(dir));
  } finally {
    await client.end();
  }
}

export class PendingMigrationsError extends Error {
  constructor(readonly status: MigrationStatus) {
    const parts: string[] = [];
    if (status.pending.length) parts.push(`pending: ${status.pending.map((p) => p.file).join(', ')}`);
    if (status.changed.length) parts.push(`changed after being applied: ${status.changed.map((p) => p.file).join(', ')}`);
    if (status.missing.length) parts.push(`applied but missing on disk: ${status.missing.join(', ')}`);
    super(`Database schema is not current (${parts.join('; ')}). Run \`npm run migrate\` and start again.`);
    this.name = 'PendingMigrationsError';
  }
}

/** Boot check: throws PendingMigrationsError unless every migration is applied and unchanged. */
export async function assertMigrationsCurrent(databaseUrl: string, dir = MIGRATIONS_DIR): Promise<MigrationStatus> {
  const status = await migrationStatus(databaseUrl, dir);
  if (status.pending.length || status.changed.length || status.missing.length) throw new PendingMigrationsError(status);
  return status;
}

export interface MigrateResult {
  applied: string[];
  alreadyApplied: number;
}

/** Applies pending migrations as the owner role, under an advisory lock. */
export async function migrate(
  ownerUrl: string,
  opts: { dir?: string; log?: (line: string) => void } = {},
): Promise<MigrateResult> {
  const log = opts.log ?? (() => undefined);
  const files = listMigrationFiles(opts.dir);
  const client = new pg.Client({ connectionString: ownerUrl, application_name: 'cloudclipp-migrate' });
  await client.connect();
  try {
    await client.query('select pg_advisory_lock($1)', [MIGRATION_LOCK_KEY.toString()]);
    try {
      await client.query(LEDGER_DDL);
      const status = computeStatus((await readApplied(client)) ?? [], files);
      if (status.changed.length) {
        throw new Error(
          `refusing to migrate: applied migrations changed on disk (${status.changed.map((c) => c.file).join(', ')}). ` +
            'Never edit an applied migration; add a new one.',
        );
      }
      const applied: string[] = [];
      for (const m of status.pending) {
        log(`applying ${m.file}`);
        await client.query('begin');
        try {
          await client.query(m.sql);
          await client.query('insert into schema_migrations (version, name, checksum) values ($1, $2, $3)', [m.version, m.name, m.checksum]);
          await client.query('commit');
        } catch (err) {
          await client.query('rollback').catch(() => undefined);
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`migration ${m.file} failed: ${msg}`, { cause: err });
        }
        applied.push(m.file);
      }
      return { applied, alreadyApplied: status.applied.length };
    } finally {
      await client.query('select pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY.toString()]).catch(() => undefined);
    }
  } finally {
    await client.end();
  }
}
