/**
 * Development MariaDB: `npm run db:start | db:stop | db:status` (also as `mariadb:*`).
 *
 * Cloudy runs on MariaDB on Hostinger (ADR 0003). This starts the same version on this PC, set up
 * the way the hosting test measured the real server (docs/hosting-facts.md): idle connections are
 * closed after 20 s, statements are limited to 120 s, UTC, READ COMMITTED, utf8mb4.
 *
 * The server program is not an npm package. It is the official MariaDB package, unpacked into
 * `<repository>/.tools/` (ignored by Git). Set MARIADB_HOME to use a copy somewhere else.
 *
 * Data lives in `<DATA_DIR>/mariadb` (default `.data/mariadb`). The server listens on 127.0.0.1
 * only. The root password is a development default and is passed to the tools through the
 * environment, never on a command line.
 *
 * Port, root password and database name come from the same DATABASE_URL the app reads (default
 * mysql://root:cloudy-dev-only@127.0.0.1:33306/cloudy), so there is one place to change them.
 * MARIADB_DEV_PORT, MARIADB_DEV_ROOT_PASSWORD and MARIADB_DEV_DATABASE override it, for a
 * DATABASE_URL that signs in as another user than root.
 *
 * The server's own sql_mode is left non-strict on purpose: the app sets its strict mode on every
 * connection itself (apps/server/src/db/pool.ts), and must not depend on the server's default.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPOSITORY = resolve(ROOT, '..');
const EXE = process.platform === 'win32' ? '.exe' : '';

export interface DevMariaDbSettings {
  host: string;
  port: number;
  rootPassword: string;
  database: string;
  dataDir: string;
  logFile: string;
}

function readEnv(): Record<string, string | undefined> {
  const file = join(ROOT, '.env');
  const fromFile: Record<string, string | undefined> = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {};
  return { ...fromFile, ...process.env };
}

const DEFAULT_URL = 'mysql://root:cloudy-dev-only@127.0.0.1:33306/cloudy';

/** The parts of DATABASE_URL this script can use: only a mysql:// URL that points at this PC. */
function fromDatabaseUrl(value: string | undefined): { port?: number; rootPassword?: string; database?: string } {
  const text = value && URL.canParse(value) ? value : DEFAULT_URL;
  const url = new URL(text);
  if (url.protocol !== 'mysql:' && url.protocol !== 'mariadb:') return {};
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') return {};
  try {
    return {
      ...(url.port ? { port: Number(url.port) } : {}),
      // Only root's password is of use here: the script creates the database.
      ...(decodeURIComponent(url.username) === 'root' && url.password ? { rootPassword: decodeURIComponent(url.password) } : {}),
      ...(url.pathname.length > 1 ? { database: decodeURIComponent(url.pathname.slice(1)) } : {}),
    };
  } catch {
    return {};
  }
}

export function devMariaDbSettings(): DevMariaDbSettings {
  const env = readEnv();
  const dataRoot = env.DATA_DIR ? (isAbsolute(env.DATA_DIR) ? env.DATA_DIR : resolve(ROOT, env.DATA_DIR)) : join(ROOT, '.data');
  const url = fromDatabaseUrl(env.DATABASE_URL);
  return {
    host: '127.0.0.1',
    port: Number(env.MARIADB_DEV_PORT || url.port || 33306),
    rootPassword: env.MARIADB_DEV_ROOT_PASSWORD || url.rootPassword || 'cloudy-dev-only',
    database: env.MARIADB_DEV_DATABASE || url.database || 'cloudy',
    dataDir: join(dataRoot, 'mariadb'),
    logFile: join(dataRoot, 'mariadb.log'),
  };
}

/** The folder holding mariadbd and its tools. */
function binDir(): string {
  const home = readEnv().MARIADB_HOME;
  if (home) return join(home, 'bin');
  const tools = join(REPOSITORY, '.tools');
  const found = existsSync(tools) ? readdirSync(tools).filter((name) => /^mariadb-\d/.test(name)).sort() : [];
  const latest = found[found.length - 1];
  if (!latest) {
    throw new Error(`MariaDB is not unpacked under ${tools}. Download the official package for this system from archive.mariadb.org, unpack it there, or set MARIADB_HOME.`);
  }
  return join(tools, latest, 'bin');
}

function tool(name: string): string {
  const file = join(binDir(), name + EXE);
  if (!existsSync(file)) throw new Error(`${file} is missing.`);
  return file;
}

function run(cmd: string, args: string[], opts: { detached?: boolean; password?: string } = {}): Promise<{ code: number; output: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, {
      cwd: ROOT,
      windowsHide: true,
      detached: opts.detached ?? false,
      // A detached server must not hold our stdio, or Node would wait for its handles.
      stdio: opts.detached ? 'ignore' : ['ignore', 'pipe', 'pipe'],
      // The client tools read the password from MYSQL_PWD: it never appears in a process list.
      env: { ...process.env, ...(opts.password !== undefined ? { MYSQL_PWD: opts.password } : {}) },
    });
    if (opts.detached) {
      child.unref();
      child.on('error', reject);
      resolvePromise({ code: 0, output: '' });
      return;
    }
    let output = '';
    child.stdout?.on('data', (d: Buffer) => (output += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (output += d.toString()));
    child.on('error', reject);
    child.on('exit', (code) => resolvePromise({ code: code ?? 1, output }));
  });
}

function portOpen(host: string, port: number): Promise<boolean> {
  return new Promise((res) => {
    const socket = netConnect({ host, port });
    const done = (open: boolean): void => {
      socket.destroy();
      res(open);
    };
    socket.setTimeout(1500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

function clientArgs(s: DevMariaDbSettings): string[] {
  return [`--host=${s.host}`, `--port=${s.port}`, '--user=root', '--protocol=tcp', '--connect-timeout=5'];
}

async function sql(s: DevMariaDbSettings, statement: string): Promise<{ code: number; output: string }> {
  return run(tool('mariadb'), [...clientArgs(s), '--batch', '--skip-column-names', '-e', statement], { password: s.rootPassword });
}

type Probe = 'ours' | 'foreign' | 'down';

async function probe(s: DevMariaDbSettings): Promise<Probe> {
  if (!(await portOpen(s.host, s.port))) return 'down';
  return (await sql(s, 'select 1')).code === 0 ? 'ours' : 'foreign';
}

/** The settings measured on Hostinger, so tests meet the same rules here as there. */
function serverArgs(s: DevMariaDbSettings): string[] {
  return [
    `--datadir=${s.dataDir}`,
    `--port=${s.port}`,
    `--bind-address=${s.host}`,
    `--log-error=${s.logFile}`,
    '--skip-name-resolve',
    '--wait-timeout=20',
    '--interactive-timeout=20',
    '--max-statement-time=120',
    '--transaction-isolation=READ-COMMITTED',
    '--default-time-zone=+00:00',
    '--character-set-server=utf8mb4',
    '--collation-server=utf8mb4_unicode_ci',
    '--sql-mode=IGNORE_SPACE,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION',
    '--max-connections=300',
    '--innodb-lock-wait-timeout=50',
  ];
}

async function ensureDatabase(s: DevMariaDbSettings): Promise<void> {
  if (!/^[a-z0-9_]{1,64}$/.test(s.database)) throw new Error('The dev database name (DATABASE_URL or MARIADB_DEV_DATABASE) may hold only lower-case letters, digits and underscores.');
  // utf8mb4_bin: text compares byte for byte, as every table of the schema declares for itself.
  const res = await sql(s, `create database if not exists \`${s.database}\` character set utf8mb4 collate utf8mb4_bin`);
  if (res.code !== 0) throw new Error(`could not create database ${s.database}:\n${res.output}`);
}

async function start(): Promise<void> {
  const s = devMariaDbSettings();
  const state = await probe(s);
  if (state === 'foreign') throw new Error(`Something else is listening on ${s.host}:${s.port} and does not accept the development root password. Stop it, or change the port in DATABASE_URL (or set MARIADB_DEV_PORT).`);
  if (state === 'ours') {
    await ensureDatabase(s);
    console.log(`dev MariaDB already running on ${s.host}:${s.port}`);
    return;
  }
  if (!existsSync(join(s.dataDir, 'mysql'))) {
    console.log(`creating a new data folder in ${s.dataDir}`);
    mkdirSync(dirname(s.dataDir), { recursive: true });
    const init = await run(tool('mariadb-install-db'), [`--datadir=${s.dataDir}`, `--password=${s.rootPassword}`]);
    if (init.code !== 0) throw new Error(`mariadb-install-db failed (exit ${init.code}):\n${init.output}`);
  }
  await run(tool('mariadbd'), serverArgs(s), { detached: true });
  for (let i = 0; i < 80; i++) {
    if ((await probe(s)) === 'ours') break;
    await new Promise((r) => setTimeout(r, 250));
  }
  if ((await probe(s)) !== 'ours') throw new Error(`MariaDB did not come up on ${s.host}:${s.port}. See ${s.logFile}.`);
  await ensureDatabase(s);
  // The last line: the client may print a notice before the answer.
  const version = (await sql(s, 'select version()')).output.trim().split(/\r?\n/).pop() ?? '';
  console.log(`dev MariaDB ${version} started on ${s.host}:${s.port} (data ${s.dataDir}), database ${s.database}`);
}

async function stop(): Promise<void> {
  const s = devMariaDbSettings();
  if ((await probe(s)) !== 'ours') {
    console.log('no dev MariaDB of ours is running');
    return;
  }
  const res = await run(tool('mariadb-admin'), [...clientArgs(s), 'shutdown'], { password: s.rootPassword });
  if (res.code !== 0) {
    console.log(res.output.trim() || `mariadb-admin shutdown exited ${res.code}`);
    return;
  }
  for (let i = 0; i < 40 && (await portOpen(s.host, s.port)); i++) await new Promise((r) => setTimeout(r, 250));
  console.log('dev MariaDB stopped');
}

async function status(): Promise<number> {
  const s = devMariaDbSettings();
  const state = await probe(s);
  if (state === 'ours') {
    console.log(`running: ${s.host}:${s.port} (data ${s.dataDir})`);
    return 0;
  }
  if (state === 'foreign') {
    console.log(`port ${s.port} is used by another server`);
    return 2;
  }
  console.log(`stopped${existsSync(join(s.dataDir, 'mysql')) ? ` (data folder at ${s.dataDir})` : ' (no data folder yet; run npm run db:start)'}`);
  return 3;
}

const command = process.argv[2];
try {
  if (command === 'start') await start();
  else if (command === 'stop') await stop();
  else if (command === 'status') process.exitCode = await status();
  else {
    console.error('usage: tsx scripts/dev-mariadb.ts start|stop|status');
    process.exitCode = 64;
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
