/**
 * MariaDB / MySQL access for the test app. The driver is loaded on demand so the app still
 * starts when node_modules is missing; the caller then reports the load error as a finding.
 * Credentials come only from environment variables and are never logged or returned.
 */
import type { Connection } from 'mysql2/promise';
import { errorMessage } from './data';

export type { Connection };
export type Row = Record<string, unknown>;

export interface DbConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
}

export function dbConfigFromEnv(): DbConfig | { missing: string[] } {
  const env = process.env;
  const missing = ['DB_NAME', 'DB_USER', 'DB_PASSWORD'].filter((name) => !env[name]);
  if (missing.length > 0) return { missing };
  return {
    // 127.0.0.1, not localhost: on Hostinger localhost can resolve to ::1, which the user may not be granted.
    host: env.DB_HOST?.trim() || '127.0.0.1',
    port: Number(env.DB_PORT) || 3306,
    database: env.DB_NAME ?? '',
    user: env.DB_USER ?? '',
    password: env.DB_PASSWORD ?? '',
  };
}

type MysqlApi = Pick<typeof import('mysql2/promise'), 'createConnection'>;

export async function loadMysql(): Promise<MysqlApi | { loadError: string }> {
  try {
    const mod = (await import('mysql2/promise')) as MysqlApi & { default?: MysqlApi };
    const api = typeof mod.createConnection === 'function' ? mod : mod.default;
    if (!api) return { loadError: 'mysql2 loaded but exposes no createConnection' };
    return api;
  } catch (err) {
    return { loadError: errorMessage(err).split('\n')[0] ?? 'unknown error' };
  }
}

export function openConnection(mysql: MysqlApi, cfg: DbConfig): Promise<Connection> {
  return mysql.createConnection({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    connectTimeout: 10_000,
    // Dates come back as plain strings, so the checks compare exactly what the database stored.
    dateStrings: true,
    timezone: 'Z',
    charset: 'utf8mb4',
  });
}

export async function closeConnection(conn: Connection | null): Promise<void> {
  if (!conn) return;
  try {
    await conn.end();
  } catch {
    conn.destroy();
  }
}

/** Runs a statement that returns rows. */
export async function query(conn: Connection, sql: string, params: unknown[] = []): Promise<Row[]> {
  const [result] = await conn.query(sql, params);
  return Array.isArray(result) ? (result as Row[]) : [];
}

/** Runs a statement that changes rows. */
export async function execute(conn: Connection, sql: string, params: unknown[] = []): Promise<{ affectedRows: number; insertId: number }> {
  const [result] = await conn.query(sql, params);
  const header = result as { affectedRows?: number; insertId?: number };
  return { affectedRows: header.affectedRows ?? 0, insertId: header.insertId ?? 0 };
}

export interface DbError {
  message: string;
  code?: string;
  errno?: number;
}

export function dbError(err: unknown): DbError {
  const e = err as { message?: unknown; code?: unknown; errno?: unknown };
  return {
    message: typeof e.message === 'string' ? e.message : String(err),
    ...(typeof e.code === 'string' ? { code: e.code } : {}),
    ...(typeof e.errno === 'number' ? { errno: e.errno } : {}),
  };
}

/** One row per cron run, so the report can show that cron reaches the database. */
export async function ensureRunTable(conn: Connection): Promise<void> {
  await conn.query(
    `CREATE TABLE IF NOT EXISTS spike_run (
       id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
       kind VARCHAR(16) NOT NULL,
       pid INT NOT NULL,
       started_at DATETIME(3) NOT NULL,
       ended_at DATETIME(3) NULL,
       note VARCHAR(255) NULL,
       KEY ix_spike_run_kind_started (kind, started_at)
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  );
}
