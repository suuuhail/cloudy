/**
 * What a guest of the demo can reach (ADR 0023 §4). The rule is "only what the endpoint table
 * lists": this walks every endpoint in it as a guest, and tries to get at other people's posts.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPath,
  endpoints,
  GUEST_DELIVERY_ACTIONS,
  GUEST_MESSAGES,
  listChannelsResponseSchema,
  listConnectorsResponseSchema,
  listDeliveriesResponseSchema,
  listNotificationsResponseSchema,
  pieceDetailResponseSchema,
  problemDetailsSchema,
  RAW_ENDPOINTS,
  sandboxFeedResponseSchema,
  type EndpointDef,
} from '@cloudclipp/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { guestMayUse, keyScopeFor } from '../../src/api/middleware';
import { TENANT_TABLES } from '../../src/db/types';
import { projectPendingEvents } from '../../src/events/projector';
import { useTestDatabase } from '../helpers/db';
import { jsonInit, signUp, type TestApp } from '../helpers/fixtures';
import { guestApp, publish, startGuest, type TestGuest } from '../helpers/guests';
import { published } from '../helpers/publisher';

/**
 * Everything a guest may use, by its name in the endpoint table. Adding `guest: true` to an endpoint
 * fails this test until the name is added here too: opening a door to strangers takes two edits.
 */
const GUESTS_MAY_USE = [
  'getMe',
  'listConnectors',
  'listChannels',
  'createPiece',
  'getPiece',
  'patchPiece',
  'deletePiece',
  'listDeliveries',
  'getDelivery',
  'deliveryAction',
  'listNotifications',
  'markNotificationsRead',
  'sandboxFeed',
];

const tdb = useTestDatabase();
const owner = () => tdb().dbs.owner;
let dataDir: string;
let ta: TestApp;
let ownerCookie: string;
let ann: TestGuest;
let bob: TestGuest;

const send = (cookie: string | undefined, method: string, path: string, body?: unknown) => Promise.resolve(ta.app.request(path, jsonInit(ta.deps, method, body, cookie)));
const codeOf = async (res: Response) => problemDetailsSchema.parse(await res.json()).code;

interface Post {
  pieceId: string;
  deliveryId: string;
}

async function channelOf(guest: TestGuest, name = 'Demo: reliable'): Promise<string> {
  const { items } = listChannelsResponseSchema.parse(await (await send(guest.cookie, 'GET', '/api/channels')).json());
  return items.find((c) => c.displayName === name)?.id as string;
}

async function makePost(cookie: string, channelId: string, text: string, mode: 'now' | 'draft' = 'draft'): Promise<Post> {
  const res = await send(cookie, 'POST', '/api/pieces', { text, targets: [{ channelId }], schedule: { mode } });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { piece: { id: string }; results: { deliveryId: string }[] };
  return { pieceId: body.piece.id, deliveryId: body.results[0]?.deliveryId as string };
}

/** Every row of the install, table by table, to show that refused requests changed nothing. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of [...TENANT_TABLES, 'workspace', 'user', 'account', 'session', 'user_status', 'invite', 'platform_app', 'guest', 'install_owner'] as const) {
    out[table] = JSON.stringify(await owner().selectFrom(table).selectAll().execute());
  }
  return out;
}

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'cc-guest-access-'));
  ta = guestApp(tdb(), { env: { DATA_DIR: dataDir } });
  ownerCookie = await signUp(ta);
  ann = await startGuest(ta);
  bob = await startGuest(ta);
});
afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe('every endpoint, as a guest', () => {
  const params = { id: randomUUID(), platform: 'youtube', token: 'x' };

  it.each(Object.entries(endpoints as Record<string, EndpointDef>))('%s', async (name, e) => {
    const path = buildPath(e.path, params);
    const res = await send(ann.cookie, e.method, path, e.method === 'GET' ? undefined : {});
    if (e.public) {
      // Open to anyone, signed in or not: nothing changes for a guest.
      expect(res.status).toBe((await send(undefined, e.method, path, e.method === 'GET' ? undefined : {})).status);
    } else if (GUESTS_MAY_USE.includes(name)) {
      expect(e.guest).toBe(true);
      // Reached: the made-up id or the empty body is what it may complain about.
      expect([200, 400, 404]).toContain(res.status);
    } else {
      expect(e.guest).toBeUndefined();
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe('guest_not_allowed');
    }
  });

  it('lists the same names here and in the table', () => {
    const marked = Object.entries(endpoints as Record<string, EndpointDef>).filter(([, e]) => e.guest).map(([name]) => name);
    expect(marked.sort()).toEqual([...GUESTS_MAY_USE].sort());
  });

  it('uploads, sign-ins to platforms and file previews are closed too', async () => {
    for (const [name, e] of Object.entries(RAW_ENDPOINTS)) {
      if (!e.path.startsWith('/api/') || name === 'auth') continue;
      const res = await send(ann.cookie, e.method, buildPath(e.path, params));
      expect([name, res.status, await codeOf(res)]).toEqual([name, 403, 'guest_not_allowed']);
    }
  });

  it('refuses what the table does not name: other methods, other spellings, addresses that do not exist', async () => {
    const id = randomUUID();
    for (const [method, path] of [
      ['PUT', '/api/me'],
      ['DELETE', '/api/me'],
      ['PUT', `/api/pieces/${id}`],
      ['DELETE', `/api/deliveries/${id}`],
      ['POST', '/api/channels'],
      ['PATCH', `/api/channels/${id}`],
      ['GET', '/api/pieces'],
      ['GET', '/api/pieces/'],
      ['GET', `/api/pieces/${id}/campaign`],
      ['GET', '/api//media'],
      ['GET', '/api/media/'],
      ['GET', '/api/Media'],
      ['GET', '/api/me/../media'],
      ['GET', '/api/%6dedia'],
      ['GET', '/api/sandbox/feed/../../media'],
      ['GET', '/api/something-new'],
      ['POST', '/api/something-new'],
    ]) {
      const res = await send(ann.cookie, method as string, path as string, method === 'GET' ? undefined : {});
      expect([method, path, res.status]).toEqual([method, path, 403]);
    }
    expect((await ta.app.request('/api/media', { method: 'HEAD', headers: { cookie: ann.cookie } })).status).toBe(403);
  });

  it('judges a fixed address by its own entry, never by one with a parameter', () => {
    // `PUT /api/media/settings` next to `/api/media/:id`, for keys and guests alike.
    expect(keyScopeFor('GET', '/api/media/abc')).toBe('read');
    expect(keyScopeFor('PUT', '/api/media/settings')).toBeUndefined();
    for (const e of Object.values(endpoints as Record<string, EndpointDef>)) {
      const path = buildPath(e.path, params);
      expect([e.path, keyScopeFor(e.method, path), guestMayUse(e.method, path)]).toEqual([e.path, e.keyScope, e.guest === true]);
    }
  });
});

describe('the sign-in library’s own addresses', () => {
  it('has nothing for a guest beyond starting, ending and reading the session', async () => {
    const before = await snapshot();
    for (const [method, path] of [
      ['POST', 'change-password'],
      ['POST', 'set-password'],
      ['POST', 'change-email'],
      ['POST', 'update-user'],
      ['POST', 'update-session'],
      ['POST', 'delete-user'],
      ['POST', 'delete-anonymous-user'],
      ['POST', 'revoke-session'],
      ['POST', 'revoke-sessions'],
      ['POST', 'revoke-other-sessions'],
      ['GET', 'list-sessions'],
      ['GET', 'list-accounts'],
      ['POST', 'link-social'],
      ['POST', 'unlink-account'],
      ['POST', 'sign-in/social'],
      ['POST', 'request-password-reset'],
      ['POST', 'reset-password'],
      ['POST', 'send-verification-email'],
      ['GET', 'verify-email'],
      ['GET', 'sign-in/anonymous'],
    ]) {
      const res = await send(ann.cookie, method as string, `/api/auth/${path}`, method === 'GET' ? undefined : { currentPassword: 'x', newPassword: 'a-new-password-1', name: 'Mallory', email: 'mallory@example.com', provider: 'google' });
      expect([path, res.status]).toEqual([path, 404]);
    }
    const seen = (await (await send(ann.cookie, 'GET', '/api/auth/get-session')).json()) as { user: { id: string }; session: Record<string, unknown> };
    expect(seen.user.id).toBe(ann.userId);
    expect(seen.session).not.toHaveProperty('token');
    expect(await snapshot()).toEqual(before);
  });

  it('a sign-up from a guest’s browser still needs an invite', async () => {
    const res = await send(ann.cookie, 'POST', '/api/auth/sign-up/email', { name: 'Mallory', email: 'mallory@example.com', password: 'correct-horse-battery', isAnonymous: true });
    expect([res.status, await codeOf(res)]).toEqual([403, 'invite_required']);
  });

  it('the owner signing in from a guest’s browser leaves the demo alone', async () => {
    const res = await send(ann.cookie, 'POST', '/api/auth/sign-in/email', { email: 'owner@example.com', password: 'correct-horse-battery' });
    expect(res.status).toBe(200);
    expect((await send(ann.cookie, 'GET', '/api/me')).status).toBe(200);
  });
});

describe('other people’s posts', () => {
  let annPost: Post;
  let bobPost: Post;
  let ownerPost: Post;
  let ownerChannel: string;

  beforeAll(async () => {
    ownerChannel = ((await (await send(ownerCookie, 'POST', '/api/connect/sandbox', { displayName: 'The owner’s', profile: 'reliable', idempotency: 'native_key' })).json()) as { channel: { id: string } }).channel.id;
    ownerPost = await makePost(ownerCookie, ownerChannel, 'The owner’s secret plan', 'now');
    annPost = await makePost(ann.cookie, await channelOf(ann), 'Ann was here', 'now');
    bobPost = await makePost(bob.cookie, await channelOf(bob), 'Bob’s draft');
    await publish(tdb(), ta, published(tdb(), [ownerPost.deliveryId, annPost.deliveryId]));
    const states = await owner().selectFrom('delivery').select(['id', 'state']).where('id', 'in', [ownerPost.deliveryId, annPost.deliveryId]).execute();
    expect(states.map((d) => d.state)).toEqual(['published', 'published']);
    // The notifications, which the publisher's next round would write.
    await projectPendingEvents(tdb().dbs.worker);
  });

  it('are nowhere in what a guest reads', async () => {
    const list = listDeliveriesResponseSchema.parse(await (await send(ann.cookie, 'GET', '/api/deliveries')).json()).items;
    // Ann's post and the two examples.
    expect(list).toHaveLength(3);
    expect(list.map((d) => d.id)).toContain(annPost.deliveryId);
    const feed = sandboxFeedResponseSchema.parse(await (await send(ann.cookie, 'GET', '/api/sandbox/feed')).json()).posts;
    expect(feed.map((p) => p.text)).toEqual(['Ann was here']);
    const news = listNotificationsResponseSchema.parse(await (await send(ann.cookie, 'GET', '/api/notifications')).json()).items;
    expect(news.map((n) => n.subject?.id)).toEqual([annPost.deliveryId]);
    const channels = listChannelsResponseSchema.parse(await (await send(ann.cookie, 'GET', '/api/channels')).json()).items;
    expect(channels.map((ch) => ch.displayName)).toEqual(['Demo: reliable', 'Demo: unreliable', 'Demo: rate limited']);
    // Which platforms the owner has set up is not a visitor's business either.
    const connectors = listConnectorsResponseSchema.parse(await (await send(ann.cookie, 'GET', '/api/connectors')).json()).items;
    expect(connectors.map((x) => x.id)).toEqual(['sandbox']);

    // Asking for the channel or the feed of someone else by its id gives nothing.
    for (const channelId of [ownerChannel, await channelOf(bob)]) {
      expect(((await (await send(ann.cookie, 'GET', `/api/deliveries?channelId=${channelId}`)).json()) as { items: unknown[] }).items).toEqual([]);
      expect(((await (await send(ann.cookie, 'GET', `/api/sandbox/feed?channelId=${channelId}`)).json()) as { posts: unknown[] }).posts).toEqual([]);
    }
  });

  it('cannot be read, changed, published or deleted by their id', async () => {
    const before = await snapshot();
    for (const post of [bobPost, ownerPost]) {
      const version = { expectedContentVersion: 1 };
      for (const [method, path, body] of [
        ['GET', `/api/pieces/${post.pieceId}`, undefined],
        ['PATCH', `/api/pieces/${post.pieceId}`, { ...version, text: 'Ann changed this' }],
        ['PATCH', `/api/pieces/${post.pieceId}`, { ...version, schedule: { mode: 'now' } }],
        ['DELETE', `/api/pieces/${post.pieceId}`, undefined],
        // A delivery's id in place of a post's, and the other way round.
        ['DELETE', `/api/pieces/${post.deliveryId}`, undefined],
        ['GET', `/api/deliveries/${post.deliveryId}`, undefined],
        ['GET', `/api/deliveries/${post.pieceId}`, undefined],
        ...GUEST_DELIVERY_ACTIONS.map((action) => ['POST', `/api/deliveries/${post.deliveryId}/actions`, { action, ...(action === 'reschedule' ? { at: new Date(Date.now() + 3_600_000).toISOString() } : {}) }] as const),
      ] as const) {
        const res = await send(ann.cookie, method, path, body);
        expect([method, path, res.status]).toEqual([method, path, 404]);
      }
    }
    expect(await snapshot()).toEqual(before);
  });

  it('nor can a guest post to someone else’s channel', async () => {
    const mine = await channelOf(ann);
    for (const channelId of [ownerChannel, await channelOf(bob)]) {
      const create = await send(ann.cookie, 'POST', '/api/pieces', { text: 'From Ann', targets: [{ channelId: mine }, { channelId }], schedule: { mode: 'now' } });
      expect([create.status, await codeOf(create)]).toEqual([400, 'invalid_targets']);
    }
    const draft = await makePost(ann.cookie, mine, 'Ann’s draft');
    const edit = await send(ann.cookie, 'PATCH', `/api/pieces/${draft.pieceId}`, { expectedContentVersion: 1, targets: [{ channelId: ownerChannel }] });
    expect([edit.status, await codeOf(edit)]).toEqual([400, 'invalid_targets']);
  });

  it('marking notifications as read touches only the guest’s own', async () => {
    const all = await owner().selectFrom('notification').select(['id', 'workspace_id']).execute();
    const others = all.filter((n) => n.workspace_id !== ann.workspaceId);
    expect(others.length).toBeGreaterThan(0);
    const res = await send(ann.cookie, 'POST', '/api/notifications/read', { ids: all.map((n) => n.id) });
    expect(await res.json()).toEqual({ updated: 1 });
    const read = await owner().selectFrom('notification').select('workspace_id').where('read_at', 'is not', null).execute();
    expect(read.map((n) => n.workspace_id)).toEqual([ann.workspaceId]);
  });

  it('the owner sees no guest’s posts, and cannot delete a post at all', async () => {
    const list = listDeliveriesResponseSchema.parse(await (await send(ownerCookie, 'GET', '/api/deliveries')).json()).items;
    expect(list.map((d) => d.id)).toEqual([ownerPost.deliveryId]);
    const res = await send(ownerCookie, 'DELETE', `/api/pieces/${ownerPost.pieceId}`);
    expect([res.status, await codeOf(res)]).toEqual([404, 'not_found']);
    expect(pieceDetailResponseSchema.parse(await (await send(ownerCookie, 'GET', `/api/pieces/${ownerPost.pieceId}`)).json()).piece.text).toBe('The owner’s secret plan');
  });

  it('an API key can neither delete a post nor be made by a guest', async () => {
    const made = (await (await send(ownerCookie, 'POST', '/api/api-keys', { name: 'Everything', scopes: ['read', 'media', 'drafts', 'schedule'] })).json()) as { secret?: string; key?: unknown };
    const secret = Object.values(made).find((v): v is string => typeof v === 'string' && v.length > 20) as string;
    const res = await ta.app.request(`/api/pieces/${ownerPost.pieceId}`, { method: 'DELETE', headers: { authorization: `Bearer ${secret}` } });
    expect([res.status, await codeOf(res)]).toEqual([403, 'key_not_allowed']);
    const guestKey = await send(ann.cookie, 'POST', '/api/api-keys', { name: 'Mine', scopes: ['read'] });
    expect([guestKey.status, await codeOf(guestKey)]).toEqual([403, 'guest_not_allowed']);
  });
});

describe('what a guest may do with a delivery', () => {
  it('publish now, reschedule and cancel; the rest is refused', async () => {
    const draft = await makePost(bob.cookie, await channelOf(bob), 'Actions');
    const act = (body: Record<string, unknown>) => send(bob.cookie, 'POST', `/api/deliveries/${draft.deliveryId}/actions`, body);
    for (const action of ['unschedule', 'resolve_live', 'resolve_not_posted', 'resume', 'skip_remaining']) {
      const res = await act({ action });
      expect([action, res.status, await codeOf(res)]).toEqual([action, 403, 'guest_not_allowed']);
    }
    expect((await act({ action: 'reschedule', at: new Date(Date.now() + 3_600_000).toISOString() })).status).toBe(200);
    expect((await act({ action: 'publish_now' })).status).toBe(200);
    expect((await act({ action: 'cancel' })).status).toBe(200);
  });

  it('says why in plain words', async () => {
    const res = await send(bob.cookie, 'GET', '/api/media');
    expect(problemDetailsSchema.parse(await res.json()).detail).toBe(GUEST_MESSAGES.notAllowed);
  });
});
