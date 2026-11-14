/**
 * More than one engine process on one database (docs/hosting-facts.md, surprise 4: "more than one
 * copy of the web app can run at once"; a cron run can also overlap the next one).
 *
 * R-LIVE-1  A process that starts puts back the jobs of dead workers only. The job a live worker
 *           is running stays with it: the per-channel commit cap (engine.md §6) keeps counting it
 *           and prepare is not run twice.
 * R-LIVE-2  A worker that only looks dead (its liveness lock is gone, its prepare call is still
 *           running) cannot overwrite the prepared reference after the part was sent: the proof
 *           reconcile reads is the one that was sent, so `absent` is never taken from a container
 *           that was not published (G1, I5).
 * R-LIVE-3  The reference that is sent is the stored one, read under the delivery lock when the
 *           attempt is opened.
 * R-LIVE-4  A run that begins after a worker was killed right after its claim takes the job back
 *           at once, not after 2 x the job timeout (G2).
 * R-LIVE-5  A platform post id longer than 255 characters is recorded.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { sandboxConnector } from '../../src/connectors/sandbox/index';
import { platformId, type Connector, type PreparedRef } from '../../src/connectors/sdk';
import { toJson, type DB } from '../../src/db/index';
import type { Kysely } from 'kysely';
import { attemptPart } from '../../src/engine/commit';
import { createEngine, type Engine } from '../../src/engine/index';
import { holdLock, workerIsAlive, workerLockPurpose, type HeldLock } from '../../src/engine/liveness';
import { loadBundle } from '../../src/engine/load';
import { claimJobs, QUEUE_NAMES } from '../../src/engine/queues';
import { useTestDatabase } from '../helpers/db';
import { attemptsOf, createHarness, deliveryRow, newPiece, ownerWorkspace, partsOf, sandboxChannel, target, type Harness } from './harness';

const tdb = useTestDatabase({ workerMax: 16, appMax: 4 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const WORKER_A = 'engine:1111:aaaaaaaa';

const held: HeldLock[] = [];
const harnesses: Harness[] = [];
afterEach(async () => {
  for (const l of held.splice(0)) await l.release();
  for (const h of harnesses.splice(0)) await h.close();
});

function secondEngine(h: Harness): Engine {
  return createEngine(
    { config: h.config, dbs: h.t.dbs, log: h.log, vault: h.vault, media: h.media, http: h.http, connectors: h.connectors, now: h.clock.now },
    { deadlines: { textCreateMs: 500, statusReadMs: 500, prepareMs: 1_000, refreshMs: 500, reachabilityMs: 200, mediaChunkMs: 500 }, projectorGapWaitMs: 0, jobs: h.jobs },
  );
}

const rootDb = (h: Harness): Kysely<DB> => h.t.dbs.worker;

async function alive(h: Harness, workerId: string): Promise<void> {
  const lock = await holdLock(rootDb(h), workerLockPurpose(workerId));
  if (!lock) throw new Error('the liveness lock was not free');
  held.push(lock);
}

function gate(): { wait: Promise<void>; open(): void } {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { wait, open };
}

const postsPerPart = (h: Harness): number[] => Object.values(h.platform.counters().postsByPartKey);
const jobOf = (h: Harness, id: string) => h.t.dbs.owner.selectFrom('engine_job').select(['phase', 'claimed_by']).where('delivery_id', '=', id).executeTakeFirst();

async function settle(h: Harness, engine: Engine, minutes: number): Promise<void> {
  for (let i = 0; i < minutes * 2; i++) {
    h.clock.advance(30_000);
    await engine.sweep();
    for (let k = 0; k < 5; k++) {
      await engine.tick();
      if ((await engine.drain()) === 0) break;
    }
  }
}

/** Process A's worker runs a slow prepare on a `container` channel; the commit's answer is lost. */
async function slowPrepare(aliveA: boolean) {
  const g = gate();
  let prepareCalls = 0;
  const wrapped: Connector = {
    ...sandboxConnector,
    async prepare(ctx, part, settings, prev) {
      prepareCalls++;
      if (prepareCalls === 1) await g.wait;
      return sandboxConnector.prepare(ctx, part, settings as never, prev);
    },
  };
  const h = await createHarness(tdb(), { connectors: { sandbox: wrapped } });
  harnesses.push(h);
  const owner = await ownerWorkspace(h.t);
  const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'container' });
  const { deliveryIds } = await newPiece(h, owner, { text: 'two processes', targets: [target(ch, { faults: ['server_error_after_create'] })], schedule: { mode: 'now' } });
  const id = deliveryIds[0] as string;
  const A = h.engine;
  const B = secondEngine(h);
  await A.tick();
  if (aliveA) await alive(h, WORKER_A);
  const [jobA] = await claimJobs(rootDb(h), QUEUE_NAMES.prepare, { limit: 1, now: h.clock.now(), workerId: WORKER_A });
  if (!jobA) throw new Error('no prepare job to claim');
  const runA = A.runJob(QUEUE_NAMES.prepare, jobA.data);
  for (let i = 0; i < 200 && prepareCalls === 0; i++) await sleep(10);
  return { h, id, A, B, runA, release: g.open, calls: () => prepareCalls };
}

describe('two engine processes on one database', () => {
  it('R-LIVE-1: the liveness lock says who is alive', async () => {
    const h = await createHarness(tdb());
    harnesses.push(h);
    expect(await workerIsAlive(rootDb(h), WORKER_A)).toBe(false);
    const lock = await holdLock(rootDb(h), workerLockPurpose(WORKER_A));
    expect(lock).not.toBeNull();
    expect(await workerIsAlive(rootDb(h), WORKER_A)).toBe(true);
    expect(await workerIsAlive(rootDb(h), 'engine:2222:bbbbbbbb')).toBe(false);
    // One holder at a time.
    expect(await holdLock(rootDb(h), workerLockPurpose(WORKER_A))).toBeNull();
    await lock?.release();
    expect(await workerIsAlive(rootDb(h), WORKER_A)).toBe(false);
  });

  it('R-LIVE-1: a startup sweep leaves the prepare job of a live worker alone', async () => {
    const s = await slowPrepare(true);
    const sw = await s.B.sweep({ startup: true });
    expect(sw.requeued).toBe(0);
    expect(await jobOf(s.h, s.id)).toEqual({ phase: 'prepare', claimed_by: WORKER_A });
    await s.B.tick();
    expect(await s.B.drain()).toBe(0);
    expect(s.calls()).toBe(1);
    s.release();
    await s.runA;
    await settle(s.h, s.B, 30);
    expect((await deliveryRow(s.h, s.id)).state).toBe('published');
    expect(postsPerPart(s.h)).toEqual([1]);
    expect(s.calls()).toBe(1);
  });

  it('R-LIVE-1: a startup sweep takes back the job of a worker that is gone', async () => {
    const s = await slowPrepare(false);
    const sw = await s.B.sweep({ startup: true });
    expect(sw.requeued).toBe(1);
    expect(await jobOf(s.h, s.id)).toEqual({ phase: 'prepare', claimed_by: null });
    s.release();
    await s.runA;
    await settle(s.h, s.B, 30);
    expect((await deliveryRow(s.h, s.id)).state).toBe('published');
    expect(postsPerPart(s.h)).toEqual([1]);
  });

  it('R-LIVE-2: a late prepare of a worker taken for dead cannot replace the reference that was sent (one post)', async () => {
    const s = await slowPrepare(false);
    const { h, id, B } = s;
    await B.sweep({ startup: true });
    await B.tick();
    await B.drain(); // B prepares: its container is stored
    await B.tick();
    await B.drain(); // B commits: the platform creates the post, the answer is lost
    const sent = (await partsOf(h, id))[0]?.prepared_ref;
    expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['unknown']);
    expect(postsPerPart(h)).toEqual([1]);
    // A's slow prepare returns only now, with a container of its own.
    s.release();
    await s.runA;
    expect((await partsOf(h, id))[0]?.prepared_ref).toEqual(sent);
    await settle(h, B, 30);
    expect((await attemptsOf(h, id)).map((a) => `${a.attempt_no}:${a.outcome}`)).toEqual(['1:reconciled_found']);
    expect(postsPerPart(h)).toEqual([1]);
    expect((await deliveryRow(h, id)).state).toBe('published');
  });

  it('R-LIVE-1: a commit in flight in a live process keeps its job row, and the channel cap holds the next post back', async () => {
    const g = gate();
    let commitCalls = 0;
    const wrapped: Connector = {
      ...sandboxConnector,
      async commit(ctx, part, settings, ref, key) {
        commitCalls++;
        if (commitCalls === 1) await g.wait;
        return sandboxConnector.commit(ctx, part, settings as never, ref, key);
      },
    };
    // The first commit is held open on purpose while process B works. The harness's commit deadline
    // is 500 ms of real time: on a busy machine B takes longer than that, the held call would time
    // out, and the attempt would (correctly) become `unknown` and wait for reconcile, which is not
    // what this test is about. So this engine gets a deadline the gate cannot outlast.
    const h = await createHarness(tdb(), {
      connectors: { sandbox: wrapped },
      engine: { deadlines: { textCreateMs: 120_000, statusReadMs: 500, prepareMs: 1_000, refreshMs: 500, reachabilityMs: 200, mediaChunkMs: 500 } },
    });
    harnesses.push(h);
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'lookup' });
    const d1 = (await newPiece(h, owner, { text: 'first', targets: [target(ch)], schedule: { mode: 'now' } })).deliveryIds[0] as string;
    const A = h.engine;
    await A.tick();
    await A.drain();
    await A.tick();
    await alive(h, WORKER_A);
    const [jobA] = await claimJobs(rootDb(h), QUEUE_NAMES.commit, { limit: 1, now: h.clock.now(), workerId: WORKER_A });
    if (!jobA) throw new Error('no commit job to claim');
    const runA = A.runJob(QUEUE_NAMES.commit, jobA.data);
    for (let i = 0; i < 200 && commitCalls === 0; i++) await sleep(10);
    const d2 = (await newPiece(h, owner, { text: 'second', targets: [target(ch)], schedule: { mode: 'now' } })).deliveryIds[0] as string;

    // A second process starts while d1's request is in flight.
    const B = secondEngine(h);
    const sw = await B.sweep({ startup: true });
    expect(sw.requeued).toBe(0);
    for (let i = 0; i < 3; i++) {
      await B.tick();
      await B.drain();
    }
    expect(await jobOf(h, d1)).toEqual({ phase: 'commit', claimed_by: WORKER_A });
    expect((await attemptsOf(h, d1)).map((a) => a.outcome)).toEqual(['dispatching']);
    // d2 is prepared but not committed: one running commit per channel.
    expect((await deliveryRow(h, d2)).state).toBe('ready');
    expect(await attemptsOf(h, d2)).toEqual([]);

    // Imitates a busy machine (the cause of an intermittent failure found 2026-11-14).
    await sleep(1_500);
    g.open();
    await runA;
    await settle(h, B, 2);
    expect((await deliveryRow(h, d1)).state).toBe('published');
    expect((await deliveryRow(h, d2)).state).toBe('published');
    expect(postsPerPart(h)).toEqual([1, 1]);
  });

  it('R-LIVE-3: the reference that is sent is the stored one, read when the attempt is opened', async () => {
    const seen: (PreparedRef | null)[] = [];
    const wrapped: Connector = {
      ...sandboxConnector,
      async commit(ctx, part, settings, ref, key) {
        seen.push(ref);
        return sandboxConnector.commit(ctx, part, settings as never, ref, key);
      },
    };
    const h = await createHarness(tdb(), { connectors: { sandbox: wrapped } });
    harnesses.push(h);
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'container' });
    const id = (await newPiece(h, owner, { text: 'stored ref', targets: [target(ch)], schedule: { mode: 'now' } })).deliveryIds[0] as string;
    await h.engine.tick();
    await h.engine.drain();
    await h.engine.tick(); // publishing, commit job queued
    const core = h.engine.core;
    const b = await loadBundle(core, owner.workspaceId, id);
    const part = b?.parts[0];
    if (!b || !part) throw new Error('no bundle');
    expect(b.delivery.state).toBe('publishing');
    // Another worker stores a newer reference after this one loaded the delivery.
    const newer = { ...(part.row.prepared_ref as Record<string, unknown>), marker: 'stored-after-load' };
    await h.t.dbs.owner.updateTable('part').set({ prepared_ref: toJson(newer) }).where('id', '=', part.row.id).execute();
    seen.length = 0;
    await attemptPart(core, b, part, 'commit', h.log);
    expect(seen).toEqual([newer]);
    expect((await deliveryRow(h, id)).state).toBe('published');
  });

  it('R-LIVE-4: a run that starts after a worker was killed right after its claim publishes the post at once', async () => {
    const h = await createHarness(tdb());
    harnesses.push(h);
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId);
    for (const phase of [QUEUE_NAMES.commit, QUEUE_NAMES.prepare] as const) {
      const id = (await newPiece(h, owner, { text: `killed after ${phase}`, targets: [target(ch)], schedule: { mode: 'now' } })).deliveryIds[0] as string;
      await h.engine.tick();
      if (phase === QUEUE_NAMES.commit) {
        await h.engine.drain();
        await h.engine.tick();
      }
      // The worker of an earlier run claims the job; its process is killed before the handler runs.
      const claimed = await claimJobs(rootDb(h), phase, { limit: 1, now: h.clock.now(), workerId: 'engine:99999:deadbeef' });
      expect(claimed).toHaveLength(1);
      h.clock.advance(60_000);
      // The next cron run, with its default options.
      const run = await h.engine.runUntil(Date.now() + 4_000);
      expect(run.jobs.failed).toBe(0);
      const d = await deliveryRow(h, id);
      expect(d.state).toBe('published');
      expect(await attemptsOf(h, id)).toHaveLength(1);
    }
    expect(postsPerPart(h)).toEqual([1, 1]);
  });

  it('R-LIVE-4: a running engine holds its liveness lock and gives it back when it stops', async () => {
    const h = await createHarness(tdb());
    harnesses.push(h);
    const run = h.engine.runUntil(Date.now() + 1_500);
    await sleep(700);
    expect(await workerIsAlive(rootDb(h), h.engine.workerId)).toBe(true);
    await run;
    expect(await workerIsAlive(rootDb(h), h.engine.workerId)).toBe(false);
  });

  it('R-LIVE-5: a platform post id of 300 characters is recorded', async () => {
    const long = (id: string) => platformId(`${id}-${'x'.repeat(300)}`);
    const wrapped: Connector = {
      ...sandboxConnector,
      async commit(ctx, part, settings, ref, key) {
        const o = await sandboxConnector.commit(ctx, part, settings as never, ref, key);
        return o.outcome === 'accepted' ? { ...o, platformId: long(o.platformId) } : o;
      },
    };
    const h = await createHarness(tdb(), { connectors: { sandbox: wrapped } });
    harnesses.push(h);
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'native_key' });
    const id = (await newPiece(h, owner, { text: 'long id', targets: [target(ch)], schedule: { mode: 'now' } })).deliveryIds[0] as string;
    for (let i = 0; i < 4; i++) {
      await h.engine.tick();
      await h.engine.drain();
    }
    const attempts = await attemptsOf(h, id);
    expect(attempts.map((a) => a.outcome)).toEqual(['accepted']);
    expect(attempts[0]?.platform_id?.length).toBeGreaterThan(300);
    expect((await partsOf(h, id))[0]?.platform_id).toBe(attempts[0]?.platform_id);
    expect(postsPerPart(h)).toEqual([1]);
  });
});
