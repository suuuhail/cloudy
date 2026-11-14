/**
 * Chaos suite (engine.md §14.3, first-run.md §13.5): CHAOS_N deliveries (default 1000) on the
 * Sandbox across every idempotency strategy and behaviour profile, with multi-part threads, per-post
 * faults, network faults (refused before send, reset after send), simulated kill -9 at the four
 * commit kill points followed by an engine restart, and a 70-minute outage. Deterministic per seed
 * (CHAOS_SEED): the work runs sequentially on a fake clock.
 *
 * Asserts:
 *   - the fake platform shows at most one post per part;
 *   - every delivery ends terminal or resting, with a typed reason;
 *   - nothing is published past its lateness (I11): no attempt and no post after a part's deadline;
 *   - a post on the platform is always recorded live, or is waiting in needs_review;
 *   - no secret in logs, job payloads, ledger rows, events or reasons.
 */
import { sql } from 'kysely';
import { expect, it } from 'vitest';
import { IDEMPOTENCY_STRATEGIES, SANDBOX_PROFILES, isSettledState, type SandboxFault } from '@cloudclipp/shared';
import type { FetchLike } from '../../src/connectors/http';
import { createEngine, EngineCrash, KILL_POINTS, type Engine, type KillPoint } from '../../src/engine/index';
import { createTestDatabase } from '../helpers/db';
import { captureLogger, createHarness, FakeClock, newPiece, ownerWorkspace, sandboxChannel, seeded, target, type Harness } from '../engine/harness';

const N = Math.max(10, Number(process.env.CHAOS_N ?? 1000));
const SEED = Number(process.env.CHAOS_SEED ?? 20261111);
const SECRET_PREFIX = 'chaos-secret-token-';
const KILL_P = 0.02;
const REFUSE_P = 0.01;
const RESET_P = 0.01;

const CHAOS_FAULTS: readonly SandboxFault[] = [
  'server_error_before_create',
  'server_error_after_create',
  'commit_then_hang',
  'rate_limit',
  'slow',
  'read_after_write_delay',
  'reject_validation',
];

function errWithCode(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

it(`chaos: ${N} deliveries survive crashes, restarts and platform faults (seed ${SEED})`, async () => {
  const t = await createTestDatabase({ queues: true, workerMax: 10, appMax: 4 });
  const rand = seeded(SEED);
  const netRand = seeded(SEED + 2);
  const killRand = seeded(SEED + 3);
  const clock = new FakeClock();
  const cap = captureLogger('info');
  const crashes: Record<KillPoint, number> = { before_attempt_insert: 0, after_attempt_insert: 0, after_send: 0, after_classify: 0 };
  let networkFaults = 0;

  const wrapFetch = (inner: FetchLike): FetchLike => async (url, init) => {
    const r = netRand();
    if (r < REFUSE_P) {
      networkFaults++;
      throw errWithCode('connect ECONNREFUSED', 'ECONNREFUSED');
    }
    const res = await inner(url, init);
    if (init.method === 'POST' && netRand() < RESET_P) {
      networkFaults++;
      await res.text().catch(() => undefined);
      throw errWithCode('socket hang up', 'ECONNRESET');
    }
    return res;
  };

  const engineOpts = {
    deadlines: { textCreateMs: 400, statusReadMs: 600, prepareMs: 600, refreshMs: 600, mediaChunkMs: 600, reachabilityMs: 100 },
    prepareJobTimeoutSeconds: 120,
    commitJobTimeoutSeconds: 120,
    timerLeaseSeconds: 120,
    projectorGapWaitMs: 0,
    random: seeded(SEED + 1),
    hooks: {
      killPoint(point: KillPoint) {
        if (killRand() < KILL_P) {
          crashes[point]++;
          throw new EngineCrash(point);
        }
      },
    },
  };

  let h: Harness | undefined;
  try {
    h = await createHarness(t, {
      clock,
      log: cap.log,
      wrapFetch,
      platform: { seed: SEED, slowMs: 1, hangMs: 700, readAfterWriteDelayMs: 20_000, retryAfterSeconds: 30 },
      engine: engineOpts,
    });
    const harness = h;
    const restart = (): Engine =>
      createEngine(
        { config: harness.config, dbs: t.dbs, log: harness.log, vault: harness.vault, media: harness.media, http: harness.http, connectors: harness.connectors, now: clock.now },
        { ...engineOpts, jobs: harness.jobs },
      );
    let engine = harness.engine;

    // ---- fixtures: 3 workspaces x (5 strategies x 2 profiles) channels, each with a secret token
    const owners = [] as { workspaceId: string; userId: string; channels: string[] }[];
    let tokenNo = 0;
    for (let w = 0; w < 3; w++) {
      const o = await ownerWorkspace(t, `chaos-${w}`);
      const channels: string[] = [];
      for (const strategy of IDEMPOTENCY_STRATEGIES) {
        for (let k = 0; k < 2; k++) {
          const profile = SANDBOX_PROFILES[(w * 7 + channels.length * 3 + k) % SANDBOX_PROFILES.length] as string;
          channels.push(await sandboxChannel(harness, o.workspaceId, { idempotency: strategy, profile, token: `${SECRET_PREFIX}${tokenNo++}` }));
        }
      }
      owners.push({ ...o, channels });
    }

    // ---- N deliveries, due over 40 minutes (unique due times: deterministic ordering)
    const T0 = clock.t;
    const deliveryIds: string[] = [];
    for (let i = 0; i < N; i++) {
      const o = owners[i % owners.length] as (typeof owners)[number];
      const ch = o.channels[Math.floor(rand() * o.channels.length)] as string;
      const settings: Record<string, unknown> = {};
      const roll = rand();
      if (roll < 0.2) settings.thread = Array.from({ length: 1 + Math.floor(rand() * 2) }, (_, j) => ({ text: `reply ${i}.${j}`, delayAfterPrevSeconds: Math.floor(rand() * 3) * 60 }));
      else if (roll < 0.28) settings.firstComment = `comment ${i}`;
      if (rand() < 0.3) settings.faults = Array.from({ length: 1 + Math.floor(rand() * 2) }, () => CHAOS_FAULTS[Math.floor(rand() * CHAOS_FAULTS.length)] as SandboxFault);
      const dueOffset = 60_000 + Math.floor((i / N) * 40 * 60_000) + i;
      const schedule = rand() < 0.05 ? ({ mode: 'now' } as const) : ({ mode: 'at', at: new Date(T0 + dueOffset).toISOString() } as const);
      const { deliveryIds: ids } = await newPiece(harness, o, { text: `chaos post ${i} ${Math.floor(rand() * 1e6)}`, targets: [target(ch, settings)], schedule });
      deliveryIds.push(...ids);
    }

    // ---- the run: 5 s steps; a 70-minute outage starting at T0 + 20 min; restarts after crashes
    const outageStart = T0 + 20 * 60_000;
    const outageEnd = outageStart + 70 * 60_000;
    let sinceSweep = 0;
    let restarts = 0;
    const settledCount = async () =>
      Number(
        (
          await sql<{ n: number }>`select count(*) as n from delivery where state not in ('published','failed','missed','cancelled','needs_review','partially_published')`.execute(t.dbs.owner)
        ).rows[0]?.n ?? 0,
      );

    // The next time anything is due (idle steps jump ahead to it; deterministic: read from the database).
    const nextWakeAt = async (): Promise<number | null> => {
      // One row per source: LEAST() is NULL on MariaDB as soon as one argument is NULL.
      const r = await sql<{ t: Date | null }>`
        select min(greatest(prepare_at, coalesce(retry_at, prepare_at))) as t from delivery where state = 'scheduled'
        union all select min(due_at) from delivery where state = 'ready' and platform_scheduled = 0
        union all select min(retry_at) from delivery where state in ('retry_wait', 'publishing')
        union all select min(run_at) from engine_timer
        union all select min(timestampadd(minute, max_lateness_minutes, due_at)) from delivery where state in ('scheduled', 'ready', 'blocked', 'retry_wait', 'paused')
        union all select min(stale_at) from engine_job
        union all select min(timestampadd(microsecond, timestampdiff(microsecond, dispatched_at, deadline_at), deadline_at)) from attempt where outcome = 'dispatching'`.execute(t.dbs.owner);
      const times = r.rows.flatMap((row) => (row.t ? [new Date(row.t).getTime()] : []));
      return times.length > 0 ? Math.min(...times) : null;
    };

    let idle = false;
    for (let stepNo = 0; stepNo < 20_000; stepNo++) {
      let advance = 5_000;
      if (idle) {
        const next = await nextWakeAt();
        advance = next === null ? 60_000 : Math.min(60_000, Math.max(5_000, Math.ceil((next - clock.t) / 5_000) * 5_000));
      }
      clock.advance(advance);
      if (clock.t >= outageStart && clock.t < outageEnd) continue; // server down
      sinceSweep += advance;
      let didWork = false;
      if (sinceSweep >= 30_000) {
        sinceSweep = 0;
        const sw = await engine.sweep();
        didWork = sw.staleAttempts + sw.requeued + sw.orphans + sw.reconcileTimers > 0;
      }
      let crashed = false;
      for (let i = 0; i < 50; i++) {
        const tr = await engine.tick();
        const ran = await engine.drain({
          onCrash: () => {
            crashed = true;
          },
        });
        if (ran > 0 || tr.missed + tr.resumed + tr.timers + tr.prepares + tr.commits + tr.refreshes > 0) didWork = true;
        if (crashed) {
          // kill -9: the process is gone. A new one starts and sweeps before dispatching.
          engine = restart();
          restarts++;
          await engine.sweep({ startup: true });
          crashed = false;
        }
        if (ran === 0) break;
      }
      idle = !didWork;
      if (stepNo % 20 === 0 && clock.t > T0 + 41 * 60_000 && (await settledCount()) === 0) break;
    }
    // Let the sweeper and dispatcher finish anything left (lookup reads, retries) past lateness.
    for (let i = 0; i < 400 && (await settledCount()) > 0; i++) {
      clock.advance(30_000);
      await engine.sweep();
      await engine.tick();
      await engine.drain({ onCrash: () => undefined });
    }

    // ---- assertions
    const counters = harness.platform.counters();
    const dupes = Object.entries(counters.postsByPartKey).filter(([, n]) => n > 1);
    expect(dupes, 'at most one post per part').toEqual([]);

    const deliveries = await t.dbs.owner.selectFrom('delivery').selectAll().execute();
    expect(deliveries).toHaveLength(N);
    const unsettled = deliveries.filter((d) => !isSettledState(d.state));
    expect(unsettled.map((d) => `${d.id}:${d.state}:${d.state_reason}`), 'every delivery settles').toEqual([]);
    expect(deliveries.filter((d) => !d.state_reason || d.state_reason.trim() === ''), 'every delivery has a typed reason').toEqual([]);

    // I11: no attempt starts, and no post appears, after a part's lateness deadline.
    const parts = await t.dbs.owner.selectFrom('part').selectAll().execute();
    const attempts = await t.dbs.owner.selectFrom('attempt').selectAll().execute();
    const byDelivery = new Map(deliveries.map((d) => [d.id, d]));
    const partsByDelivery = new Map<string, typeof parts>();
    for (const p of parts) partsByDelivery.set(p.delivery_id, [...(partsByDelivery.get(p.delivery_id) ?? []), p].sort((a, b) => a.seq - b.seq));
    const deadlineOf = (partId: string): number => {
      const p = parts.find((x) => x.id === partId);
      if (!p) return Number.POSITIVE_INFINITY;
      const d = byDelivery.get(p.delivery_id);
      if (!d) return Number.POSITIVE_INFINITY;
      const prev = (partsByDelivery.get(p.delivery_id) ?? []).filter((x) => x.seq < p.seq && x.state !== 'skipped').at(-1);
      const base = prev?.accepted_at ? Math.max(d.due_at.getTime(), prev.accepted_at.getTime() + p.delay_after_prev_seconds * 1000) : d.due_at.getTime();
      return base + d.max_lateness_minutes * 60_000;
    };
    const lateAttempts = attempts.filter((a) => a.dispatched_at.getTime() > deadlineOf(a.part_id));
    expect(lateAttempts.map((a) => a.id), 'no attempt after lateness').toEqual([]);
    const partByKey = new Map(parts.map((p) => [`cc:${p.id}`, p]));
    const posts = harness.platform.posts({ includeRemoved: true });
    const latePosts = posts.filter((p) => {
      const part = partByKey.get(p.partKey);
      return part ? Date.parse(p.createdAt) > deadlineOf(part.id) : false;
    });
    expect(latePosts.map((p) => p.partKey), 'no post after lateness').toEqual([]);

    // A post on the platform is recorded live, or waits for a person in needs_review.
    const silent = posts.filter((p) => {
      const part = partByKey.get(p.partKey);
      if (!part) return true;
      if (part.state === 'live') return false;
      const d = byDelivery.get(part.delivery_id);
      return d?.state !== 'needs_review';
    });
    expect(silent.map((p) => `${p.partKey}:${partByKey.get(p.partKey)?.state}:${byDelivery.get(partByKey.get(p.partKey)?.delivery_id ?? '')?.state}`), 'no silent posts').toEqual([]);
    expect(attempts.filter((a) => a.outcome === 'dispatching'), 'no attempt left dispatching').toEqual([]);
    expect(attempts.filter((a) => (a.outcome === 'accepted' || a.outcome === 'reconciled_found') && !a.platform_id && a.outcome === 'accepted')).toEqual([]);

    // No secrets anywhere (I9).
    // The queue is rows: what went through the sink, what still waits, and the prepare/commit rows.
    const queued = await t.dbs.owner.selectFrom('queue_job').selectAll().execute();
    const engineJobs = await t.dbs.owner.selectFrom('engine_job').selectAll().execute();
    const events = await t.dbs.owner.selectFrom('event').select(['payload']).execute();
    const haystacks = [
      cap.lines.join('\n'),
      JSON.stringify(harness.sent),
      JSON.stringify(queued),
      JSON.stringify(engineJobs),
      JSON.stringify(events),
      JSON.stringify(attempts.map((a) => [a.message, a.response_excerpt, a.idem_key])),
      JSON.stringify(deliveries.map((d) => d.state_reason)),
    ];
    for (const hay of haystacks) expect(hay.includes(SECRET_PREFIX)).toBe(false);

    if (process.env.CHAOS_TRACE) {
      // Per-delivery trace in creation order (diff two runs of one seed to check determinism).
      const { writeFileSync } = await import('node:fs');
      const lines = deliveryIds.map((id, i) => {
        const d = byDelivery.get(id);
        const ps = partsByDelivery.get(id) ?? [];
        const at = ps.map((p) => attempts.filter((a) => a.part_id === p.id).sort((a, b) => a.attempt_no - b.attempt_no).map((a) => `${a.outcome}/${a.error_kind ?? ''}@${a.dispatched_at.getTime() - T0}`).join(','));
        return `${i} ${d?.state} ${ps.map((p) => p.state).join('|')} ${at.join(' | ')}`;
      });
      writeFileSync(process.env.CHAOS_TRACE, lines.join(String.fromCharCode(10)));
    }
    const byState: Record<string, number> = {};
    for (const d of deliveries) byState[d.state] = (byState[d.state] ?? 0) + 1;
    const outcomes: Record<string, number> = {};
    for (const a of attempts) outcomes[a.outcome] = (outcomes[a.outcome] ?? 0) + 1;
    console.info(
      JSON.stringify({ seed: SEED, n: N, states: byState, attempts: outcomes, crashes, restarts, networkFaults, posts: posts.length, missed: byState.missed ?? 0, foundAfterAbsent: engine.stats.foundAfterAbsent }),
    );
    expect(Object.values(crashes).reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
    expect(byState.published ?? 0).toBeGreaterThan(N / 3);
    expect(byState.missed ?? 0).toBeGreaterThan(0);
    void KILL_POINTS;
  } finally {
    await h?.close();
    await t.drop();
  }
});
