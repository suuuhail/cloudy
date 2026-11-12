/**
 * Engine integration (first-run.md §13.3): schedule -> prepare -> commit -> published on the
 * Sandbox, verification, lateness -> missed (I11), threads with delay_after_prev, partial publish
 * with resume / skip, rate limits, auth failure -> paused -> reconnect, blocked re-checks.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withWorkspaceOn } from '../../src/db/index';
import { applyDeliveryAction } from '../../src/engine/actions';
import { useTestDatabase } from '../helpers/db';
import {
  attemptsOf,
  createHarness,
  deliveryRow,
  newPiece,
  ownerWorkspace,
  partKey,
  partsOf,
  runFor,
  sandboxChannel,
  stateTrail,
  step,
  target,
  type Harness,
} from './harness';

const tdb = useTestDatabase({ queues: true, workerMax: 8, appMax: 4 });
let h: Harness;

beforeAll(async () => {
  h = await createHarness(tdb());
});
afterAll(async () => {
  await h?.close();
});

async function act(ws: string, deliveryId: string, body: Parameters<typeof applyDeliveryAction>[4]) {
  return withWorkspaceOn(h.t.dbs.app, ws, (trx) => applyDeliveryAction(h.engine.core, trx, { workspaceId: ws }, deliveryId, body));
}

describe('publishing on the Sandbox', () => {
  it('moves scheduled -> preparing -> ready -> publishing -> published, then verifies', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'native_key' });
    const due = new Date(h.clock.t + 2 * 60_000);
    const { deliveryIds } = await newPiece(h, owner, { targets: [target(ch)], schedule: { mode: 'at', at: due.toISOString() } });
    const id = deliveryIds[0] as string;
    expect((await deliveryRow(h, id)).state).toBe('scheduled');

    await step(h);
    expect((await deliveryRow(h, id)).state).toBe('scheduled');

    await runFor(h, 2 * 60_000);
    const d = await deliveryRow(h, id);
    expect(d.state).toBe('published');
    expect(d.state_reason).toBeTruthy();
    expect(await stateTrail(h, id)).toEqual(['∅>draft', 'draft>scheduled', 'scheduled>preparing', 'preparing>ready', 'ready>publishing', 'publishing>published']);
    const attempts = await attemptsOf(h, id);
    expect(attempts.map((a) => a.outcome)).toEqual(['accepted']);
    expect(attempts[0]?.platform_id).toBeTruthy();
    const [part] = await partsOf(h, id);
    expect(part?.permalink).toMatch(/^https:\/\/sandbox\.invalid\/p\//);
    expect(h.platform.counters().postsByPartKey[partKey(part?.id as string)]).toBe(1);
    expect(d.verification).toBe('pending');

    await runFor(h, 3 * 60_000);
    expect((await deliveryRow(h, id)).verification).toBe('verified');

    const notes = await h.t.dbs.owner.selectFrom('notification').selectAll().where('workspace_id', '=', owner.workspaceId).execute();
    expect(notes.some((n) => n.level === 'success' && n.title.startsWith('Published'))).toBe(true);
  });

  it('marks a post missed after an outage longer than its lateness and never sends it (I11)', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId);
    const due = new Date(h.clock.t + 5 * 60_000);
    const { deliveryIds } = await newPiece(h, owner, { targets: [target(ch)], schedule: { mode: 'at', at: due.toISOString() } });
    const id = deliveryIds[0] as string;
    await step(h);
    // Server down from now until 70 minutes after the due time.
    h.clock.set(new Date(due.getTime() + 70 * 60_000));
    await step(h, { sweep: true });
    const d = await deliveryRow(h, id);
    expect(d.state).toBe('missed');
    expect(d.state_reason).toMatch(/Missed/);
    expect(await attemptsOf(h, id)).toEqual([]);
    const [part] = await partsOf(h, id);
    expect(h.platform.counters().postsByPartKey[partKey(part?.id as string)] ?? 0).toBe(0);
    const notes = await h.t.dbs.owner.selectFrom('notification').selectAll().where('workspace_id', '=', owner.workspaceId).execute();
    expect(notes.filter((n) => n.title.startsWith('Post missed'))).toHaveLength(1);

    // The person may still publish it now.
    await act(owner.workspaceId, id, { action: 'publish_now' });
    await step(h);
    expect((await deliveryRow(h, id)).state).toBe('published');
  });

  it('publishes a thread part by part, honouring delay_after_prev', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'record_key' });
    const settings = { thread: [{ text: 'second', delayAfterPrevSeconds: 60 }], firstComment: 'a comment' };
    const { deliveryIds } = await newPiece(h, owner, { text: 'first', targets: [target(ch, settings)], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    await step(h);
    let d = await deliveryRow(h, id);
    expect(d.state).toBe('publishing');
    expect(d.retry_at).not.toBeNull();
    await runFor(h, 65_000);
    d = await deliveryRow(h, id);
    expect(d.state).toBe('published');
    const parts = await partsOf(h, id);
    expect(parts.map((p) => p.kind)).toEqual(['root', 'reply', 'comment']);
    expect(parts.every((p) => p.state === 'live' && p.platform_id)).toBe(true);
    const p1 = parts[0];
    const p2 = parts[1];
    expect((p2?.accepted_at?.getTime() ?? 0) - (p1?.accepted_at?.getTime() ?? 0)).toBeGreaterThanOrEqual(60_000);
    const all = h.platform.posts().filter((p) => parts.some((x) => partKey(x.id) === p.partKey));
    expect(all).toHaveLength(3);
    expect(all.find((p) => p.kind === 'reply')?.parentId).toBe(p1?.platform_id);
  });

  it('ends partially_published when a later part fails, then resumes', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId);
    const { deliveryIds } = await newPiece(h, owner, { text: 'root', targets: [target(ch, { thread: [{ text: 'reply', delayAfterPrevSeconds: 0 }] })], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    const parts = await partsOf(h, id);
    h.platform.injectFault({ partKey: partKey(parts[1]?.id as string) }, 'reject_validation');
    await step(h);
    let d = await deliveryRow(h, id);
    expect(d.state).toBe('partially_published');
    expect((await partsOf(h, id)).map((p) => p.state)).toEqual(['live', 'failed']);

    await act(owner.workspaceId, id, { action: 'resume' });
    await step(h);
    d = await deliveryRow(h, id);
    expect(d.state).toBe('published');
    expect(h.platform.counters().postsByPartKey[partKey(parts[1]?.id as string)]).toBe(1);
    expect(h.platform.counters().postsByPartKey[partKey(parts[0]?.id as string)]).toBe(1);
  });

  it('skip_remaining publishes what is live', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId);
    const { deliveryIds } = await newPiece(h, owner, { text: 'root', targets: [target(ch, { thread: [{ text: 'reply', delayAfterPrevSeconds: 0 }] })], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    const parts = await partsOf(h, id);
    h.platform.injectFault({ partKey: partKey(parts[1]?.id as string) }, 'reject_policy');
    await step(h);
    expect((await deliveryRow(h, id)).state).toBe('partially_published');
    await act(owner.workspaceId, id, { action: 'skip_remaining' });
    expect((await deliveryRow(h, id)).state).toBe('published');
    expect((await partsOf(h, id)).map((p) => p.state)).toEqual(['live', 'skipped']);
  });

  it('waits out a rate limit in retry_wait without spending the retry budget', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId);
    const { deliveryIds } = await newPiece(h, owner, { targets: [target(ch)], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    const [part] = await partsOf(h, id);
    h.platform.injectFault({ partKey: partKey(part?.id as string) }, 'rate_limit');
    await step(h);
    let d = await deliveryRow(h, id);
    expect(d.state).toBe('retry_wait');
    expect(d.retry_at?.getTime()).toBe(h.clock.t + 30_000);
    const bucket = await h.t.dbs.owner.selectFrom('rate_bucket').selectAll().where('scope_key', '=', `chan:${ch}:publish`).executeTakeFirstOrThrow();
    expect(bucket.blocked_until?.getTime()).toBe(h.clock.t + 30_000);
    await runFor(h, 30_000);
    d = await deliveryRow(h, id);
    expect(d.state).toBe('published');
    expect((await attemptsOf(h, id)).map((a) => `${a.outcome}:${a.error_kind ?? ''}`)).toEqual(['rejected:rate_limited', 'accepted:']);
  });

  it('retries transient failures with backoff and gives up after the budget', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'container' });
    const { deliveryIds } = await newPiece(h, owner, { targets: [target(ch)], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    const [part] = await partsOf(h, id);
    // Five "5xx before create" answers: each is unknown -> reconcile (container FINISHED) -> absent.
    h.platform.injectFault({ partKey: partKey(part?.id as string) }, 'server_error_before_create', 5);
    await runFor(h, 3 * 3600_000, 30_000);
    const d = await deliveryRow(h, id);
    expect(d.state).toBe('failed');
    const attempts = await attemptsOf(h, id);
    expect(attempts).toHaveLength(5);
    expect(attempts.every((a) => a.outcome === 'reconciled_absent')).toBe(true);
    expect(h.platform.counters().postsByPartKey[partKey(part?.id as string)] ?? 0).toBe(0);
  });

  it('pauses on an auth failure that refresh cannot fix, and resumes after a reconnect', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { token: 'revoked-token' });
    const { deliveryIds } = await newPiece(h, owner, { targets: [target(ch)], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    await step(h);
    let d = await deliveryRow(h, id);
    expect(d.state).toBe('paused');
    const channel = await h.t.dbs.owner.selectFrom('channel').selectAll().where('id', '=', ch).executeTakeFirstOrThrow();
    expect(channel.health).toBe('needs_reconnect');
    expect((await attemptsOf(h, id)).map((a) => a.error_kind)).toEqual(['auth_expired', 'auth_expired']);

    // Reconnect: a new credential and a healthy channel.
    const { insertCredential } = await import('../../src/vault/credentials');
    const cred = await insertCredential(h.t.dbs.owner, h.vault, { workspaceId: owner.workspaceId, ownerKind: 'channel', ownerId: ch, kind: 'token', secret: { accessToken: 'good-token' } });
    await h.t.dbs.owner.updateTable('channel').set({ credential_id: cred, health: 'healthy', health_reason: null }).where('id', '=', ch).execute();
    await step(h);
    d = await deliveryRow(h, id);
    expect(d.state).toBe('published');
    expect(await stateTrail(h, id)).toContain('paused>ready');
  });

  it('blocks a delivery whose channel needs reconnecting, then re-checks once it is fixed', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId);
    await h.t.dbs.owner.updateTable('channel').set({ health: 'needs_reconnect', health_reason: 'test' }).where('id', '=', ch).execute();
    const { deliveryIds } = await newPiece(h, owner, { targets: [target(ch)], schedule: { mode: 'at', at: new Date(h.clock.t + 10 * 60_000).toISOString() } });
    const id = deliveryIds[0] as string;
    await runFor(h, 10 * 60_000, 60_000);
    let d = await deliveryRow(h, id);
    expect(d.state).toBe('blocked');
    expect(d.state_reason).toMatch(/Reconnect/);
    await h.t.dbs.owner.updateTable('channel').set({ health: 'healthy', health_reason: null }).where('id', '=', ch).execute();
    await runFor(h, 5 * 60_000, 60_000);
    d = await deliveryRow(h, id);
    expect(d.state).toBe('published');
    expect(await stateTrail(h, id)).toEqual(expect.arrayContaining(['preparing>blocked', 'blocked>scheduled']));
  });

  it('cancel during publishing stops after the current part', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId);
    const { deliveryIds } = await newPiece(h, owner, { text: 'root', targets: [target(ch, { thread: [{ text: 'later', delayAfterPrevSeconds: 600 }] })], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    await step(h);
    expect((await deliveryRow(h, id)).state).toBe('publishing');
    await act(owner.workspaceId, id, { action: 'cancel' });
    await step(h);
    const d = await deliveryRow(h, id);
    expect(d.state).toBe('partially_published');
    expect((await partsOf(h, id)).map((p) => p.state)).toEqual(['live', 'skipped']);
  });

  it('a stale dispatching attempt (crash after insert) becomes unknown and is reconciled', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'record_key' });
    const { deliveryIds } = await newPiece(h, owner, { targets: [target(ch)], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    const { EngineCrash } = await import('../../src/engine/hooks');
    h.engine.core.opts.hooks = {
      killPoint(point) {
        if (point === 'after_send') throw new EngineCrash(point);
      },
    };
    await step(h);
    h.engine.core.opts.hooks = {};
    let attempts = await attemptsOf(h, id);
    expect(attempts.map((a) => a.outcome)).toEqual(['dispatching']);
    // The post exists on the platform; the sweeper notices the stale attempt after 2 x deadline.
    await runFor(h, 35_000, 5_000, 30_000);
    attempts = await attemptsOf(h, id);
    expect(attempts.map((a) => a.outcome)).toEqual(['reconciled_found']);
    expect((await deliveryRow(h, id)).state).toBe('published');
    const [part] = await partsOf(h, id);
    expect(h.platform.counters().postsByPartKey[partKey(part?.id as string)]).toBe(1);
  });
});
