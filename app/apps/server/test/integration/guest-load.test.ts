/**
 * Real posts stay on time while guests are busy (ADR 0023 §8). Every place of the demo is taken, and
 * every guest's posts are due at the same moment as a real one, which is the last in line. The
 * publisher takes the first due post of every workspace before anyone's second (engine.md §6), so
 * the real one waits for a moment and never for the whole crowd.
 *
 * What is checked is that order, which is the same on every computer. The seconds are only printed.
 *
 * GUEST_LOAD_POSTS says how many posts each guest has, on all three channels (default 2; 20 is the
 * most the limits allow, 3,000 deliveries at once).
 */
import { GUEST_DEMOS_MAX, GUEST_STARTS_PER_MINUTE } from '@cloudclipp/shared';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDatabase } from '../helpers/db';
import { jsonInit, signUp, type TestApp } from '../helpers/fixtures';
import { ageGuests, guestApp, publish, startGuest, type TestGuest } from '../helpers/guests';
import { published } from '../helpers/publisher';

const POSTS = Number(process.env.GUEST_LOAD_POSTS ?? 2);

const tdb = useTestDatabase();
let ta: TestApp;
let owner = '';
let ownerChannel = '';

const send = (cookie: string, method: string, path: string, body?: unknown): Promise<Response> => Promise.resolve(ta.app.request(path, jsonInit(ta.deps, method, body, cookie)));

async function schedule(cookie: string, text: string, channelIds: string[]): Promise<string[]> {
  const at = new Date(Date.now() + 60 * 60_000);
  const res = await send(cookie, 'POST', '/api/pieces', { text, targets: channelIds.map((channelId) => ({ channelId })), schedule: { mode: 'at', at: at.toISOString() } });
  expect(res.status, await res.clone().text()).toBe(201);
  return ((await res.json()) as { results: { deliveryId: string }[] }).results.map((r) => r.deliveryId);
}

/** Makes everything that is scheduled due at this moment, as at a full minute, when cron starts the publisher. */
async function allDueNow(): Promise<Date> {
  const due = new Date();
  await sql`update delivery set due_at = ${due}, prepare_at = ${due}, occurrence_at = ${due} where state = 'scheduled'`.execute(tdb().dbs.owner);
  return due;
}

/** Publishes until this post is out, and says when its request left. */
async function sentAt(deliveryId: string): Promise<Date> {
  const isOut = published(tdb(), [deliveryId]);
  await publish(tdb(), ta, isOut);
  expect(await isOut()).toBe(true);
  const [attempt, ...more] = await requests().where('p.delivery_id', '=', deliveryId).execute();
  expect(more).toEqual([]);
  return attempt?.at as Date;
}

/** Every request that has left for the platform. */
const requests = () =>
  tdb()
    .dbs.owner.selectFrom('attempt as a')
    .innerJoin('part as p', (j) => j.onRef('p.workspace_id', '=', 'a.workspace_id').onRef('p.id', '=', 'a.part_id'))
    .select(['a.workspace_id as workspace', 'a.dispatched_at as at']);

beforeAll(async () => {
  ta = guestApp(tdb());
  owner = await signUp(ta);
  const res = await send(owner, 'POST', '/api/connect/sandbox', { displayName: 'The real one', profile: 'reliable', idempotency: 'native_key' });
  expect(res.status, await res.clone().text()).toBe(201);
  ownerChannel = ((await res.json()) as { channel: { id: string } }).channel.id;
});

describe('a real post due at the same moment as every guest’s', () => {
  it('goes out before anyone’s second round', { timeout: 600_000 }, async () => {
    const [alone = ''] = await schedule(owner, 'On my own', [ownerChannel]);
    const dueAlone = await allDueNow();
    const before = (await sentAt(alone)).getTime() - dueAlone.getTime();

    const guests: TestGuest[] = [];
    while (guests.length < GUEST_DEMOS_MAX) {
      guests.push(...(await Promise.all(Array.from({ length: GUEST_STARTS_PER_MINUTE }, () => startGuest(ta)))));
      await ageGuests(tdb());
    }
    await Promise.all(
      guests.map(async (guest) => {
        const channels = ((await (await send(guest.cookie, 'GET', '/api/channels')).json()) as { items: { id: string }[] }).items.map((c) => c.id);
        expect(channels).toHaveLength(3);
        for (let i = 0; i < POSTS; i++) await schedule(guest.cookie, `Guest post ${i}`, channels);
      }),
    );
    // Made last, so it is behind every guest's post of the same moment.
    const [real = ''] = await schedule(owner, 'The real one', [ownerChannel]);
    const due = await allDueNow();
    const left = await sentAt(real);

    const ahead = await requests().where('a.workspace_id', 'in', guests.map((g) => g.workspaceId)).where('a.dispatched_at', '<', left).execute();
    const perGuest = guests.map((g) => ahead.filter((r) => r.workspace === g.workspaceId).length);
    console.info(`real post: ${before} ms after its time on its own, ${left.getTime() - due.getTime()} ms with ${guests.length * 3 * POSTS} guest posts due, ${ahead.length} of which went first (at most ${Math.max(...perGuest)} of one guest)`);
    expect(ahead.length).toBeLessThan(guests.length * 2);
  });
});
