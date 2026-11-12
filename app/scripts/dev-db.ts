/**
 * Development Postgres (first-run.md §3): `npm run db:start | db:stop | db:status`.
 *
 * Uses the Postgres binaries shipped by the `embedded-postgres` package (initdb + pg_ctl), keeps
 * data in `<DATA_DIR>/pg` (default `.data/pg`) and listens on 127.0.0.1:54329. The superuser role
 * is `cloudclipp_owner` with password auth (scram-sha-256). `start` is idempotent: if our server
 * already answers on the port it only makes sure the `cloudclipp` database exists.
 *
 * `pg_ctl start` runs detached, so the server keeps running after this script exits.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { randomBytes } from 'node:crypto';
import { connect as netConnect } from 'node:net';
import pg from 'pg';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

interface DevDbSettings {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  dataDir: string;
  logFile: string;
}

function readEnv(): Record<string, string | undefined> {
  const file = join(ROOT, '.env');
  const fromFile: Record<string, string | undefined> = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {};
  return { ...fromFile, ...process.env };
}

export function devDbSettings(): DevDbSettings {
  const env = readEnv();
  const url = new URL(env.DATABASE_URL || 'postgres://cloudclipp_owner:cloudclipp@127.0.0.1:54329/cloudclipp');
  const dataRoot = env.DATA_DIR ? (isAbsolute(env.DATA_DIR) ? env.DATA_DIR : resolve(ROOT, env.DATA_DIR)) : join(ROOT, '.data');
  return {
    host: url.hostname || '127.0.0.1',
    port: Number(url.port || 54329),
    user: decodeURIComponent(url.username || 'cloudclipp_owner'),
    password: decodeURIComponent(url.password || 'cloudclipp'),
    database: decodeURIComponent(url.pathname.replace(/^\//, '') || 'cloudclipp'),
    dataDir: join(dataRoot, 'pg'),
    logFile: join(dataRoot, 'pg.log'),
  };
}

interface Binaries {
  initdb: string;
  pg_ctl: string;
  postgres: string;
}

async function binaries(): Promise<Binaries> {
  const platform = process.platform;
  const arch = process.arch;
  const key =
    platform === 'win32' ? `windows-${arch}` : platform === 'darwin' ? `darwin-${arch}` : platform === 'linux' ? `linux-${arch}` : null;
  if (!key) throw new Error(`Unsupported platform ${platform}/${arch} for the embedded dev Postgres.`);
  const mod = (await import(`@embedded-postgres/${key}`)) as Partial<Binaries>;
  if (!mod.initdb || !mod.pg_ctl || !mod.postgres) {
    throw new Error(`@embedded-postgres/${key} does not expose initdb/pg_ctl/postgres. Run npm install.`);
  }
  return { initdb: mod.initdb, pg_ctl: mod.pg_ctl, postgres: mod.postgres };
}

function run(cmd: string, args: string[], opts: { detached?: boolean; quiet?: boolean } = {}): Promise<{ code: number; output: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, {
      cwd: ROOT,
      windowsHide: true,
      detached: opts.detached ?? false,
      // Detached pg_ctl must not hold our stdio, or Node would wait for the server's handles.
      stdio: opts.detached ? 'ignore' : ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout?.on('data', (d: Buffer) => (output += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (output += d.toString()));
    child.on('error', reject);
    child.on('exit', (code) => resolvePromise({ code: code ?? 1, output }));

  });
}

type Probe = 'ours' | 'foreign' | 'down';

async function portOpen(host: string, port: number): Promise<boolean> {
  return new Promise((res) => {
    const socket = netConnect({ host, port });
    const done = (open: boolean) => {
      socket.destroy();
      res(open);
    };
    socket.setTimeout(1500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function probe(s: DevDbSettings): Promise<Probe> {
  if (!(await portOpen(s.host, s.port))) return 'down';
  const client = new pg.Client({
    host: s.host,
    port: s.port,
    user: s.user,
    password: s.password,
    database: 'postgres',
    connectionTimeoutMillis: 3000,
  });
  try {
    await client.connect();
    await client.query('select 1');
    return 'ours';
  } catch {
    return 'foreign';
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function ensureDatabase(s: DevDbSettings): Promise<boolean> {
  const client = new pg.Client({ host: s.host, port: s.port, user: s.user, password: s.password, database: 'postgres' });
  await client.connect();
  try {
    const found = await client.query('select 1 from pg_database where datname = $1', [s.database]);
    if (found.rowCount && found.rowCount > 0) return false;
    await client.query(`create database ${pg.escapeIdentifier(s.database)} encoding 'UTF8' template template0`);
    return true;
  } finally {
    await client.end();
  }
}

async function initCluster(s: DevDbSettings, bin: Binaries): Promise<void> {
  mkdirSync(dirname(s.dataDir), { recursive: true });
  const pwfile = join(tmpdir(), `cloudclipp-pw-${randomBytes(6).toString('hex')}`);
  writeFileSync(pwfile, s.password + '\n', { mode: 0o600 });
  try {
    const res = await run(bin.initdb, [
      '-D', s.dataDir,
      '-U', s.user,
      `--pwfile=${pwfile}`,
      '--auth=scram-sha-256',
      '--encoding=UTF8',
      '--no-locale',
    ]);
    if (res.code !== 0) throw new Error(`initdb failed (exit ${res.code}):\n${res.output}`);
  } finally {
    rmSync(pwfile, { force: true });
  }
  appendFileSync(
    join(s.dataDir, 'postgresql.conf'),
    [
      '',
      '# --- CloudClipp dev settings (scripts/dev-db.ts) ---',
      `port = ${s.port}`,
      `listen_addresses = '${s.host}'`,
      'max_connections = 300',
      "unix_socket_directories = ''",
      "timezone = 'UTC'",
      "log_timezone = 'UTC'",
      '',
    ].join('\n'),
  );
}

async function start(): Promise<void> {
  const s = devDbSettings();
  const state = await probe(s);
  if (state === 'foreign') {
    throw new Error(
      `Something else is listening on ${s.host}:${s.port} and does not accept the ${s.user} credentials. Stop it or change DATABASE_URL.`,
    );
  }
  if (state === 'ours') {
    const created = await ensureDatabase(s);
    console.log(`dev Postgres already running on ${s.host}:${s.port}${created ? ` (created database ${s.database})` : ''}`);
    return;
  }
  const bin = await binaries();
  if (!existsSync(join(s.dataDir, 'PG_VERSION'))) {
    console.log(`initialising a new cluster in ${s.dataDir}`);
    await initCluster(s, bin);
  }
  mkdirSync(dirname(s.logFile), { recursive: true });
  const res = await run(bin.pg_ctl, ['start', '-D', s.dataDir, '-l', s.logFile, '-w', '-t', '60', '-o', `-p ${s.port}`], {
    detached: true,
  });
  if (res.code !== 0) {
    throw new Error(`pg_ctl start failed (exit ${res.code}). See ${s.logFile}.`);
  }
  for (let i = 0; i < 40; i++) {
    if ((await probe(s)) === 'ours') break;
    await new Promise((r) => setTimeout(r, 250));
  }
  if ((await probe(s)) !== 'ours') throw new Error(`Postgres did not come up on ${s.host}:${s.port}. See ${s.logFile}.`);
  const created = await ensureDatabase(s);
  console.log(`dev Postgres started on ${s.host}:${s.port} (data ${s.dataDir})${created ? `, created database ${s.database}` : ''}`);
}

async function stop(): Promise<void> {
  const s = devDbSettings();
  if (!existsSync(join(s.dataDir, 'PG_VERSION'))) {
    console.log('no dev cluster to stop');
    return;
  }
  const bin = await binaries();
  const res = await run(bin.pg_ctl, ['stop', '-D', s.dataDir, '-m', 'fast', '-w', '-t', '60']);
  if (res.code === 0) console.log('dev Postgres stopped');
  else console.log(res.output.trim() || `pg_ctl stop exited ${res.code}`);
}

async function status(): Promise<number> {
  const s = devDbSettings();
  const state = await probe(s);
  const initialised = existsSync(join(s.dataDir, 'PG_VERSION'));
  if (state === 'ours') {
    console.log(`running: ${s.host}:${s.port} (data ${s.dataDir})`);
    return 0;
  }
  if (state === 'foreign') {
    console.log(`port ${s.port} is used by another server (wrong credentials for ${s.user})`);
    return 2;
  }
  console.log(`stopped${initialised ? ` (cluster at ${s.dataDir})` : ' (no cluster yet; run npm run db:start)'}`);
  return 3;
}

const command = process.argv[2];
try {
  if (command === 'start') await start();
  else if (command === 'stop') await stop();
  else if (command === 'status') process.exitCode = await status();
  else {
    console.error('usage: tsx scripts/dev-db.ts start|stop|status');
    process.exitCode = 64;
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
