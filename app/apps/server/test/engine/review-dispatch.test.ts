/**
 * Regression tests from the M1 review: dispatch, fairness and concurrency caps (engine.md §6, I8).
 *
 *  R-HOL-1   claimCommits takes `claimBatch * 2` candidates BEFORE applying the per-channel cap. One
 *            channel with a backlog of >= 200 due deliveries fills the whole candidate list, so a due
 *            delivery on another, idle channel of the same workspace is not claimed for minutes
 *            (I8: "no delivery stays in ready more than 60 s past its due time without being claimed").
 *            The tick cadence here is production's: one dispatcher tick per 5 s, every queued job run.
 *  R-CAP-1   a native-scheduling commit runs inside a PREPARE job. claimPrepares has no channel commit
 *            cap and prepare/commit are separate queues, so a native commit is sent on a channel while
 *            another commit on the same channel is still in flight (§6: at most 1 running commit per
 *            channel).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sandboxConnector } from '../../src/connectors/sandbox/index';
import type { Connector } from '../../src/connectors/sdk';
import type { ConnectorEngineExtras } from '../../src/engine/connector-extras';
import { QUEUE_NAMES } from '../../src/engine/queues';
import { useTestDatabase } from '../helpers/db';
import { createHarness, deliveryRow, newPiece, ownerWorkspace, sandboxChannel, target, type Harness } from '../engine/harness';

describe('review: head-of-line blocking across channels', () => {
  const tdb = useTestDatabase({ workerMax: 8, appMax: 4 });
  let h: Harness;
  beforeAll(async () => {
    // Default engine options (claimBatch 100 -> 200 commit candidates per tick).
    h = await createHarness(tdb(), { platform: { profileRates: { reliable: {} } } });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('R-HOL-1: a due delivery on an idle channel is claimed within 60 s even when another channel has a large backlog', async () => {
    const owner = await ownerWorkspace(h.t);
    const busy = await sandboxChannel(h, owner.workspaceId, { idempotency: 'native_key', name: 'Busy' });
    const idle = await sandboxChannel(h, owner.workspaceId, { idempotency: 'native_key', name: 'Idle' });
    const T0 = h.clock.t;
    const dueBusy = new Date(T0 + 2 * 60_000);
    const dueIdle = new Date(T0 + 2 * 60_000 + 1_000);
    const BACKLOG = 240;
    for (let i = 0; i < BACKLOG; i++) {
      await newPiece(h, owner, { text: `busy ${i}`, targets: [target(busy)], schedule: { mode: 'at', at: dueBusy.toISOString() } });
    }
    const { deliveryIds } = await newPiece(h, owner, { text: 'idle channel post', targets: [target(idle)], schedule: { mode: 'at', at: dueIdle.toISOString() } });
    const idleId = deliveryIds[0] as string;

    // Production cadence: one tick every 5 s, then every queued job runs (fast platform).
    h.clock.set(new Date(dueIdle.getTime() + 1_000));
    let claimedAt: number | null = null;
    for (let i = 0; i < 60 && claimedAt === null; i++) {
      await h.engine.tick();
      await h.engine.drain({ max: 5_000 });
      const d = await deliveryRow(h, idleId);
      if (d.state !== 'scheduled' && d.state !== 'preparing' && d.state !== 'ready') claimedAt = h.clock.t;
      else h.clock.advance(5_000);
    }
    const busyLeft = await h.t.dbs.owner.selectFrom('delivery').select((eb) => eb.fn.countAll<number>().as('n')).where('channel_id', '=', busy).where('state', '=', 'ready').executeTakeFirstOrThrow();
    const delaySeconds = claimedAt === null ? null : Math.round((claimedAt - dueIdle.getTime()) / 1000);
    console.info('R-HOL-1', JSON.stringify({ backlogOnBusyChannel: BACKLOG, idleChannelClaimDelaySeconds: delaySeconds, busyStillReadyWhenMeasured: Number(busyLeft.n) }));
    expect(claimedAt, 'idle-channel delivery never claimed within 5 minutes').not.toBeNull();
    expect(delaySeconds as number, 'I8: claimed more than 60 s after due while its channel was idle').toBeLessThanOrEqual(60);
    // 241 pieces and their jobs: about 25 s on a quiet MariaDB, several times that on a busy one.
    // The limit is on the test's own run time only; the 60 s above is measured on the fake clock.
  }, 600_000);
});

describe('review: native commit vs per-channel commit cap', () => {
  const tdb = useTestDatabase({ workerMax: 8, appMax: 4 });
  let h: Harness;
  let inflight = 0;
  let maxInflight = 0;
  let gate: Promise<void> | null = null;
  let release: () => void = () => undefined;
  const enter = () => {
    inflight++;
    maxInflight = Math.max(maxInflight, inflight);
  };
  const tracked: Connector & ConnectorEngineExtras = {
    ...sandboxConnector,
    manifest: { ...sandboxConnector.manifest, capabilities: { ...sandboxConnector.manifest.capabilities, nativeSchedule: true }, prepareLeadSeconds: () => 600 },
    nativeScheduleApplies: () => true,
    async commit(ctx, part, settings, ref, key) {
      enter();
      try {
        if (gate) await gate;
        return await sandboxConnector.commit(ctx, part, settings as Parameters<typeof sandboxConnector.commit>[2], ref, key);
      } finally {
        inflight--;
      }
    },
    async nativeSchedule(ctx, part, settings, ref, due, key) {
      enter();
      try {
        return await (sandboxConnector.nativeSchedule as NonNullable<Connector['nativeSchedule']>)(ctx, part, settings, ref, due, key);
      } finally {
        inflight--;
      }
    },
  } as Connector & ConnectorEngineExtras;

  beforeAll(async () => {
    // A's commit is held open on purpose while two ticks and two drains run. The commit deadline is
    // wall-clock time, so the harness's 500 ms would make this a race against the database's speed
    // (a slow run ended A as an unknown outcome instead of published). 60 s keeps the gate inside it.
    h = await createHarness(tdb(), { connectors: { sandbox: tracked as Connector }, engine: { deadlines: { textCreateMs: 60_000 } } });
  });
  afterAll(async () => {
    release();
    await h?.close();
  });

  it('R-CAP-1: at most one commit runs per channel, native-scheduling commits included', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'native_key' });
    const T0 = h.clock.t;
    // B: natively scheduled (prepare at due - 10 min = T0 + 20 min).
    const dueB = new Date(T0 + 30 * 60_000);
    const b = await newPiece(h, owner, { text: 'native B', targets: [target(ch)], schedule: { mode: 'at', at: dueB.toISOString() } });
    const bId = b.deliveryIds[0] as string;

    // A: published right before B's prepare time; its commit is slow (a long upload).
    h.clock.set(new Date(T0 + 20 * 60_000 - 5_000));
    const a = await newPiece(h, owner, { text: 'slow A', targets: [target(ch)], schedule: { mode: 'now' } });
    const aId = a.deliveryIds[0] as string;
    await h.engine.tick();
    await h.engine.drain({ queues: [QUEUE_NAMES.prepare] });
    expect((await deliveryRow(h, aId)).state).toBe('ready');
    await h.engine.tick(); // claims A's commit
    expect((await deliveryRow(h, aId)).state).toBe('publishing');

    gate = new Promise<void>((r) => {
      release = r;
    });
    const runningA = h.engine.drain({ queues: [QUEUE_NAMES.commit] });
    for (let i = 0; i < 200 && inflight === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(inflight, 'A is being committed').toBe(1);

    // B's prepare time arrives while A's commit is still running on the same channel.
    h.clock.set(new Date(T0 + 20 * 60_000 + 1_000));
    await h.engine.tick();
    await h.engine.drain({ queues: [QUEUE_NAMES.prepare] });
    // The prepare job prepared B and handed it over for a commit-phase job; the channel is busy, so
    // the dispatcher does not claim it yet and nothing irreversible is sent for B.
    await h.engine.tick();
    await h.engine.drain({ queues: [QUEUE_NAMES.commit] });
    const dB = await deliveryRow(h, bId);
    const bAttemptsWhileBusy = await h.t.dbs.owner.selectFrom('attempt').innerJoin('part', 'part.id', 'attempt.part_id').select('attempt.id').where('part.delivery_id', '=', bId).execute();
    release();
    await runningA;
    expect((await deliveryRow(h, aId)).state).toBe('published');
    // A's commit is done: B's native-scheduling commit runs now, as a commit job on the free channel.
    for (let i = 0; i < 3; i++) {
      await h.engine.tick();
      await h.engine.drain();
    }
    const dB2 = await deliveryRow(h, bId);
    console.info('R-CAP-1', JSON.stringify({ maxConcurrentCommitsOnChannel: maxInflight, bStateWhileBusy: dB.state, bAttemptsWhileBusy: bAttemptsWhileBusy.length, bState: dB2.state, bPlatformScheduled: dB2.platform_scheduled }));
    expect(maxInflight, 'two irreversible calls in flight on one channel').toBeLessThanOrEqual(1);
    expect(dB.state).toBe('preparing');
    expect(bAttemptsWhileBusy).toHaveLength(0);
    expect({ state: dB2.state, platform_scheduled: dB2.platform_scheduled }).toEqual({ state: 'ready', platform_scheduled: true });
  });
});
