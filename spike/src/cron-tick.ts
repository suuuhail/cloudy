/**
 * Cron test 1: the every-minute tick. Schedule it as `* * * * *`.
 *
 * This is a stand-in for Cloudy's engine tick (docs/PLAN.md §3.1). Each run proves, or disproves:
 *   - cron starts it every minute, and how many seconds late;
 *   - the hPanel environment variables arrive through --env-file;
 *   - a cron process can reach the database and the data folder;
 *   - GET_LOCK lets only one tick run at a time (try `--hold=100` to force an overlap);
 *   - a process may run for ~55 s, and its timers fire on time (needed to publish on the second).
 *
 *   node --env-file=<hbuilds/config/.env> dist/cron-tick.js [--hold=<seconds>]
 */
import { createHash } from 'node:crypto';
import { appendJsonl, errorMessage, nowIso, primaryDataDir, sleep, type Json } from './lib/data';
import { closeConnection, dbConfigFromEnv, dbError, ensureRunTable, execute, loadMysql, openConnection, query, type Connection } from './lib/db';

const LOG = 'cron-runs.jsonl';
/**
 * Lock names are shared by every database on the server, so another account that knew this name
 * could hold it and make every tick skip. Part of it therefore comes from the access key.
 */
const LOCK_NAME = `cloudy_spike_tick_${createHash('sha256').update(`lock:${process.env.SPIKE_KEY ?? ''}`).digest('hex').slice(0, 16)}`;
const STEP_MS = 5000;

function holdSeconds(): number {
  const arg = process.argv.find((a) => a.startsWith('--hold='));
  const value = Number(arg?.slice('--hold='.length));
  return Number.isFinite(value) && value >= 1 ? Math.min(600, Math.floor(value)) : 55;
}

const run = `${Date.now().toString(36)}-${process.pid}`;
const hold = holdSeconds();
const startedMs = Date.now();

function note(event: string, extra: Json = {}): void {
  appendJsonl(LOG, { run, event, at: nowIso(), ...extra });
}

/**
 * One line on stdout: Hostinger keeps the last output of each cron job, so it carries no folder
 * path and no database error text (both name the account). The details are in the run log.
 */
function finish(summary: Json, exitCode: number): never {
  console.log(JSON.stringify({ run, dataDirFound: primaryDataDir() !== null, ...summary }));
  process.exit(exitCode);
}

/** The database part of the stdout line: whether it worked and the error's code, never its text. */
function dbForOutput(db: Json): Json {
  const error = db.error as { code?: unknown } | string | undefined;
  return {
    configured: db.configured === true,
    ok: db.ok === true,
    ...(typeof db.lockHeldToEnd === 'boolean' ? { lockHeldToEnd: db.lockHeldToEnd } : {}),
    ...(typeof db.lostAfterSeconds === 'number' ? { lostAfterSeconds: db.lostAfterSeconds } : {}),
    ...(error ? { errorCode: typeof error === 'object' && typeof error.code === 'string' ? error.code : 'connection closed or other error without a code' } : {}),
  };
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  process.once(signal, () => {
    note('signal', { signal, afterSeconds: Math.round((Date.now() - startedMs) / 1000) });
    finish({ result: `stopped by ${signal}` }, 1);
  });
}

async function main(): Promise<void> {
  note('start', {
    pid: process.pid,
    node: process.version,
    hold,
    cwd: process.cwd(),
    envLoaded: Boolean(process.env.SPIKE_KEY),
    dbConfigured: !('missing' in dbConfigFromEnv()),
  });

  let conn: Connection | null = null;
  let rowId = 0;
  const db: Json = { configured: false };
  const cfg = dbConfigFromEnv();
  if (!('missing' in cfg)) {
    db.configured = true;
    const mysql = await loadMysql();
    if ('loadError' in mysql) {
      db.error = mysql.loadError;
    } else {
      try {
        conn = await openConnection(mysql, cfg);
        const [lock] = await query(conn, 'SELECT GET_LOCK(?, 0) AS v', [LOCK_NAME]);
        if (Number(lock?.v) !== 1) {
          note('skipped', { reason: 'lock_held' });
          await closeConnection(conn);
          finish({ result: 'skipped: another tick holds the lock' }, 0);
        }
        await ensureRunTable(conn);
        rowId = (await execute(conn, "INSERT INTO spike_run (kind, pid, started_at) VALUES ('tick', ?, UTC_TIMESTAMP(3))", [process.pid])).insertId;
        db.ok = true;
      } catch (err) {
        db.error = dbError(err);
      }
    }
  }

  // Wake every 5 s, as the dispatcher will, and measure how late each wake-up is.
  let ticks = 0;
  let keepAlives = 0;
  let maxDriftMs = 0;
  let totalDriftMs = 0;
  const steps = Math.floor((hold * 1000) / STEP_MS);
  for (let i = 1; i <= steps; i++) {
    const target = startedMs + i * STEP_MS;
    await sleep(Math.max(0, target - Date.now()));
    const drift = Date.now() - target;
    // The server closes a connection that sits idle (20 s on Hostinger), and the lock dies with
    // it. A small query on every wake-up keeps the connection, and so the lock, alive.
    if (conn && db.ok === true) {
      try {
        await query(conn, 'SELECT 1');
        keepAlives++;
      } catch (err) {
        db.ok = false;
        db.error = dbError(err);
        db.lostAfterSeconds = Math.round((Date.now() - startedMs) / 1000);
      }
    }
    ticks++;
    totalDriftMs += drift;
    maxDriftMs = Math.max(maxDriftMs, drift);
  }
  await sleep(Math.max(0, startedMs + hold * 1000 - Date.now()));

  if (conn && rowId) {
    try {
      await execute(conn, 'UPDATE spike_run SET ended_at = UTC_TIMESTAMP(3), note = ? WHERE id = ?', [`ticks=${ticks} maxDriftMs=${maxDriftMs}`, rowId]);
      // 1 means this connection still held the lock: it was never lost during the run.
      const [released] = await query(conn, 'SELECT RELEASE_LOCK(?) AS v', [LOCK_NAME]);
      db.lockHeldToEnd = Number(released?.v) === 1;
      db.keepAlives = keepAlives;
    } catch (err) {
      db.ok = false;
      db.error = dbError(err);
    }
  }
  await closeConnection(conn);

  const ranSeconds = Math.round((Date.now() - startedMs) / 1000);
  const avgDriftMs = ticks === 0 ? 0 : Math.round(totalDriftMs / ticks);
  note('end', { ranSeconds, ticks, maxDriftMs, avgDriftMs, dbOk: db.ok === true, db });
  finish({ result: 'finished', ranSeconds, ticks, maxDriftMs, envLoaded: Boolean(process.env.SPIKE_KEY), db: dbForOutput(db) }, 0);
}

main().catch((err: unknown) => {
  note('error', { message: errorMessage(err) });
  finish({ result: 'failed (see cron-runs.jsonl in the data folder)' }, 1);
});
