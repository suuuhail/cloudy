/**
 * Cron test 2: the long run. Schedule it once, then delete the job.
 *
 * Hostinger says a cron job is stopped after 30 minutes. Cloudy's media lane (long video
 * uploads) plans to stop itself at 25 minutes and resume on the next run, so we need the real
 * limit and to know whether the process gets a signal first or simply disappears.
 *
 * It writes a heartbeat every 30 s for up to 40 minutes and uses almost no CPU.
 *
 *   node --env-file=<hbuilds/config/.env> dist/cron-long.js [--minutes=<n>]
 */
import { appendJsonl, nowIso, primaryDataDir, sleep, type Json } from './lib/data';

const LOG = 'cron-long.jsonl';
const BEAT_MS = 30_000;

function plannedMinutes(): number {
  const arg = process.argv.find((a) => a.startsWith('--minutes='));
  const value = Number(arg?.slice('--minutes='.length));
  return Number.isFinite(value) && value > 0 ? Math.min(120, value) : 40;
}

const run = `${Date.now().toString(36)}-${process.pid}`;
const minutes = plannedMinutes();
const startedMs = Date.now();

function note(event: string, extra: Json = {}): void {
  appendJsonl(LOG, { run, event, at: nowIso(), ...extra });
}

function ranMinutes(): number {
  return Math.round(((Date.now() - startedMs) / 60_000) * 10) / 10;
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGXCPU'] as const) {
  process.once(signal, () => {
    note('signal', { signal, ranMinutes: ranMinutes() });
    console.log(JSON.stringify({ run, result: `stopped by ${signal}`, ranMinutes: ranMinutes() }));
    process.exit(1);
  });
}

note('start', { pid: process.pid, minutes, node: process.version });
const endMs = startedMs + minutes * 60_000;
let beats = 0;
while (Date.now() < endMs) {
  await sleep(Math.min(BEAT_MS, endMs - Date.now()));
  beats++;
  note('beat', { n: beats });
}
note('end', { ranMinutes: ranMinutes() });
console.log(JSON.stringify({ run, result: 'finished on its own', ranMinutes: ranMinutes(), dataDirFound: primaryDataDir() !== null }));
