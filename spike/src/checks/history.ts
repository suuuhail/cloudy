/**
 * History check: reads the notes the web app and the cron scripts leave in the data folder and
 * turns them into answers:
 *   - does cron really start every minute, and how late does it start?
 *   - how long may a cron process run before Hostinger stops it?
 *   - how long does the web app sit idle before Hostinger stops it?
 */
import { num, readJsonl, str, type Json } from '../lib/data';

function round(n: number, digits = 1): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const value = sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
  return value === undefined ? null : round(value);
}

interface TickRun {
  run: string;
  startedAt: string;
  hold?: number;
  envLoaded?: boolean;
  endedAt?: string;
  skipped?: string;
  signal?: string;
  error?: string;
  maxDriftMs?: number;
  dbOk?: boolean;
}

export async function cronTickHistory(): Promise<Json> {
  const runs = new Map<string, TickRun>();
  for (const record of await readJsonl('cron-runs.jsonl')) {
    const id = str(record, 'run');
    const at = str(record, 'at');
    if (!id || !at) continue;
    const event = str(record, 'event');
    if (event === 'start') {
      runs.set(id, { run: id, startedAt: at, hold: num(record, 'hold'), envLoaded: record.envLoaded === true });
      continue;
    }
    const run = runs.get(id);
    if (!run) continue;
    if (event === 'end') {
      run.endedAt = at;
      run.maxDriftMs = num(record, 'maxDriftMs');
      run.dbOk = record.dbOk === true;
    } else if (event === 'skipped') {
      run.skipped = str(record, 'reason') ?? 'unknown';
      run.dbOk = true;
    } else if (event === 'signal') {
      run.signal = str(record, 'signal');
    } else if (event === 'error') {
      run.error = str(record, 'message');
    }
  }

  const list = [...runs.values()].sort((x, y) => x.startedAt.localeCompare(y.startedAt));
  if (list.length === 0) return { runs: 0, note: 'No cron run recorded yet. Add the every-minute cron job, then wait a few minutes.' };

  const starts = list.map((r) => Date.parse(r.startedAt));
  const gaps: number[] = [];
  for (let i = 1; i < starts.length; i++) gaps.push(((starts[i] ?? 0) - (starts[i - 1] ?? 0)) / 1000);
  const sortedGaps = [...gaps].sort((x, y) => x - y);
  // How many seconds past the top of the minute each run started.
  const lateness = starts.map((ms) => (ms % 60_000) / 1000).sort((x, y) => x - y);
  const now = Date.now();
  const unfinished = list.filter((r) => !r.endedAt && !r.skipped && !r.signal && !r.error && now - Date.parse(r.startedAt) > ((r.hold ?? 55) + 90) * 1000);
  const drifts = list.flatMap((r) => (r.maxDriftMs === undefined ? [] : [r.maxDriftMs]));

  return {
    runs: list.length,
    firstStart: list[0]?.startedAt,
    lastStart: list[list.length - 1]?.startedAt,
    minutesCovered: round((now - (starts[0] ?? now)) / 60_000),
    secondsBetweenStarts: gaps.length === 0 ? null : { min: round(sortedGaps[0] ?? 0), median: percentile(sortedGaps, 0.5), p95: percentile(sortedGaps, 0.95), max: round(sortedGaps[sortedGaps.length - 1] ?? 0) },
    gapsOver90s: gaps.filter((g) => g > 90).length,
    startLatenessSeconds: { min: round(lateness[0] ?? 0), median: percentile(lateness, 0.5), max: round(lateness[lateness.length - 1] ?? 0) },
    finished: list.filter((r) => r.endedAt).length,
    skippedByLock: list.filter((r) => r.skipped).length,
    stoppedBySignal: list.filter((r) => r.signal).length,
    failed: list.filter((r) => r.error).length,
    vanishedWithoutTrace: unfinished.length,
    envFileLoadedInAllRuns: list.every((r) => r.envLoaded),
    databaseReachedInRuns: list.filter((r) => r.dbOk).length,
    worstTimerDriftMs: drifts.length === 0 ? null : Math.max(...drifts),
    last10: list.slice(-10),
  };
}

export async function cronLongHistory(): Promise<Json> {
  interface LongRun { run: string; startedAt: string; lastBeatAt: string; plannedMinutes?: number; ended?: string }
  const runs = new Map<string, LongRun>();
  for (const record of await readJsonl('cron-long.jsonl')) {
    const id = str(record, 'run');
    const at = str(record, 'at');
    if (!id || !at) continue;
    const event = str(record, 'event');
    if (event === 'start') {
      runs.set(id, { run: id, startedAt: at, lastBeatAt: at, plannedMinutes: num(record, 'minutes') });
      continue;
    }
    const run = runs.get(id);
    if (!run) continue;
    run.lastBeatAt = at;
    if (event === 'end') run.ended = 'finished on its own';
    if (event === 'signal') run.ended = `stopped by ${str(record, 'signal') ?? 'a signal'}`;
  }
  const list = [...runs.values()].map((r) => {
    const ranMinutes = round((Date.parse(r.lastBeatAt) - Date.parse(r.startedAt)) / 60_000);
    const stale = Date.now() - Date.parse(r.lastBeatAt) > 90_000;
    return { ...r, ranMinutes, ended: r.ended ?? (stale ? 'killed without a signal we could catch' : 'still running') };
  });
  if (list.length === 0) return { runs: 0, note: 'Not run yet. Add the cron-long job once to find the real time limit (Hostinger says 30 minutes).' };
  return { runs: list.length, list };
}

export async function webHistory(): Promise<Json> {
  const records = await readJsonl('boots.jsonl');
  const boots = records.filter((r) => str(r, 'event') === 'boot');
  // Each "previous" record describes the process that ran before a boot: when it last served a
  // request and when it was last seen alive. The gap between the two is how long it sat idle.
  const previous = records
    .filter((r) => str(r, 'event') === 'previous')
    .map((r) => {
      const bootedAt = str(r, 'bootedAt');
      const lastAliveAt = str(r, 'lastAliveAt');
      const lastRequestAt = str(r, 'lastRequestAt');
      return {
        bootedAt,
        lastRequestAt: lastRequestAt ?? null,
        lastAliveAt,
        buildId: str(r, 'buildId'),
        requests: num(r, 'requests'),
        livedMinutes: bootedAt && lastAliveAt ? round((Date.parse(lastAliveAt) - Date.parse(bootedAt)) / 60_000) : null,
        idleBeforeStopSeconds: lastRequestAt && lastAliveAt ? Math.round((Date.parse(lastAliveAt) - Date.parse(lastRequestAt)) / 1000) : null,
      };
    });
  return {
    boots: boots.length,
    signalsCaught: records.filter((r) => str(r, 'event') === 'signal').map((r) => ({ at: str(r, 'at'), signal: str(r, 'signal') })).slice(-10),
    note: 'idleBeforeStopSeconds is accurate to about 10 s. A stop right after a deploy is not an idle stop.',
    earlierProcesses: previous.slice(-15),
    lastBoots: boots.slice(-10).map((r) => ({ at: str(r, 'at'), pid: num(r, 'pid'), buildId: str(r, 'buildId') })),
    requestEvents: (await readJsonl('requests.jsonl')).slice(-20),
  };
}
