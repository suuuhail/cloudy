/**
 * The Sandbox's rules (connectors.md §7), held against both places its posts can be: in memory
 * (what most engine tests use) and in MariaDB (what the real programs use, ADR 0023 §7). A rule
 * that holds in one and not in the other would make the engine's tests prove the wrong thing.
 *
 * Then what only the stored one can promise: two programs share it, requests at the same moment
 * give one post, and no workspace reaches another's posts.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SANDBOX_CHANNEL_HEADER, SANDBOX_CHECK_HEADER, SANDBOX_WORKSPACE_HEADER } from '../../src/connectors/sandbox/api';
import { createDatabaseSandbox } from '../../src/connectors/sandbox/db-store';
import { createSandboxPlatform, type Sandbox, type SandboxFeedPost, type SandboxPlatformOptions } from '../../src/connectors/sandbox/platform';
import { useTestDatabase } from '../helpers/db';
import { createWorkspace } from '../helpers/fixtures';
import { FakeClock } from './harness';

const tdb = useTestDatabase();

type Json = Record<string, unknown>;
interface Reply {
  status: number;
  body: Json;
  headers: Headers;
}

interface Place {
  workspaceId: string;
  channelId: string;
  account: string;
}

/** A workspace with one Sandbox channel (the stored platform keeps posts under real channels). */
async function newPlace(workspaceId?: string): Promise<Place> {
  const ws = workspaceId ?? (await createWorkspace(tdb().dbs.owner));
  const channelId = randomUUID();
  const account = `sbx_${channelId.slice(0, 8)}`;
  await tdb().dbs.owner.insertInto('channel').values({ id: channelId, workspace_id: ws, connector_id: 'sandbox', external_id: account, display_name: 'Demo' }).execute();
  return { workspaceId: ws, channelId, account };
}

/** `clock`: each request comes a millisecond after the one before, as in life (posts are listed by time). */
function client(sandbox: Sandbox, place: Place, clock?: FakeClock) {
  const send = async (method: string, path: string, body?: Json, headers: Record<string, string> = {}): Promise<Reply> => {
    clock?.advance(1);
    const res = await sandbox.app.request(path, {
      method,
      headers: { 'content-type': 'application/json', [SANDBOX_WORKSPACE_HEADER]: place.workspaceId, [SANDBOX_CHANNEL_HEADER]: place.channelId, ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as Json) : {}, headers: res.headers };
  };
  const at = `/v1/accounts/${place.account}`;
  return {
    send,
    create: (body: Json, headers?: Record<string, string>) => send('POST', `${at}/posts`, { partKey: 'cc:p1', text: 'hello', ...body }, headers),
    container: (body: Json = {}) => send('POST', `${at}/containers`, { partKey: 'cc:p1', text: 'hello', ...body }),
    publish: (id: unknown, headers?: Record<string, string>) => send('POST', `/v1/containers/${String(id)}/publish`, undefined, headers),
    record: (rkey: string, headers?: Record<string, string>) => send('GET', `${at}/records/${rkey}`, undefined, headers),
    recent: async (query = '') => ((await send('GET', `${at}/posts${query}`)).body.items as Json[]).map((p) => p.text),
    quota: () => send('GET', `${at}/quota`),
    feed: (limit = 50): Promise<SandboxFeedPost[]> => sandbox.feed({ workspaceId: place.workspaceId, channels: [{ id: place.channelId, account: place.account }], limit }),
  };
}

const errorOf = (r: Reply): Json => (r.body.error ?? {}) as Json;

const STORES: { name: string; make: (opts: SandboxPlatformOptions) => Sandbox }[] = [
  { name: 'in memory', make: (opts) => createSandboxPlatform(opts) },
  { name: 'in the database', make: (opts) => createDatabaseSandbox({ db: tdb().dbs.worker, ...opts }) },
];

describe.each(STORES)('the Sandbox’s rules, posts $name', ({ make }) => {
  async function setup(opts: SandboxPlatformOptions = {}) {
    const clock = new FakeClock();
    const sandbox = make({ now: clock.now, seed: 5, slowMs: 1, hangMs: 20, readAfterWriteDelayMs: 30_000, ...opts });
    const place = await newPlace();
    return { clock, sandbox, place, ...client(sandbox, place, clock) };
  }

  it('an idempotency key repeated within a day gives back the first post; after that it is forgotten', async () => {
    const s = await setup();
    const key = { 'idempotency-key': 'cc:p1' };
    const first = await s.create({}, key);
    expect(first.status).toBe(201);
    expect(first.headers.get('idempotent-replay')).toBeNull();
    const again = await s.create({ text: 'another text, the same key' }, key);
    expect(again.status).toBe(201);
    expect(again.headers.get('idempotent-replay')).toBe('true');
    expect(again.body).toEqual(first.body);
    expect((await s.feed()).map((p) => p.text)).toEqual(['hello']);

    s.clock.advance(24 * 3600_000 + 1);
    const later = await s.create({ text: 'a day later' }, key);
    expect(later.status).toBe(201);
    expect(later.body.id).not.toBe(first.body.id);
    expect((await s.feed()).map((p) => [p.text, p.postsForPart])).toEqual([['a day later', 2], ['hello', 2]]);
  });

  it('a record key belongs to one post for good', async () => {
    const s = await setup();
    const first = await s.create({ rkey: 'r-p1' });
    expect(first.status).toBe(201);
    s.clock.advance(48 * 3600_000);
    const again = await s.create({ rkey: 'r-p1' });
    expect(again.status).toBe(409);
    expect(errorOf(again)).toMatchObject({ code: 'record_exists', id: first.body.id, permalink: first.body.permalink });
    expect(await s.record('r-p1')).toMatchObject({ status: 200, body: first.body });
    expect((await s.record('r-other')).status).toBe(404);
    // Taken back: it can no longer be read, and its key still cannot be used again.
    expect((await s.send('DELETE', `/v1/posts/${String(first.body.id)}`)).status).toBe(204);
    expect((await s.record('r-p1')).status).toBe(404);
    expect((await s.create({ rkey: 'r-p1' })).status).toBe(409);
    expect(await s.feed()).toEqual([]);
  });

  it('a container is published once, and expires after a day', async () => {
    const s = await setup();
    const made = await s.container();
    expect(made).toMatchObject({ status: 201, body: { status: 'FINISHED' } });
    // Prepared is not published: nothing shows yet.
    expect(await s.feed()).toEqual([]);
    expect(await s.recent()).toEqual([]);
    const id = made.body.id as string;
    expect((await s.send('GET', `/v1/posts/${id}`)).status).toBe(404);

    const out = await s.publish(id, { 'x-sandbox-post-key': 'd1' });
    expect(out.status).toBe(201);
    const again = await s.publish(id, { 'x-sandbox-post-key': 'd1' });
    expect(again.status).toBe(409);
    expect(errorOf(again)).toMatchObject({ code: 'already_published', postId: out.body.id });
    expect((await s.send('GET', `/v1/containers/${id}`)).body).toMatchObject({ status: 'PUBLISHED', postId: out.body.id });
    expect((await s.feed()).map((p) => [p.id, p.requests, p.postsForPart])).toEqual([[out.body.id, 2, 1]]);

    const old = (await s.container({ partKey: 'cc:p2' })).body.id;
    s.clock.advance(24 * 3600_000 + 1);
    expect((await s.send('GET', `/v1/containers/${String(old)}`)).body).toMatchObject({ status: 'EXPIRED', postId: null });
    expect(await s.publish(old)).toMatchObject({ status: 410, body: { error: { code: 'container_expired' } } });
    expect((await s.publish(randomUUID())).status).toBe(404);
    expect((await s.publish('__proto__')).status).toBe(404);
  });

  it('lists recent posts, newest first, without hidden, older or removed ones', async () => {
    const s = await setup();
    const start = s.clock.t;
    for (const n of [1, 2, 3]) {
      expect((await s.create({ partKey: `cc:p${n}`, text: `post ${n}` })).status).toBe(201);
      s.clock.advance(1_000);
    }
    expect(await s.recent()).toEqual(['post 3', 'post 2', 'post 1']);
    expect(await s.recent('?limit=2')).toEqual(['post 3', 'post 2']);
    expect(await s.recent(`?since=${new Date(start + 1_000).toISOString()}`)).toEqual(['post 3', 'post 2']);

    const hidden = await s.create({ partKey: 'cc:p4', text: 'post 4' }, { 'x-sandbox-faults': 'read_after_write_delay', 'x-sandbox-post-key': 'd4' });
    expect(hidden.status).toBe(201);
    expect(await s.recent('?limit=1')).toEqual(['post 3']);
    s.clock.advance(30_000);
    expect(await s.recent('?limit=1')).toEqual(['post 4']);

    expect((await s.send('GET', `/v1/posts/${String(hidden.body.id)}`)).body).toMatchObject({ status: 'live', permalink: `https://sandbox.invalid/p/${String(hidden.body.id)}` });
    expect((await s.send('DELETE', `/v1/posts/${String(hidden.body.id)}`)).status).toBe(204);
    expect((await s.send('DELETE', `/v1/posts/${String(hidden.body.id)}`)).status).toBe(404);
    expect((await s.send('GET', `/v1/posts/${String(hidden.body.id)}`)).status).toBe(404);
    expect(await s.recent('?limit=1')).toEqual(['post 3']);
    // The day's quota counts what was sent, taken back or not.
    expect((await s.quota()).body).toMatchObject({ used: 4, total: 1000 });
  });

  it('replies need a parent that was posted here', async () => {
    const s = await setup();
    const root = await s.create({});
    const parentId = root.body.id;
    expect((await s.create({ partKey: 'cc:p2', kind: 'reply' })).status).toBe(400);
    expect((await s.create({ partKey: 'cc:p2', kind: 'reply', parentId: randomUUID() })).status).toBe(400);
    expect((await s.create({ partKey: 'cc:p2', kind: 'reply', parentId, text: 'a reply' })).status).toBe(201);
    expect((await s.feed()).map((p) => [p.kind, p.parentId])).toEqual([['reply', parentId], ['root', null]]);
  });

  it('uses up a post’s list of faults in order, over all its parts, then behaves', async () => {
    const s = await setup();
    const list = { 'x-sandbox-faults': 'server_error_before_create, rate_limit, server_error_after_create', 'x-sandbox-post-key': 'd1' };
    expect((await s.create({ partKey: 'cc:a' }, list)).status).toBe(503);
    const wait = await s.create({ partKey: 'cc:b' }, list);
    expect(wait.status).toBe(429);
    expect(wait.headers.get('retry-after')).toBe('30');
    expect((await s.create({ partKey: 'cc:a', text: 'saved' }, list)).status).toBe(500);
    expect((await s.create({ partKey: 'cc:b' }, list)).status).toBe(201);
    // Another post has a list of its own.
    expect((await s.create({ partKey: 'cc:c' }, { ...list, 'x-sandbox-post-key': 'd2' })).status).toBe(503);
    const feed = await s.feed();
    expect(feed.map((p) => [p.partKey, p.text, p.requests, p.waits, p.postsForPart])).toEqual([['cc:b', 'hello', 2, 1, 1], ['cc:a', 'saved', 2, 0, 1]]);
  });

  it('a scripted channel fails the first request of every post in its own way, and no other', async () => {
    const s = await setup();
    const scripted = (profile: string) => ({ 'x-sandbox-profile': profile, 'x-sandbox-scripted': '1' });
    for (const n of [1, 2, 3]) {
      // Saved, and the reply is lost: a second request finds the post by its key.
      const body = { partKey: `cc:f${n}`, rkey: `r-f${n}` };
      expect((await s.create(body, scripted('flaky'))).status).toBe(500);
      expect((await s.record(`r-f${n}`, { [SANDBOX_CHECK_HEADER]: `cc:f${n}` })).status).toBe(200);
    }
    for (const n of [1, 2]) {
      const key = { 'idempotency-key': `cc:w${n}`, ...scripted('rate_limited') };
      expect((await s.create({ partKey: `cc:w${n}` }, key)).status).toBe(429);
      expect((await s.create({ partKey: `cc:w${n}` }, key)).status).toBe(201);
    }
    expect((await s.create({ partKey: 'cc:r1' }, scripted('reliable'))).status).toBe(201);
    const numbers = new Map((await s.feed()).map((p) => [p.partKey, [p.requests, p.checks, p.waits, p.postsForPart]]));
    expect(Object.fromEntries(numbers)).toEqual({ 'cc:f1': [1, 1, 0, 1], 'cc:f2': [1, 1, 0, 1], 'cc:f3': [1, 1, 0, 1], 'cc:w1': [2, 0, 1, 1], 'cc:w2': [2, 0, 1, 1], 'cc:r1': [1, 0, 0, 1] });
  });

  it('refuses what a platform would: long text, a past publish time, a revoked token, no such address', async () => {
    const s = await setup();
    expect(errorOf(await s.create({ text: 'x'.repeat(501) }))).toMatchObject({ code: 'validation', field: 'text' });
    expect(errorOf(await s.container({ text: 'x'.repeat(501) }))).toMatchObject({ code: 'validation', field: 'text' });
    expect(errorOf(await s.create({ publishAt: s.clock.now().toISOString() }))).toMatchObject({ field: 'publishAt' });
    expect((await s.create({ partKey: 'x'.repeat(181) })).status).toBe(400);
    expect((await s.create({}, { authorization: 'Bearer revoked-token' })).status).toBe(401);
    expect((await s.send('GET', '/v1/nothing')).status).toBe(404);
    expect(await s.feed()).toEqual([]);

    const later = new Date(s.clock.t + 60_000).toISOString();
    const planned = await s.create({ publishAt: later });
    expect(planned.body.publishAt).toBe(later);
    expect((await s.send('GET', `/v1/posts/${String(planned.body.id)}`)).body.status).toBe('scheduled');
    s.clock.advance(60_000);
    expect((await s.send('GET', `/v1/posts/${String(planned.body.id)}`)).body.status).toBe('live');
  });
});

describe('the Sandbox in the database, across programs', () => {
  const copy = (clock: FakeClock): Sandbox => createDatabaseSandbox({ db: tdb().dbs.worker, now: clock.now });

  it('two programs share posts, keys, counts and the list of faults', async () => {
    const clock = new FakeClock();
    const place = await newPlace();
    const one = client(copy(clock), place);
    const two = client(copy(clock), place);
    const list = { 'x-sandbox-faults': 'server_error_before_create,server_error_after_create', 'x-sandbox-post-key': 'd1', 'idempotency-key': 'cc:p1' };
    expect((await one.create({}, list)).status).toBe(503);
    expect((await two.create({}, list)).status).toBe(500);
    // The second program saved it; the first one, asking again with the key, is given that post.
    const again = await one.create({}, list);
    expect(again).toMatchObject({ status: 201 });
    expect(again.headers.get('idempotent-replay')).toBe('true');
    for (const c of [one, two]) expect((await c.feed()).map((p) => [p.id, p.requests, p.postsForPart])).toEqual([[again.body.id, 3, 1]]);
  });

  it('requests for one post at the same moment make one post, whatever the key', async () => {
    const clock = new FakeClock();
    const place = await newPlace();
    const programs = [client(copy(clock), place), client(copy(clock), place)];
    const many = (send: (c: (typeof programs)[number]) => Promise<Reply>) => Promise.all(Array.from({ length: 8 }, (_, i) => send(programs[i % 2] as (typeof programs)[number])));

    const keyed = await many((c) => c.create({ partKey: 'cc:k' }, { 'idempotency-key': 'cc:k' }));
    expect(keyed.map((r) => r.status)).toEqual(Array.from({ length: 8 }, () => 201));
    expect(new Set(keyed.map((r) => r.body.id)).size).toBe(1);

    const recorded = await many((c) => c.create({ partKey: 'cc:r', rkey: 'r-r' }));
    expect(recorded.filter((r) => r.status === 201)).toHaveLength(1);
    expect(recorded.filter((r) => r.status === 409 && errorOf(r).code === 'record_exists')).toHaveLength(7);

    const container = (await programs[0]?.container({ partKey: 'cc:c' }))?.body.id;
    const published = await many((c) => c.publish(container));
    expect(published.filter((r) => r.status === 201)).toHaveLength(1);
    expect(published.filter((r) => r.status === 409 && errorOf(r).postId === container)).toHaveLength(7);

    const feed = await programs[1]?.feed();
    expect(Object.fromEntries((feed ?? []).map((p) => [p.partKey, [p.requests, p.postsForPart]]))).toEqual({ 'cc:k': [8, 1], 'cc:r': [8, 1], 'cc:c': [8, 1] });
  });

  it('keeps every workspace and channel to itself', async () => {
    const clock = new FakeClock();
    const mine = await newPlace();
    const sibling = await newPlace(mine.workspaceId);
    const theirs = await newPlace();
    const sandbox = copy(clock);
    const me = client(sandbox, mine);
    const post = await me.create({ rkey: 'r-mine', text: 'mine' });
    const container = await me.container({ partKey: 'cc:mine' });
    expect(post.status).toBe(201);

    for (const other of [sibling, theirs]) {
      const c = client(sandbox, other);
      // Also with my account's name in the address: whose request it is decides, not the address.
      const posing = client(sandbox, { ...other, account: mine.account });
      expect((await posing.record('r-mine')).status).toBe(404);
      expect(await posing.recent()).toEqual([]);
      expect((await c.send('GET', `/v1/posts/${String(post.body.id)}`)).status).toBe(404);
      expect((await c.send('DELETE', `/v1/posts/${String(post.body.id)}`)).status).toBe(404);
      expect((await c.publish(container.body.id)).status).toBe(404);
      expect((await c.create({ kind: 'reply', parentId: post.body.id })).status).toBe(400);
      expect((await c.create({ rkey: 'r-mine', text: 'theirs' })).status).toBe(201);
      expect((await c.feed()).map((p) => p.text)).toEqual(['theirs']);
    }
    // A feed for my workspace that names someone else's channel shows nothing of theirs.
    expect(await sandbox.feed({ workspaceId: mine.workspaceId, channels: [{ id: theirs.channelId, account: theirs.account }], limit: 50 })).toEqual([]);
    expect((await me.feed()).map((p) => p.text)).toEqual(['mine']);
  });

  it('answers 400 when a request does not say whose it is, and 500 when the channel does not exist', async () => {
    const place = await newPlace();
    const sandbox = copy(new FakeClock());
    const wrong: [string, string][] = [[SANDBOX_WORKSPACE_HEADER, ''], [SANDBOX_CHANNEL_HEADER, ''], [SANDBOX_CHANNEL_HEADER, "x' or 1=1 -- "]];
    for (const [header, value] of wrong) {
      expect((await client(sandbox, place).create({}, { [header]: value })).status).toBe(400);
    }
    // The database refuses a post for a channel that is not this workspace's: nothing is saved.
    const other = await newPlace();
    const mixed = await client(sandbox, { ...place, channelId: other.channelId }).create({});
    expect(mixed.status).toBe(500);
    expect(errorOf(mixed)).toEqual({ code: 'internal', message: 'Something went wrong.' });
    expect(await tdb().dbs.owner.selectFrom('sandbox_post').select('id').where('channel_id', 'in', [place.channelId, other.channelId]).execute()).toEqual([]);
  });
});
