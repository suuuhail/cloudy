/**
 * Taking back a post the platform holds for its time (engine.md §13.3, ADR 0014).
 *
 * With native scheduling the platform holds the post (part live) while the delivery waits in
 * `ready`. "Unschedule" and "cancel" only record a take-back request; the engine's take-back job
 * deletes the post on the platform (never one that is already public), then moves the delivery to
 * drafts or cancels it. A refused or unclear take-back leaves the post scheduled there, the person
 * is told, and the platform still publishes it at its time.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sandboxConnector } from '../../src/connectors/sandbox/index';
import type { Connector } from '../../src/connectors/sdk';
import { withWorkspaceOn } from '../../src/db/index';
import { applyDeliveryAction } from '../../src/engine/actions';
import type { ConnectorEngineExtras } from '../../src/engine/connector-extras';
import { engineCtx } from '../../src/engine/ctx';
import { loadBundle } from '../../src/engine/load';
import { ServiceError } from '../../src/engine/service';
import { deliverySummary } from '../../src/engine/views';
import { useTestDatabase } from '../helpers/db';
import { createHarness, deliveryRow, newPiece, ownerWorkspace, partKey, partsOf, runFor, sandboxChannel, stateTrail, step, target, type Harness } from './harness';

const MIN = 60_000;

/** The Sandbox with native scheduling, applied like YouTube's: only when the due time is 10+ min away. */
const nativeSandbox: Connector & ConnectorEngineExtras = {
  ...sandboxConnector,
  manifest: { ...sandboxConnector.manifest, capabilities: { ...sandboxConnector.manifest.capabilities, nativeSchedule: true }, prepareLeadSeconds: () => 600 },
  nativeScheduleApplies: (_part, _settings, when) => when.dueAt.getTime() - when.now.getTime() >= 10 * MIN,
} as Connector & ConnectorEngineExtras;

describe('engine: taking back a post the platform holds (engine.md §13.3)', () => {
  const tdb = useTestDatabase({ queues: true, workerMax: 8, appMax: 4 });
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness(tdb(), { connectors: { sandbox: nativeSandbox as Connector } });
  });
  afterAll(async () => {
    await h?.close();
  });

  async function act(ws: string, deliveryId: string, body: Parameters<typeof applyDeliveryAction>[4]) {
    return withWorkspaceOn(h.t.dbs.app, ws, (trx) => applyDeliveryAction(h.engine.core, trx, { workspaceId: ws }, deliveryId, body));
  }

  async function summary(ws: string, deliveryId: string) {
    const row = await deliveryRow(h, deliveryId);
    return withWorkspaceOn(h.t.dbs.app, ws, (trx) => deliverySummary(trx, ws, row, h.clock.now()));
  }

  async function takeBacks(deliveryId: string) {
    return h.t.dbs.owner.selectFrom('take_back').selectAll().where('delivery_id', '=', deliveryId).orderBy('dispatched_at').orderBy('created_at').execute();
  }

  async function eventsOf(deliveryId: string, type: string) {
    return h.t.dbs.owner.selectFrom('event').select(['type', 'payload']).where('subject_id', '=', deliveryId).where('type', '=', type).execute();
  }

  async function timers(deliveryId: string, kind: 'take_back' | 'verify') {
    return h.t.dbs.owner.selectFrom('engine_timer').select(['id']).where('delivery_id', '=', deliveryId).where('kind', '=', kind).execute();
  }

  /** A delivery the platform holds for its time: ready, platform_scheduled, part live; due in 9 min. */
  async function nativelyScheduled(text: string) {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'native_key' });
    const due = new Date(h.clock.t + 30 * MIN);
    const { deliveryIds } = await newPiece(h, owner, { text, targets: [target(ch)], schedule: { mode: 'at', at: due.toISOString() } });
    const id = deliveryIds[0] as string;
    await runFor(h, 21 * MIN, MIN);
    const d = await deliveryRow(h, id);
    expect(d.state).toBe('ready');
    expect(d.platform_scheduled).toBe(true);
    const [part] = await partsOf(h, id);
    const key = partKey(part?.id as string);
    const post = h.platform.posts().find((p) => p.partKey === key);
    expect(post?.publishAt).toBe(due.toISOString());
    return { ws: owner.workspaceId, due, id, key, post: post as NonNullable<typeof post> };
  }

  const onPlatform = (deliveryId: string) => h.platform.posts().filter((p) => p.postKey === deliveryId);

  it('unschedule deletes the scheduled post on the platform, then moves the delivery to drafts', async () => {
    const s = await nativelyScheduled('take back: unschedule');
    expect((await summary(s.ws, s.id)).allowedActions).toEqual(['cancel', 'unschedule']);

    const asked = await act(s.ws, s.id, { action: 'unschedule' });
    // Only requested: the action calls no platform.
    expect(asked.state).toBe('ready');
    expect(asked.state_reason).toMatch(/^Taking it back from Sandbox/);
    expect(onPlatform(s.id)).toHaveLength(1);
    expect((await summary(s.ws, s.id)).allowedActions).toEqual([]);
    // Asking again while it waits changes nothing.
    await act(s.ws, s.id, { action: 'cancel' });
    expect(await timers(s.id, 'take_back')).toHaveLength(1);

    await step(h);
    const d = await deliveryRow(h, s.id);
    expect(d.state).toBe('draft');
    expect(d.platform_scheduled).toBe(false);
    expect(d.state_reason).toMatch(/Moved back to drafts; the scheduled post was deleted from Sandbox/);
    expect(onPlatform(s.id)).toHaveLength(0);
    expect(h.platform.posts({ includeRemoved: true }).find((p) => p.id === s.post.id)?.removed).toBe(true);
    expect((await takeBacks(s.id)).map((t) => [t.outcome, t.then_state, t.platform_id])).toEqual([['taken_back', 'draft', s.post.id]]);
    expect((await partsOf(h, s.id)).map((p) => p.state)).toEqual(['replaced', 'pending']);
    expect(await eventsOf(s.id, 'delivery.taken_back')).toHaveLength(1);
    expect(await timers(s.id, 'take_back')).toHaveLength(0);
    expect(await timers(s.id, 'verify')).toHaveLength(0);
    expect((await summary(s.ws, s.id)).anyPartLive).toBe(false);

    // Past the due time and the verify read: nothing goes out and the draft stays a draft.
    await runFor(h, 15 * MIN, MIN);
    expect((await deliveryRow(h, s.id)).state).toBe('draft');
    expect(onPlatform(s.id)).toHaveLength(0);

    // Publishing the draft later makes a new post, once.
    await act(s.ws, s.id, { action: 'publish_now' });
    await runFor(h, 5 * MIN, 30_000);
    expect((await deliveryRow(h, s.id)).state).toBe('published');
    const live = onPlatform(s.id);
    expect(live).toHaveLength(1);
    expect(live[0]?.id).not.toBe(s.post.id);
    expect(h.platform.counters().duplicatePartKeys).toBe(0);
  });

  it('cancel deletes it too, and the delivery is cancelled', async () => {
    const s = await nativelyScheduled('take back: cancel');
    await act(s.ws, s.id, { action: 'cancel' });
    expect((await deliveryRow(h, s.id)).state).toBe('ready');
    await step(h);
    const d = await deliveryRow(h, s.id);
    expect(d.state).toBe('cancelled');
    expect(d.platform_scheduled).toBe(false);
    expect(onPlatform(s.id)).toHaveLength(0);
    expect((await takeBacks(s.id)).map((t) => [t.outcome, t.then_state])).toEqual([['taken_back', 'cancelled']]);
    expect(await stateTrail(h, s.id)).toContain('ready>cancelled');
    await runFor(h, 15 * MIN, MIN);
    expect((await deliveryRow(h, s.id)).state).toBe('cancelled');
    expect(onPlatform(s.id)).toHaveLength(0);
  });

  it('a refused delete leaves it scheduled on the platform, tells the person, and it publishes at its time', async () => {
    const s = await nativelyScheduled('take back: refused');
    h.platform.injectDeleteFault(s.post.id, 'forbidden');
    await act(s.ws, s.id, { action: 'unschedule' });
    await step(h);
    const d = await deliveryRow(h, s.id);
    expect(d.state).toBe('ready');
    expect(d.platform_scheduled).toBe(true);
    expect(d.state_reason).toMatch(/^Could not take it back from Sandbox: .* It stays scheduled on Sandbox and publishes at /);
    expect((await takeBacks(s.id)).map((t) => [t.outcome, t.error_kind])).toEqual([['not_taken_back', 'permission_missing']]);
    const told = await eventsOf(s.id, 'delivery.take_back_failed');
    expect(told).toHaveLength(1);
    expect(told[0]?.payload).toMatchObject({ deliveryId: s.id, errorKind: 'permission_missing', dueAt: s.due.toISOString() });
    // The verify read still settles it, and the buttons come back so the person can try again.
    expect(await timers(s.id, 'verify')).toHaveLength(1);
    expect((await summary(s.ws, s.id)).allowedActions).toEqual(['cancel', 'unschedule']);
    expect(onPlatform(s.id)).toHaveLength(1);

    await runFor(h, 15 * MIN, MIN);
    expect((await deliveryRow(h, s.id)).state).toBe('published');
    expect(onPlatform(s.id)).toHaveLength(1);
  });

  it('an unclear delete is settled by reading again: gone is taken back, still there is not', async () => {
    const gone = await nativelyScheduled('take back: error after delete');
    h.platform.injectDeleteFault(gone.post.id, 'error_after');
    await act(gone.ws, gone.id, { action: 'unschedule' });
    await step(h);
    expect((await deliveryRow(h, gone.id)).state).toBe('draft');
    expect((await takeBacks(gone.id)).map((t) => t.outcome)).toEqual(['taken_back']);

    const still = await nativelyScheduled('take back: error before delete');
    h.platform.injectDeleteFault(still.post.id, 'error_before');
    await act(still.ws, still.id, { action: 'cancel' });
    await step(h);
    const d = await deliveryRow(h, still.id);
    expect(d.state).toBe('ready');
    expect(d.platform_scheduled).toBe(true);
    expect((await takeBacks(still.id)).map((t) => [t.outcome, t.error_kind])).toEqual([['not_taken_back', 'transient']]);
    expect(onPlatform(still.id)).toHaveLength(1);
  });

  it('is refused within 5 minutes of the due time, and the job gives up within 2 minutes', async () => {
    const late = await nativelyScheduled('take back: too late to ask');
    h.clock.advance(5 * MIN); // due in 4 min
    expect((await summary(late.ws, late.id)).allowedActions).toEqual([]);
    const err = await act(late.ws, late.id, { action: 'unschedule' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceError);
    expect((err as ServiceError).code).toBe('too_late_to_take_back');
    expect(await timers(late.id, 'take_back')).toHaveLength(0);

    const slow = await nativelyScheduled('take back: job too late');
    h.clock.advance(3 * MIN); // due in 6 min: the request is accepted
    await act(slow.ws, slow.id, { action: 'unschedule' });
    h.clock.advance(4.5 * 60_000); // the job runs 1.5 min before due
    await step(h);
    const d = await deliveryRow(h, slow.id);
    expect(d.state).toBe('ready');
    expect(d.state_reason).toMatch(/too close to the post time/);
    expect(await takeBacks(slow.id)).toHaveLength(0);
    expect(await eventsOf(slow.id, 'delivery.take_back_failed')).toHaveLength(1);
    expect(onPlatform(slow.id)).toHaveLength(1);
    await runFor(h, 10 * MIN, MIN);
    expect((await deliveryRow(h, slow.id)).state).toBe('published');
  });

  it('a take-back left open by a dead worker is marked unknown, and the next try takes it back', async () => {
    const s = await nativelyScheduled('take back: dead worker');
    const [part] = await partsOf(h, s.id);
    await h.t.dbs.owner
      .insertInto('take_back')
      .values({ workspace_id: s.ws, delivery_id: s.id, part_id: part?.id as string, platform_id: s.post.id, then_state: 'draft', dispatched_at: h.clock.now(), deadline_at: new Date(h.clock.t + MIN) })
      .execute();
    await act(s.ws, s.id, { action: 'unschedule' });
    await step(h);
    expect((await deliveryRow(h, s.id)).state).toBe('draft');
    expect((await takeBacks(s.id)).map((t) => t.outcome).sort()).toEqual(['taken_back', 'unknown']);
    expect(onPlatform(s.id)).toHaveLength(0);
  });

  it('a post that is already live on the platform is never deleted', async () => {
    const s = await nativelyScheduled('take back: already live');
    h.clock.set(new Date(s.due.getTime() + 30_000)); // the platform has published it
    const b = await loadBundle(h.engine.core, s.ws, s.id);
    if (!b) throw new Error('no bundle');
    const { ctx } = await engineCtx(h.engine.core, b, 30_000, h.log);
    const deletesBefore = h.platform.counters().requestsByEndpoint['DELETE /v1/posts/:id'] ?? 0;
    expect(await nativeSandbox.takeBack?.(ctx, s.post.id)).toMatchObject({ status: 'already_public' });
    expect(h.platform.counters().requestsByEndpoint['DELETE /v1/posts/:id'] ?? 0).toBe(deletesBefore);
    expect(onPlatform(s.id)).toHaveLength(1);
  });
});
