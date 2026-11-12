/**
 * Environment checks (first-run.md §12). `npm run doctor` prints them; GET /api/doctor returns the
 * same list for the Settings page.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { sql, type Kysely } from 'kysely';
import type { DoctorCheck, DoctorResponse, DoctorStatus } from '@cloudclipp/shared';
import { loadConfigOrExit, type Config } from '../config/index';
import { createDatabases } from '../db/index';
import { migrationStatus } from '../db/migrate';
import { checkMediaListenerReachable } from '../media/reachability';
import type { DB } from '../db/types';
import { keyIdFor, decodeKek } from '../vault/index';
import { isMainModule } from './is-main';

const GB = 1024 ** 3;

/** Tables that must have row-level security enabled. */
export const RLS_TABLES = [
  'workspace',
  'member',
  'credential',
  'app_credential',
  'channel',
  'piece',
  'variant',
  'delivery',
  'delivery_state_change',
  'part',
  'attempt',
  'asset',
  'rendition',
  'piece_asset',
  'part_asset',
  'event',
  'notification',
  'engine_timer',
  'engine_job',
  'oauth_state',
] as const;

export interface DoctorDeps {
  config: Config;
  /**
   * Database for the read-only checks (version, roles, RLS flags: catalog reads any role may do).
   * The CLI passes the owner role; GET /api/doctor passes the app role (request handlers never use
   * the owner or worker roles).
   */
  db: Kysely<DB>;
  /** Runtime-role database (to prove the app role can connect). */
  appDb?: Kysely<DB>;
  /** Connection string used to read the migration ledger (default DATABASE_URL). */
  migrationsUrl?: string;
  /** How many YouTube app credentials exist (default: a count through `db`). */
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

  // Node
  const nodeV = process.versions.node;
  checks.push(check('node', 'Node.js version', nodeVersionOk(nodeV) ? 'pass' : 'fail', `v${nodeV} (needs >= 22.12)`));

  // Database
  let dbOk = false;
  try {
    const r = await timed(sql<{ v: string }>`select current_setting('server_version') as v`.execute(deps.db), 5000);
    dbOk = true;
    checks.push(check('db', 'Database reachable', 'pass', `PostgreSQL ${r.rows[0]?.v ?? '?'}`));
  } catch (err) {
    checks.push(check('db', 'Database reachable', 'fail', `${err instanceof Error ? err.message : String(err)}. Run npm run db:start.`));
  }

  if (dbOk) {
    try {
      const s = await migrationStatus(deps.migrationsUrl ?? config.DATABASE_URL);
      const bad = s.pending.length + s.changed.length + s.missing.length;
      checks.push(
        check('migrations', 'Migrations current', bad === 0 ? 'pass' : 'fail', bad === 0 ? `${s.applied.length} applied` : `${s.pending.length} pending, ${s.changed.length} changed. Run npm run migrate.`),
      );
    } catch (err) {
      checks.push(check('migrations', 'Migrations current', 'fail', err instanceof Error ? err.message : String(err)));
    }

    try {
      const roles = await sql<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>`
        select rolname, rolsuper, rolbypassrls from pg_roles where rolname in ('cloudclipp_app', 'cloudclipp_worker')`.execute(deps.db);
      const app = roles.rows.find((r) => r.rolname === 'cloudclipp_app');
      const worker = roles.rows.find((r) => r.rolname === 'cloudclipp_worker');
      const tables = await sql<{ relname: string; relrowsecurity: boolean }>`
        select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'`.execute(deps.db);
      const withoutRls = RLS_TABLES.filter((t) => !tables.rows.find((r) => r.relname === t)?.relrowsecurity);
      const problems: string[] = [];
      if (!app || app.rolsuper || app.rolbypassrls) problems.push('cloudclipp_app must exist without superuser/BYPASSRLS');
      if (!worker || worker.rolsuper || !worker.rolbypassrls) problems.push('cloudclipp_worker must exist with BYPASSRLS and without superuser');
      if (withoutRls.length) problems.push(`RLS off on: ${withoutRls.join(', ')}`);
      if (deps.appDb) {
        const who = await timed(sql<{ u: string }>`select current_user as u`.execute(deps.appDb), 5000);
        if (who.rows[0]?.u !== 'cloudclipp_app') problems.push(`APP_DATABASE_URL connects as ${who.rows[0]?.u ?? '?'}, expected cloudclipp_app`);
      }
      checks.push(check('rls', 'Roles and row-level security', problems.length ? 'fail' : 'pass', problems.length ? problems.join('; ') : `${RLS_TABLES.length} tables protected`));
    } catch (err) {
      checks.push(check('rls', 'Roles and row-level security', 'fail', err instanceof Error ? err.message : String(err)));
    }
  }

  // KEK
  try {
    const id = keyIdFor(decodeKek(config.CLOUDCLIPP_KEK));
    checks.push(check('kek', 'Encryption key (CLOUDCLIPP_KEK)', 'warn', `present (key id ${id}). Back it up separately from database backups: losing it forces every channel to reconnect.`));
  } catch {
    checks.push(check('kek', 'Encryption key (CLOUDCLIPP_KEK)', 'fail', 'missing or invalid. Run npm run setup.'));
  }

  // ffmpeg / ffprobe
  for (const [id, label, cmd] of [
    ['ffmpeg', 'ffmpeg', config.ffmpegPath],
    ['ffprobe', 'ffprobe', config.ffprobePath],
  ] as const) {
    try {
      const first = await timed(runVersion(cmd), 10_000);
      checks.push(check(id, label, 'pass', first));
    } catch {
      checks.push(check(id, label, 'fail', `not found (${cmd}). Install it or set ${id === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH'}.`));
    }
  }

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
      const n = deps.countYoutubeApps
        ? await deps.countYoutubeApps()
        : ((await sql<{ n: number }>`select count(*)::int as n from app_credential where platform = 'youtube'`.execute(deps.db)).rows[0]?.n ?? 0);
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
      checks.push(check('media_public_url', 'Public media URL (MEDIA_PUBLIC_URL)', r.ok ? 'pass' : 'fail', `${config.MEDIA_PUBLIC_URL}: ${r.detail}`));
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
  const dbs = createDatabases({ ownerUrl: config.DATABASE_URL, appUrl: config.APP_DATABASE_URL, workerUrl: config.WORKER_DATABASE_URL });
  try {
    const res = await runDoctor({ config, db: dbs.owner, appDb: dbs.app });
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
