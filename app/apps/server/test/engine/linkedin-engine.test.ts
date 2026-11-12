/**
 * LinkedIn through the real engine (docs/spec/platforms/linkedin.md §4): a scheduled post goes out
 * once and is marked unverifiable; an unclear answer ends in needs_review and is never sent again
 * (strategy `none`); a definite refusal fails; a sign-in that has run out sends nothing.
 *
 * The real LinkedIn connector runs against a fake LinkedIn: linkedin.com hosts are routed to a
 * FakePlatform, everything else to the in-process Sandbox as usual.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '../../src/connectors/http';
import { toJson } from '../../src/db/index';
import { insertCredential } from '../../src/vault/credentials';
import { FakePlatform, jsonOf, type FakeReply } from '../connectors/fake-platform';
import { useTestDatabase } from '../helpers/db';
import { attemptsOf, createHarness, deliveryRow, newPiece, ownerWorkspace, partsOf, runFor, target, type Harness } from './harness';

const TOKEN = 'AQX-engine-test-linkedin-token-0123456789';
const DAY = 24 * 3600_000;

const tdb = useTestDatabase({ queues: true, workerMax: 8, appMax: 4 });
let h: Harness;
let owner: { workspaceId: string; userId: string };
const linkedin = new FakePlatform();
let postReply: FakeReply | (() => FakeReply);
let created = 0;

async function linkedinChannel(sub: string, tokenExpiresInMs: number): Promise<string> {
  const id = randomUUID();
  const credentialId = await insertCredential(h.t.dbs.owner, h.vault, {
    workspaceId: owner.workspaceId,
    ownerKind: 'channel',
    ownerId: id,
    kind: 'oauth',
    secret: { accessToken: TOKEN },
    expiresAt: new Date(h.clock.t + tokenExpiresInMs),
    refreshAfter: null,
  });
  await h.t.dbs.owner
    .insertInto('channel')
    .values({
      id,
      workspace_id: owner.workspaceId,
      connector_id: 'linkedin',
      external_id: sub,
      display_name: `LinkedIn ${sub}`,
      handle: null,
      avatar_url: null,
      credential_id: credentialId,
      capabilities: toJson({}),
      settings: toJson({ authorUrn: `urn:li:person:${sub}` }),
    })
    .execute();
  return id;
}

async function schedule(channelId: string, text: string, minutesAhead = 10): Promise<string> {
  const at = new Date(h.clock.t + minutesAhead * 60_000).toISOString();
  const { deliveryIds } = await newPiece(h, owner, { text, targets: [target(channelId, { postType: 'text' })], schedule: { mode: 'at', at } });
  return deliveryIds[0] as string;
}

const posts = () => linkedin.callsTo('POST', '/rest/posts');

beforeAll(async () => {
  h = await createHarness(tdb(), {
    wrapFetch: (inner: FetchLike): FetchLike => (url, init) =>
      url.startsWith('https://api.linkedin.com/') || url.startsWith('https://www.linkedin.com/') ? linkedin.fetch(url, init) : inner(url, init),
  });
  owner = await ownerWorkspace(h.t);
  linkedin.on('POST', '/rest/posts', () => (typeof postReply === 'function' ? postReply() : postReply));
});
afterAll(async () => {
  await h?.close();
});
beforeEach(() => {
  linkedin.calls.length = 0;
  postReply = () => ({ status: 201, headers: { 'x-restli-id': `urn:li:share:70000000000000000${++created}` } });
});

describe('LinkedIn deliveries through the engine', () => {
  it('publishes a scheduled text post exactly once, with the URN and link, and marks it unverifiable', async () => {
    const ch = await linkedinChannel('memberA', 40 * DAY);
    const id = await schedule(ch, 'Launch day #news (finally)');
    await runFor(h, 9 * 60_000, 30_000);
    expect(posts()).toHaveLength(0);
    await runFor(h, 3 * 60_000);
    const d = await deliveryRow(h, id);
    expect({ state: d.state, verification: d.verification }).toEqual({ state: 'published', verification: 'unverifiable' });
    expect(posts()).toHaveLength(1);
    const sent = posts()[0]!;
    expect(sent.headers).toMatchObject({ authorization: `Bearer ${TOKEN}`, 'linkedin-version': '202610' });
    expect(jsonOf(sent)).toMatchObject({ author: 'urn:li:person:memberA', commentary: 'Launch day {hashtag|\\#|news} \\(finally\\)', visibility: 'PUBLIC', lifecycleState: 'PUBLISHED' });
    const [root] = await partsOf(h, id);
    expect(root?.platform_id).toMatch(/^urn:li:share:\d+$/);
    expect(root?.permalink).toBe(`https://www.linkedin.com/feed/update/${root?.platform_id}/`);
    // Later ticks send nothing more.
    await runFor(h, 5 * 60_000, 30_000);
    expect(posts()).toHaveLength(1);
  });

  it('an unclear answer goes to needs_review and is never sent again (strategy none)', async () => {
    postReply = { status: 500, json: { status: 500, message: 'Internal Server Error' } };
    const ch = await linkedinChannel('memberB', 40 * DAY);
    const id = await schedule(ch, 'May or may not exist');
    await runFor(h, 30 * 60_000, 30_000);
    const d = await deliveryRow(h, id);
    expect(d.state).toBe('needs_review');
    expect(posts()).toHaveLength(1);
    const attempts = await attemptsOf(h, id);
    expect(attempts.map((a) => a.outcome)).toEqual(['unknown']);
  });

  it('a definite refusal fails the delivery with what LinkedIn said', async () => {
    postReply = { status: 422, json: { status: 422, message: 'Content is a duplicate of urn:li:share:7000000000000000999' } };
    const ch = await linkedinChannel('memberC', 40 * DAY);
    const id = await schedule(ch, 'Said twice');
    await runFor(h, 12 * 60_000, 30_000);
    const d = await deliveryRow(h, id);
    expect(d.state).toBe('failed');
    expect(d.state_reason ?? '').toContain('urn:li:share:7000000000000000999');
    expect(posts()).toHaveLength(1);
    expect((await attemptsOf(h, id)).map((a) => [a.outcome, a.error_kind])).toEqual([['rejected', 'policy_blocked']]);
  });

  it('sends nothing once the 60-day sign-in has run out', async () => {
    const ch = await linkedinChannel('memberD', 5 * 60_000); // runs out before the post is due
    const id = await schedule(ch, 'Too late for this sign-in');
    await runFor(h, 15 * 60_000, 30_000);
    const d = await deliveryRow(h, id);
    expect(posts()).toHaveLength(0);
    expect(['blocked', 'paused']).toContain(d.state);
    expect(d.state_reason ?? '').toMatch(/token|sign-in|reconnect/i);
  });
});
