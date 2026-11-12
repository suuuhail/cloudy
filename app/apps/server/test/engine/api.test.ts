/**
 * The pieces / deliveries / notifications / sandbox-feed API in-process (first-run.md §8), with the
 * engine running on the same fake clock. Covers server-side validation (422), the edit lock I7
 * (409 publishing_in_progress) and actions through the transition guard.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  channelCheckResponseSchema,
  createPieceResponseSchema,
  deliveryActionResponseSchema,
  deliveryDetailResponseSchema,
  listDeliveriesResponseSchema,
  listNotificationsResponseSchema,
  pieceDetailResponseSchema,
  problemDetailsSchema,
  sandboxFeedResponseSchema,
} from '@cloudclipp/shared';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, jsonInit, signUp, type TestApp } from '../helpers/fixtures';
import { createHarness, partKey, partsOf, runFor, sandboxChannel, step, type Harness } from './harness';

const tdb = useTestDatabase({ queues: true, workerMax: 8, appMax: 6 });
let h: Harness;
let ta: TestApp;
let cookie: string;
let workspaceId: string;
let channelId: string;
let lookupChannelId: string;

beforeAll(async () => {
  h = await createHarness(tdb());
  ta = createTestApp(h.t, { config: h.config, vault: h.vault, media: h.media, http: h.http, boss: h.boss, sandbox: h.platform, now: h.clock.now, log: h.log });
  cookie = await signUp(ta, { timezone: 'Europe/London' });
  const me = (await (await ta.app.request('/api/me', { headers: { cookie } })).json()) as { workspace: { id: string } };
  workspaceId = me.workspace.id;
  channelId = await sandboxChannel(h, workspaceId, { name: 'Sandbox A', idempotency: 'record_key' });
  lookupChannelId = await sandboxChannel(h, workspaceId, { name: 'Sandbox B', idempotency: 'lookup' });
});
afterAll(async () => {
  await h?.close();
});

const req = (method: string, path: string, body?: unknown) => ta.app.request(path, jsonInit(ta.deps, method, body, cookie));
const get = (path: string) => ta.app.request(path, { headers: { cookie } });

describe('pieces', () => {
  it('creates a piece with deliveries (201) and reads it back', async () => {
    const at = new Date(h.clock.t + 10 * 60_000).toISOString();
    const res = await req('POST', '/api/pieces', { doc: { type: 'doc' }, text: 'Hello API', targets: [{ channelId }], schedule: { mode: 'at', at } });
    expect(res.status).toBe(201);
    const body = createPieceResponseSchema.parse(await res.json());
    expect(body.results).toHaveLength(1);
    expect(body.results[0]?.ok).toBe(true);
    const detail = pieceDetailResponseSchema.parse(await (await get(`/api/pieces/${body.piece.id}`)).json());
    expect(detail.deliveries[0]?.state).toBe('scheduled');
    expect(detail.deliveries[0]?.allowedActions).toEqual(expect.arrayContaining(['publish_now', 'reschedule', 'cancel', 'unschedule']));
    expect(detail.variants[0]?.channelId).toBe(channelId);
  });

  it('refuses to schedule a blocking target (422 with results) but saves a draft', async () => {
    const long = 'x'.repeat(600);
    const res = await req('POST', '/api/pieces', { doc: {}, text: long, targets: [{ channelId }], schedule: { mode: 'now' } });
    expect(res.status).toBe(422);
    const p = problemDetailsSchema.parse(await res.json());
    expect(p.code).toBe('preflight_blocking');
    expect(JSON.stringify(p)).toMatch(/text\.root\.max/);

    const draft = await req('POST', '/api/pieces', { doc: {}, text: long, targets: [{ channelId }], schedule: { mode: 'draft' } });
    expect(draft.status).toBe(201);
    const body = createPieceResponseSchema.parse(await draft.json());
    expect(body.results[0]?.ok).toBe(false);
  });

  it('rejects unknown channels and settings that fail the connector schema', async () => {
    const res = await req('POST', '/api/pieces', { doc: {}, text: 'x', targets: [{ channelId: '00000000-0000-4000-8000-000000000000' }], schedule: { mode: 'now' } });
    expect(res.status).toBe(400);
    const bad = await req('POST', '/api/pieces', { doc: {}, text: 'x', targets: [{ channelId, settings: { thread: 'nope' } }], schedule: { mode: 'now' } });
    expect(bad.status).toBe(422);
  });

  it('edits a scheduled piece (content version bump) and refuses edits while publishing is in flight (I7)', async () => {
    const at = new Date(h.clock.t + 20 * 60_000).toISOString();
    const created = createPieceResponseSchema.parse(await (await req('POST', '/api/pieces', { doc: {}, text: 'before', targets: [{ channelId }], schedule: { mode: 'at', at } })).json());
    const patched = await req('PATCH', `/api/pieces/${created.piece.id}`, { expectedContentVersion: 1, text: 'after' });
    expect(patched.status).toBe(200);
    const detail = pieceDetailResponseSchema.parse(await patched.json());
    expect(detail.piece.contentVersion).toBe(2);
    expect(detail.piece.text).toBe('after');
    expect(detail.deliveries[0]?.contentVersion).toBe(2);
    const stale = await req('PATCH', `/api/pieces/${created.piece.id}`, { expectedContentVersion: 1, text: 'again' });
    expect(stale.status).toBe(409);

    // A delivery with an unknown attempt (lookup waits 60 s before reading): edits are refused.
    const inflight = createPieceResponseSchema.parse(await (await req('POST', '/api/pieces', { doc: {}, text: 'in flight', targets: [{ channelId: lookupChannelId }], schedule: { mode: 'now' } })).json());
    const deliveryId = inflight.results[0]?.deliveryId as string;
    const [part] = await partsOf(h, deliveryId);
    h.platform.injectFault({ partKey: partKey(part?.id as string) }, 'server_error_after_create');
    await step(h);
    const locked = await req('PATCH', `/api/pieces/${inflight.piece.id}`, { expectedContentVersion: 1, text: 'changed' });
    expect(locked.status).toBe(409);
    expect(problemDetailsSchema.parse(await locked.json()).code).toBe('publishing_in_progress');
    const resched = await req('POST', `/api/deliveries/${deliveryId}/actions`, { action: 'reschedule', at: new Date(h.clock.t + 3600_000).toISOString() });
    expect(resched.status).toBe(409);
    const d = deliveryDetailResponseSchema.parse(await (await get(`/api/deliveries/${deliveryId}`)).json());
    expect(d.delivery.inFlight).toBe(true);
    expect(d.attempts.map((a) => a.outcome)).toEqual(['unknown']);
    await runFor(h, 65_000);
    const after = deliveryDetailResponseSchema.parse(await (await get(`/api/deliveries/${deliveryId}`)).json());
    expect(after.delivery.state).toBe('published');
    expect(after.attempts.map((a) => a.outcome)).toEqual(['reconciled_found']);
  });
});

describe('deliveries', () => {
  it('lists with filters and serves the detail timeline', async () => {
    const created = createPieceResponseSchema.parse(await (await req('POST', '/api/pieces', { doc: {}, text: 'now please', targets: [{ channelId }], schedule: { mode: 'now' } })).json());
    const id = created.results[0]?.deliveryId as string;
    await step(h);
    const list = listDeliveriesResponseSchema.parse(await (await get(`/api/deliveries?state=published&channelId=${channelId}`)).json());
    expect(list.items.some((i) => i.id === id)).toBe(true);
    expect(list.items.every((i) => i.state === 'published')).toBe(true);
    const detail = deliveryDetailResponseSchema.parse(await (await get(`/api/deliveries/${id}`)).json());
    expect(detail.parts[0]?.state).toBe('live');
    expect(detail.attempts).toHaveLength(1);
    expect(detail.stateChanges.map((s) => s.toState)).toEqual(['draft', 'scheduled', 'preparing', 'ready', 'publishing', 'published']);
    expect(detail.delivery.permalink).toMatch(/^https:/);
    expect(detail.channel.id).toBe(channelId);
    const empty = listDeliveriesResponseSchema.parse(await (await get(`/api/deliveries?from=2000-01-01T00:00:00Z&to=2000-01-02T00:00:00Z`)).json());
    expect(empty.items).toEqual([]);
  });

  it('applies actions through the guard', async () => {
    const at = new Date(h.clock.t + 3 * 3600_000).toISOString();
    const created = createPieceResponseSchema.parse(await (await req('POST', '/api/pieces', { doc: {}, text: 'act on me', targets: [{ channelId }], schedule: { mode: 'at', at } })).json());
    const id = created.results[0]?.deliveryId as string;
    let r = deliveryActionResponseSchema.parse(await (await req('POST', `/api/deliveries/${id}/actions`, { action: 'unschedule' })).json());
    expect(r.delivery.state).toBe('draft');
    const bad = await req('POST', `/api/deliveries/${id}/actions`, { action: 'resume' });
    expect(bad.status).toBe(409);
    r = deliveryActionResponseSchema.parse(await (await req('POST', `/api/deliveries/${id}/actions`, { action: 'publish_now' })).json());
    expect(r.delivery.state).toBe('scheduled');
    await step(h);
    const published = deliveryDetailResponseSchema.parse(await (await get(`/api/deliveries/${id}`)).json());
    expect(published.delivery.state).toBe('published');
    const cancel = await req('POST', `/api/deliveries/${id}/actions`, { action: 'cancel' });
    expect(cancel.status).toBe(409);

    const other = createPieceResponseSchema.parse(await (await req('POST', '/api/pieces', { doc: {}, text: 'cancel me', targets: [{ channelId }], schedule: { mode: 'at', at } })).json());
    const oid = other.results[0]?.deliveryId as string;
    r = deliveryActionResponseSchema.parse(await (await req('POST', `/api/deliveries/${oid}/actions`, { action: 'cancel' })).json());
    expect(r.delivery.state).toBe('cancelled');
    expect(r.delivery.allowedActions).toEqual([]);
  });
});

describe('notifications and the sandbox feed', () => {
  it('projects events into notifications and marks them read', async () => {
    await step(h);
    const list = listNotificationsResponseSchema.parse(await (await get('/api/notifications')).json());
    expect(list.items.length).toBeGreaterThan(0);
    expect(list.unreadCount).toBeGreaterThan(0);
    expect(list.items.some((n) => n.title.startsWith('Published on Sandbox'))).toBe(true);
    const one = list.items[0]?.id as string;
    const r1 = (await (await req('POST', '/api/notifications/read', { ids: [one] })).json()) as { updated: number };
    expect(r1.updated).toBe(1);
    const r2 = (await (await req('POST', '/api/notifications/read', { all: true })).json()) as { updated: number };
    expect(r2.updated).toBe(list.unreadCount - 1);
    const after = listNotificationsResponseSchema.parse(await (await get('/api/notifications?unread=true')).json());
    expect(after.items).toEqual([]);
    expect(after.unreadCount).toBe(0);
  });

  it('serves this workspace’s Sandbox posts with per-part counters', async () => {
    const feed = sandboxFeedResponseSchema.parse(await (await get('/api/sandbox/feed')).json());
    expect(feed.posts.length).toBeGreaterThan(0);
    expect(feed.posts.every((p) => p.channelId === channelId || p.channelId === lookupChannelId)).toBe(true);
    expect(feed.posts.every((p) => p.postsForPartKey === 1)).toBe(true);
    expect(feed.counters.duplicatePartKeys).toBe(0);
    const only = sandboxFeedResponseSchema.parse(await (await get(`/api/sandbox/feed?channelId=${lookupChannelId}`)).json());
    expect(only.posts.every((p) => p.channelId === lookupChannelId)).toBe(true);
  });
});

describe('channels without a credential (Sandbox, connect: none)', () => {
  it('runs the health and quota check (POST /api/channels/:id/check)', async () => {
    const res = await req('POST', `/api/channels/${channelId}/check`);
    expect(res.status).toBe(200);
    const body = channelCheckResponseSchema.parse(await res.json());
    expect(body.probe.health).toBe('healthy');
    expect(body.probe.quota).not.toBeNull();
    expect(body.channel.health).toBe('healthy');
  });

  it('refuses a forced token refresh with 409 no_credential', async () => {
    const res = await req('POST', `/api/channels/${channelId}/refresh`);
    expect(res.status).toBe(409);
    expect(problemDetailsSchema.parse(await res.json()).code).toBe('no_credential');
  });
});
