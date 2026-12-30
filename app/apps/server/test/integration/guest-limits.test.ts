/**
 * The limits of a guest demo (ADR 0023 §5): text only, how long, how many, until when, how often;
 * and deleting a post, which only a guest can do.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { GUEST_MESSAGES, GUEST_POSTS_MAX, GUEST_TEXT_MAX, GUEST_WRITES_PER_MINUTE, listChannelsResponseSchema, listDeliveriesResponseSchema, pieceDetailResponseSchema, problemDetailsSchema, textToDoc } from '@cloudclipp/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TENANT_TABLES } from '../../src/db/types';
import { projectPendingEvents } from '../../src/events/projector';
import { useTestDatabase } from '../helpers/db';
import { jsonInit, signUp, type TestApp } from '../helpers/fixtures';
import { ageGuests, endGuestAt, guestApp, publish, startGuest, type TestGuest } from '../helpers/guests';
import { published } from '../helpers/publisher';

const tdb = useTestDatabase();
const owner = () => tdb().dbs.owner;
let dataDir: string;
let ta: TestApp;
let guest: TestGuest;
let channels: string[];
/** Moves the website's clock for the "changes a minute" guard. The publisher's stays real. */
let clockAhead = 0;

const send = (method: string, path: string, body?: unknown, who: TestGuest = guest) => Promise.resolve(ta.app.request(path, jsonInit(ta.deps, method, body, who.cookie)));
const problem = async (res: Response) => problemDetailsSchema.parse(await res.json());
const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

const post = (over: Record<string, unknown> = {}, who: TestGuest = guest) => send('POST', '/api/pieces', { text: 'Hello from a guest', targets: [{ channelId: channels[0] }], schedule: { mode: 'draft' }, ...over }, who);

async function made(res: Response): Promise<{ pieceId: string; deliveryIds: string[] }> {
  expect(res.status).toBe(201);
  const body = (await res.json()) as { piece: { id: string }; results: { deliveryId: string }[] };
  return { pieceId: body.piece.id, deliveryIds: body.results.map((r) => r.deliveryId) };
}

const countPosts = async (who: TestGuest = guest) =>
  Number((await owner().selectFrom('piece').select((eb) => eb.fn.countAll<number>().as('n')).where('workspace_id', '=', who.workspaceId).where('source', '=', 'web').executeTakeFirstOrThrow()).n);

async function useGuest(): Promise<void> {
  await ageGuests(tdb());
  guest = await startGuest(ta);
  channels = listChannelsResponseSchema.parse(await (await send('GET', '/api/channels')).json()).items.map((c) => c.id);
}

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'cc-guest-limits-'));
  ta = guestApp(tdb(), { env: { DATA_DIR: dataDir }, now: () => new Date(Date.now() + clockAhead) });
  await signUp(ta);
});
afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});
// A guest of their own for every test: the limits are per guest.
beforeEach(async () => {
  clockAhead = 0;
  await useGuest();
});

describe('text only', () => {
  it.each([
    ['a file', { assets: [{ assetId: randomUUID() }] }, 'assets'],
    ['a campaign', { campaignId: randomUUID() }, 'campaignId'],
    ['more text in a thread', { targets: () => [{ channelId: channels[0], settings: { thread: [{ text: 'x'.repeat(400) }] } }] }, 'targets.0.settings'],
    ['a first comment', { targets: () => [{ channelId: channels[0] }, { channelId: channels[1], settings: { firstComment: 'hi' } }] }, 'targets.1.settings'],
    ['faults for the platform', { targets: () => [{ channelId: channels[0], settings: { faults: ['commit_then_hang'] } }] }, 'targets.0.settings'],
    ['settings nobody knows', { targets: () => [{ channelId: channels[0], settings: { note: 'x'.repeat(10_000) } }] }, 'targets.0.settings'],
  ])('refuses %s, in a new post and in an edit', async (_what, raw, path) => {
    const over = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, typeof v === 'function' ? (v as () => unknown)() : v]));
    expect(await problem(await post(over))).toMatchObject({ status: 422, code: 'guest_text_only', detail: GUEST_MESSAGES.textOnly, errors: [{ path }] });
    const { pieceId } = await made(await post());
    expect(await problem(await send('PATCH', `/api/pieces/${pieceId}`, { expectedContentVersion: 1, ...over }))).toMatchObject({ status: 422, code: 'guest_text_only', errors: [{ path }] });
    expect((await send('DELETE', `/api/pieces/${pieceId}`)).status).toBe(204);
  });

  it('builds the document from the text: nothing else can be stored in it', async () => {
    const hidden = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hidden '.repeat(500) }] }] };
    const { pieceId } = await made(await post({ text: 'Two\nlines', doc: hidden }));
    const read = async () => pieceDetailResponseSchema.parse(await (await send('GET', `/api/pieces/${pieceId}`)).json()).piece;
    expect((await read()).doc).toEqual(textToDoc('Two\nlines'));
    expect((await send('PATCH', `/api/pieces/${pieceId}`, { expectedContentVersion: 1, text: 'Edited', doc: hidden })).status).toBe(200);
    expect(await read()).toMatchObject({ text: 'Edited', doc: textToDoc('Edited') });
    // A document alone changes nothing: a guest's text is what counts.
    expect((await send('PATCH', `/api/pieces/${pieceId}`, { expectedContentVersion: 2, doc: hidden })).status).toBe(200);
    expect(await read()).toMatchObject({ text: 'Edited', doc: textToDoc('Edited') });
  });
});

describe('how long', () => {
  it(`takes ${GUEST_TEXT_MAX} characters and not one more, wherever the text is`, async () => {
    const longest = 'x'.repeat(GUEST_TEXT_MAX);
    const { pieceId } = await made(await post({ text: longest, targets: [{ channelId: channels[0], overrides: { text: longest } }] }));
    const refused = { status: 422, code: 'guest_text_limit', detail: GUEST_MESSAGES.textLimit };
    expect(await problem(await post({ text: `${longest}x` }))).toMatchObject({ ...refused, errors: [{ path: 'text' }] });
    expect(await problem(await post({ targets: [{ channelId: channels[0], overrides: { text: `${longest}x` } }] }))).toMatchObject({ ...refused, errors: [{ path: 'targets.0.overrides.text' }] });
    expect(await problem(await send('PATCH', `/api/pieces/${pieceId}`, { expectedContentVersion: 1, text: `${longest}x` }))).toMatchObject({ ...refused, errors: [{ path: 'text' }] });
    // A post that goes out also has the Sandbox's own limit (500).
    const res = await post({ text: 'x'.repeat(501), schedule: { mode: 'now' } });
    expect(await problem(res)).toMatchObject({ status: 422, code: 'preflight_blocking' });
  });
});

describe('which characters', () => {
  it('refuses half an emoji, wherever it is, and takes everything else as it is', async () => {
    const half = 'a\ud800b';
    const refused = { status: 422, code: 'guest_text_invalid', detail: GUEST_MESSAGES.textBroken };
    expect(await problem(await post({ text: half }))).toMatchObject({ ...refused, errors: [{ path: 'text' }] });
    expect(await problem(await post({ targets: [{ channelId: channels[0], overrides: { text: half } }] }))).toMatchObject({ ...refused, errors: [{ path: 'targets.0.overrides.text' }] });
    const odd = 'whole 👩‍🚀, NUL \u0000, <script>alert(1)</script>, \u202eright to left';
    const { pieceId } = await made(await post({ text: odd }));
    expect(pieceDetailResponseSchema.parse(await (await send('GET', `/api/pieces/${pieceId}`)).json()).piece.text).toBe(odd);
    expect(await problem(await send('PATCH', `/api/pieces/${pieceId}`, { expectedContentVersion: 1, text: half }))).toMatchObject(refused);
  });
});

describe('until when', () => {
  it('takes a time before the demo ends, in a new post, an edit and a move', async () => {
    const refused = { status: 422, code: 'guest_time_limit', detail: GUEST_MESSAGES.timeLimit };
    for (const mode of ['at', 'draft']) expect(await problem(await post({ schedule: { mode, at: inHours(24.1) } }))).toMatchObject({ ...refused, errors: [{ path: 'schedule.at' }] });
    const { pieceId, deliveryIds } = await made(await post({ schedule: { mode: 'at', at: inHours(23.9) } }));
    expect(await problem(await send('PATCH', `/api/pieces/${pieceId}`, { expectedContentVersion: 1, schedule: { mode: 'at', at: inHours(30) } }))).toMatchObject(refused);
    const move = (at: string) => send('POST', `/api/deliveries/${deliveryIds[0]}/actions`, { action: 'reschedule', at });
    expect(await problem(await move(inHours(24.1)))).toMatchObject({ ...refused, errors: [{ path: 'at' }] });
    expect((await move(inHours(2))).status).toBe(200);
  });
});

describe('how many', () => {
  it(`takes ${GUEST_POSTS_MAX} posts, also when many come at once; deleting one makes room`, async () => {
    // The two examples are there and do not count.
    expect(listDeliveriesResponseSchema.parse(await (await send('GET', '/api/deliveries')).json()).items).toHaveLength(2);
    const answers = await Promise.all(Array.from({ length: GUEST_POSTS_MAX + 5 }, () => post()));
    expect(answers.filter((r) => r.status === 201)).toHaveLength(GUEST_POSTS_MAX);
    for (const r of answers.filter((x) => x.status !== 201)) expect(await problem(r)).toMatchObject({ status: 409, code: 'guest_post_limit', detail: GUEST_MESSAGES.postLimit });
    expect(await countPosts()).toBe(GUEST_POSTS_MAX);

    const { pieceId } = await made(answers.find((r) => r.status === 201) as Response);
    // Editing is not adding.
    expect((await send('PATCH', `/api/pieces/${pieceId}`, { expectedContentVersion: 1, text: 'Changed' })).status).toBe(200);
    expect((await send('DELETE', `/api/pieces/${pieceId}`)).status).toBe(204);
    expect((await post()).status).toBe(201);
    expect((await post()).status).toBe(409);
    expect(await countPosts()).toBe(GUEST_POSTS_MAX);
  });

  it('adds nothing to a demo that ends in the middle of a request', async () => {
    // The session check passed with the demo still running; it ends before the post is written.
    const res = await tdb()
      .dbs.owner.transaction()
      .execute(async (trx) => {
        await sql`select email from guest where email = (select email from user where id = ${guest.userId}) for update`.execute(trx);
        const waiting = post();
        await new Promise((resolve) => setTimeout(resolve, 300));
        await sql`update guest set expires_at = now(3) where email = (select email from user where id = ${guest.userId})`.execute(trx);
        return { waiting };
      });
    expect(await problem(await res.waiting)).toMatchObject({ status: 401, code: 'guest_demo_ended' });
    expect(await countPosts()).toBe(0);
  });
});

describe('how often', () => {
  it(`takes ${GUEST_WRITES_PER_MINUTE} changes a minute from one guest, and no other guest waits for them`, async () => {
    const other = guest;
    await useGuest();
    const read = (who: TestGuest = guest) => send('POST', '/api/notifications/read', { all: true }, who);
    for (let i = 0; i < GUEST_WRITES_PER_MINUTE; i++) expect((await read()).status).toBe(200);
    const refused = await read();
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await problem(refused)).toMatchObject({ status: 429, code: 'rate_limited', detail: GUEST_MESSAGES.tooManyChanges });
    // Reading goes on, and so does everyone else.
    expect((await send('GET', '/api/me')).status).toBe(200);
    expect((await read(other)).status).toBe(200);
    clockAhead = 61_000;
    expect((await read()).status).toBe(200);
  });
});

describe('deleting a post', () => {
  it('leaves nothing of it anywhere, and everything else as it was', async () => {
    const keep = await made(await post({ text: 'Keep me', targets: channels.slice(0, 2).map((channelId) => ({ channelId })), schedule: { mode: 'now' } }));
    const gone = await made(await post({ text: 'Delete me', targets: channels.slice(0, 2).map((channelId) => ({ channelId })), schedule: { mode: 'now' }, clientRef: 'guest/1' }));
    await publish(tdb(), ta, published(tdb(), [...keep.deliveryIds, ...gone.deliveryIds]));
    await projectPendingEvents(tdb().dbs.worker);
    const states = await owner().selectFrom('delivery').select('state').where('workspace_id', '=', guest.workspaceId).where('piece_id', 'in', [keep.pieceId, gone.pieceId]).execute();
    expect(states.map((d) => d.state)).toEqual(['published', 'published', 'published', 'published']);

    /** Rows of the guest's workspace that mention any of these ids, by table. */
    const mentions = async (ids: string[]) => {
      const out: Record<string, number> = {};
      for (const table of TENANT_TABLES) {
        const rows = await owner().selectFrom(table).selectAll().where('workspace_id', '=', guest.workspaceId).execute();
        const n = rows.filter((r) => ids.some((id) => JSON.stringify(r).includes(id))).length;
        if (n > 0) out[table] = n;
      }
      return out;
    };
    const idsOf = async (p: { pieceId: string; deliveryIds: string[] }) => {
      const parts = await owner().selectFrom('part').select('id').where('workspace_id', '=', guest.workspaceId).where('delivery_id', 'in', p.deliveryIds).execute();
      return [p.pieceId, ...p.deliveryIds, ...parts.map((x) => x.id)];
    };
    const [goneIds, keepIds] = [await idsOf(gone), await idsOf(keep)];
    const before = await mentions(goneIds);
    expect(Object.keys(before)).toEqual(expect.arrayContaining(['piece', 'delivery', 'variant', 'part', 'attempt', 'delivery_state_change', 'event', 'engine_timer', 'piece_client_ref', 'sandbox_post', 'sandbox_part']));
    const kept = await mentions(keepIds);

    expect((await send('DELETE', `/api/pieces/${gone.pieceId}`)).status).toBe(204);
    expect(await mentions(goneIds)).toEqual({});
    expect(await mentions(keepIds)).toEqual(kept);
    // No notification is left pointing at an event that is gone.
    const notes = await owner().selectFrom('notification').leftJoin('event', 'event.id', 'notification.event_id').select('event.id').where('notification.workspace_id', '=', guest.workspaceId).execute();
    expect(notes.every((n) => n.id !== null)).toBe(true);

    expect((await send('DELETE', `/api/pieces/${gone.pieceId}`)).status).toBe(404);
    // The publisher goes on: its leftover checks of the deleted post find nothing and hurt nobody.
    await publish(tdb(), ta, 1_500);
  });

  it('waits while the post is being sent or checked', async () => {
    const { pieceId, deliveryIds } = await made(await post({ targets: [{ channelId: channels[1] }], schedule: { mode: 'now' } }));
    // The first request of a post on "Demo: unreliable" loses its reply; the check follows seconds later.
    const outcomes = async () => (await owner().selectFrom('attempt').select('outcome').where('workspace_id', '=', guest.workspaceId).execute()).map((a) => a.outcome);
    const publishing = publish(tdb(), ta, async () => (await outcomes()).includes('reconciled_found'));
    await expect.poll(outcomes, { timeout: 50_000, interval: 25 }).toEqual(['unknown']);
    expect(await problem(await send('DELETE', `/api/pieces/${pieceId}`))).toMatchObject({ status: 409, code: 'publishing_in_progress' });
    expect(await owner().selectFrom('delivery').select('id').where('id', '=', deliveryIds[0] as string).execute()).toHaveLength(1);
    await publishing;
    expect(await outcomes()).toEqual(['reconciled_found']);
    expect((await send('DELETE', `/api/pieces/${pieceId}`)).status).toBe(204);
  });

  it('leaves an unread event alone, so nobody’s notifications wait', async () => {
    const first = await made(await post({ schedule: { mode: 'now' } }));
    await publish(tdb(), ta, published(tdb(), first.deliveryIds));
    await projectPendingEvents(tdb().dbs.worker);
    const { deliveryIds } = await made(await post({ schedule: { mode: 'now' } }));
    await publish(tdb(), ta, published(tdb(), deliveryIds));
    const { last_seq: read } = await owner().selectFrom('outbox_cursor').select('last_seq').executeTakeFirstOrThrow();
    const events = () => owner().selectFrom('event').select(['id', 'seq']).where('subject_id', '=', deliveryIds[0] as string).orderBy('seq').execute();
    const unread = (await events()).filter((e) => Number(e.seq) > Number(read));
    expect(unread.length).toBeGreaterThan(0);
    const second = (await owner().selectFrom('delivery').select('piece_id').where('id', '=', deliveryIds[0] as string).executeTakeFirstOrThrow()).piece_id;
    expect((await send('DELETE', `/api/pieces/${second}`)).status).toBe(204);
    expect((await send('DELETE', `/api/pieces/${first.pieceId}`)).status).toBe(204);
    expect(await events()).toEqual(unread);
    // The projector goes past them at once instead of waiting for a gap to close.
    expect(await projectPendingEvents(tdb().dbs.worker)).toBeGreaterThan(0);
  });

  it('opens at most two extra database connections, however many deletes come at once', async () => {
    const posts = await Promise.all(Array.from({ length: 12 }, async () => made(await post())));
    let most = 0;
    let watching = true;
    const watch = (async () => {
      while (watching) {
        const r = await sql<{ n: number }>`select count(*) as n from information_schema.processlist where db = database()`.execute(owner());
        most = Math.max(most, Number(r.rows[0]?.n));
      }
    })();
    const idle = Number((await sql<{ n: number }>`select count(*) as n from information_schema.processlist where db = database()`.execute(owner())).rows[0]?.n);
    const statuses = (await Promise.all(posts.map((p) => send('DELETE', `/api/pieces/${p.pieceId}`)))).map((r) => r.status);
    watching = false;
    await watch;
    // Some were told to wait a moment; nothing broke, and nothing was half deleted.
    expect(new Set(statuses)).toEqual(new Set([204, 429]));
    expect(await countPosts()).toBe(statuses.filter((s) => s === 429).length);
    expect(idle).toBeGreaterThan(0);
    // The website's own pool, the test's, and two more.
    expect(most).toBeLessThanOrEqual(10 + 5 + 2);
    for (const p of posts) expect([204, 404]).toContain((await send('DELETE', `/api/pieces/${p.pieceId}`)).status);
    expect(await countPosts()).toBe(0);
  });

  it('two requests to delete the same post, one while it is edited: no error, nothing left', async () => {
    const { pieceId } = await made(await post());
    const answers = await Promise.all([
      send('DELETE', `/api/pieces/${pieceId}`),
      send('PATCH', `/api/pieces/${pieceId}`, { expectedContentVersion: 1, text: 'Edited at the same time' }),
      send('DELETE', `/api/pieces/${pieceId}`),
    ]);
    expect(answers.map((r) => r.status).every((s) => [200, 204, 404, 429].includes(s))).toBe(true);
    expect(answers.filter((r) => r.status === 204)).toHaveLength(1);
    expect(await countPosts()).toBe(0);
  });

  it('ends with the demo', async () => {
    const { pieceId } = await made(await post());
    await endGuestAt(tdb(), guest.userId);
    expect(await problem(await send('DELETE', `/api/pieces/${pieceId}`))).toMatchObject({ status: 401, code: 'guest_demo_ended' });
  });
});
