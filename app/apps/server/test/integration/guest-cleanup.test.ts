/**
 * What is left of a guest after their demo (ADR 0023 §6): nothing, and nobody else notices.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { listChannelsResponseSchema, type DeliveryState } from '@cloudclipp/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cleanUpGuests, GUESTS_PER_RUN } from '../../src/auth/guest-cleanup';
import { removeUser, UserDeleteBlockedError } from '../../src/auth/remove-user';
import { serviceCore } from '../../src/engine/service';
import { projectPendingEvents } from '../../src/events/projector';
import { emitEvent } from '../../src/events/index';
import { useTestDatabase } from '../helpers/db';
import { jsonInit, signUp, type TestApp } from '../helpers/fixtures';
import { ageGuests, endGuestAt, guestApp, publish, startGuest, type TestGuest } from '../helpers/guests';
import { published } from '../helpers/publisher';

const tdb = useTestDatabase();
const owner = () => tdb().dbs.owner;
let dataDir: string;
let ta: TestApp;
let ownerCookie: string;
let ownerWorkspace: string;

const send = (cookie: string, method: string, path: string, body?: unknown) => Promise.resolve(ta.app.request(path, jsonInit(ta.deps, method, body, cookie)));
const deps = () => ({ db: tdb().dbs.worker, core: serviceCore(ta.deps), media: ta.deps.media, log: ta.deps.log });
const cleanUp = (opts?: Parameters<typeof cleanUpGuests>[1]) => cleanUpGuests(deps(), opts);

async function newGuest(): Promise<TestGuest> {
  await ageGuests(tdb());
  return startGuest(ta);
}

async function channelsOf(cookie: string): Promise<string[]> {
  return listChannelsResponseSchema.parse(await (await send(cookie, 'GET', '/api/channels')).json()).items.map((c) => c.id);
}

/** Posts now to the guest's three channels (0 reliable, 1 unreliable, 2 rate limited), or to those named. */
async function post(who: TestGuest, which: number[] = [0, 1, 2]): Promise<string[]> {
  const channels = await channelsOf(who.cookie);
  const res = await send(who.cookie, 'POST', '/api/pieces', { text: 'To be deleted', targets: which.map((i) => ({ channelId: channels[i] })), schedule: { mode: 'now' }, clientRef: 'guest/1' });
  expect(res.status).toBe(201);
  return ((await res.json()) as { results: { deliveryId: string }[] }).results.map((r) => r.deliveryId);
}

/** Every row of every table of the database, as text. */
async function everything(): Promise<Map<string, string[]>> {
  const tables = await sql<{ name: string }>`select table_name as name from information_schema.tables where table_schema = database() and table_type = 'BASE TABLE'`.execute(owner());
  const out = new Map<string, string[]>();
  for (const { name } of tables.rows) out.set(name, (await sql`select * from ${sql.table(name)}`.execute(owner())).rows.map((r) => JSON.stringify(r)));
  return out;
}

/** The tables that hold a row mentioning any of these ids. */
async function whereIs(ids: string[]): Promise<string[]> {
  return [...(await everything())].filter(([, rows]) => rows.some((r) => ids.some((id) => r.includes(id)))).map(([table]) => table).sort();
}

async function idsOf(who: TestGuest): Promise<string[]> {
  const { email } = await owner().selectFrom('user').select('email').where('id', '=', who.userId).executeTakeFirstOrThrow();
  return [who.userId, who.workspaceId, email, ...(await channelsOf(who.cookie))];
}

/** Puts the guest's one post into the publisher's hands, as if a publisher were at work on it, and says how it goes on. */
async function inFlight(who: TestGuest) {
  const { id: deliveryId } = await owner().selectFrom('delivery').select('id').where('workspace_id', '=', who.workspaceId).where('state', '=', 'scheduled').executeTakeFirstOrThrow();
  const { id: partId } = await owner().selectFrom('part').select('id').where('delivery_id', '=', deliveryId).executeTakeFirstOrThrow();
  const state = (to: DeliveryState) => owner().updateTable('delivery').set({ state: to }).where('id', '=', deliveryId).execute();
  await state('publishing');
  await sql`insert into attempt (workspace_id, part_id, attempt_no, idem_key, outcome, dispatched_at, deadline_at) values (${who.workspaceId}, ${partId}, 1, ${`cc:${partId}`}, 'dispatching', now(3), now(3))`.execute(owner());
  return { state, outcome: (to: 'unknown' | 'reconciled_found') => sql`update attempt set outcome = ${to} where part_id = ${partId}`.execute(owner()) };
}

const alive = async (who: TestGuest) => (await owner().selectFrom('user').select('id').where('id', '=', who.userId).execute()).length === 1;

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'cc-guest-clean-'));
  ta = guestApp(tdb(), { env: { DATA_DIR: dataDir } });
  ownerCookie = await signUp(ta);
  ownerWorkspace = (await owner().selectFrom('member').select('workspace_id').executeTakeFirstOrThrow()).workspace_id;
  // Something of the owner's in most tables, so "untouched" means something.
  const channelId = ((await (await send(ownerCookie, 'POST', '/api/connect/sandbox', { displayName: 'Mine', profile: 'reliable', idempotency: 'native_key' })).json()) as { channel: { id: string } }).channel.id;
  expect((await send(ownerCookie, 'POST', '/api/pieces', { text: 'The owner’s post', targets: [{ channelId }], schedule: { mode: 'now' }, clientRef: 'owner/1' })).status).toBe(201);
  expect((await send(ownerCookie, 'POST', '/api/campaigns', { name: 'A campaign' })).status).toBe(201);
  expect((await send(ownerCookie, 'POST', '/api/api-keys', { name: 'A key', scopes: ['read'] })).status).toBe(201);
});
afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});
beforeEach(async () => {
  // Leftovers of the test before.
  await sql`update guest set expires_at = now(3) - interval 1 second`.execute(owner());
  await cleanUp({ limit: 50 });
});

describe('a publisher’s run', () => {
  it('publishes, then deletes the ended guest: no row is left in any table, and nobody else’s changed', async () => {
    const [gone, stays] = [await newGuest(), await newGuest()];
    const [reliable = '', unreliable = '', limited = ''] = await post(gone);
    const sent = published(tdb(), [reliable, unreliable, ...(await post(stays, [0]))]);
    // "Demo: rate limited" was told to wait half a minute: the guest leaves in the middle of that.
    const waits = async () => (await owner().selectFrom('delivery').select('id').where('id', '=', limited).where('state', '=', 'retry_wait').execute()).length === 1;
    await publish(tdb(), ta, async () => (await waits()) && (await sent()));
    expect([await waits(), await sent()]).toEqual([true, true]);
    const ids = await idsOf(gone);
    // It was everywhere: the account, the posts and their history, the pretend platform, the rate counters.
    expect(await whereIs(ids)).toEqual(
      expect.arrayContaining(['attempt', 'channel', 'delivery', 'delivery_state_change', 'event', 'guest', 'member', 'part', 'piece', 'piece_client_ref', 'rate_bucket', 'sandbox_part', 'sandbox_post', 'session', 'user', 'variant', 'workspace']),
    );
    await endGuestAt(tdb(), gone.userId);
    const mine = (rows: Map<string, string[]>) => [...rows].map(([table, list]) => [table, list.filter((r) => !ids.some((id) => r.includes(id)))] as const).filter(([table]) => !['outbox_cursor', 'maintenance_run', 'engine_wake', 'engine_timer'].includes(table));
    // Settle what this run itself would change for the others (their notifications).
    await projectPendingEvents(tdb().dbs.worker);
    const before = mine(await everything());

    await publish(tdb(), ta, 300);

    expect(await whereIs(ids)).toEqual([]);
    expect(mine(await everything())).toEqual(before);
    expect((await send(stays.cookie, 'GET', '/api/me')).status).toBe(200);
    expect((await send(gone.cookie, 'GET', '/api/me')).status).toBe(401);
  });

  it('deletes ended demos also after guest login was switched off, and never a running one', async () => {
    const [ended, running] = [await newGuest(), await newGuest()];
    await endGuestAt(tdb(), ended.userId);
    const off = { app: ta.app, deps: { ...ta.deps, config: { ...ta.deps.config, guestLogin: false, ENABLE_GUEST_LOGIN: false } } };
    await publish(tdb(), off, 300);
    expect([await alive(ended), await alive(running)]).toEqual([false, true]);
  });
});

describe('a post in flight', () => {
  it('holds its guest back until it is settled, and nobody else', async () => {
    const [busy, idle] = [await newGuest(), await newGuest()];
    await post(busy, [1]);
    const flight = await inFlight(busy);
    const attempts = async () => (await owner().selectFrom('attempt').select('outcome').where('workspace_id', '=', busy.workspaceId).execute()).map((a) => a.outcome);
    await endGuestAt(tdb(), busy.userId);
    await endGuestAt(tdb(), idle.userId);
    // The request is on its way.
    expect(await cleanUp()).toEqual({ removed: 1, waiting: 1, failed: 0 });
    expect([await alive(busy), await alive(idle)]).toEqual([true, false]);
    // Its reply was lost: the record of it stays until the publisher has settled it, whatever state the post is in.
    await flight.outcome('unknown');
    for (const state of ['publishing', 'retry_wait', 'published'] as const) {
      await flight.state(state);
      expect(await cleanUp()).toEqual({ removed: 0, waiting: 1, failed: 0 });
      expect(await attempts()).toEqual(['unknown']);
    }
    // The website shows none of it any more, and lets nobody back in.
    expect((await send(busy.cookie, 'GET', '/api/me')).status).toBe(401);
    await flight.outcome('reconciled_found');
    expect(await cleanUp()).toEqual({ removed: 1, waiting: 0, failed: 0 });
    expect(await alive(busy)).toBe(false);
  });

  it('is finished first, and its guest deleted at the end of the same run', async () => {
    const guest = await newGuest();
    await post(guest, [1]);
    const unsettled = async () => (await owner().selectFrom('attempt').select('id').where('workspace_id', '=', guest.workspaceId).where('outcome', 'in', ['dispatching', 'unknown']).execute()).length;
    const publishing = publish(tdb(), ta, 10_000);
    await expect.poll(unsettled, { timeout: 9_000, interval: 25 }).toBe(1);
    await endGuestAt(tdb(), guest.userId);
    await publishing;
    // One run is enough, except on a very busy computer: there the next one settles the post.
    for (let runs = 1; runs < 4 && (await unsettled()) > 0; runs++) {
      expect(await alive(guest)).toBe(true);
      await publish(tdb(), ta, 10_000);
    }
    expect(await alive(guest)).toBe(false);
  });

  it('one that waits for a person does not hold a guest back, but still does an invited user', async () => {
    const guest = await newGuest();
    await post(guest, [0]);
    const flight = await inFlight(guest);
    await flight.outcome('unknown');
    await flight.state('needs_review');

    const endSessions = async () => undefined;
    // As for an invited user (the owner answers for them): refused, and the post keeps its state for the next try.
    await expect(removeUser({ ...deps(), endSessions }, guest.userId)).rejects.toThrow(UserDeleteBlockedError);
    await flight.state('needs_review');
    await endGuestAt(tdb(), guest.userId);
    expect(await cleanUp()).toMatchObject({ removed: 1, waiting: 0 });
    expect(await alive(guest)).toBe(false);
  });
});

describe('one run', () => {
  it(`deletes at most ${GUESTS_PER_RUN}; the next goes on`, async () => {
    const guests = await Promise.all(Array.from({ length: GUESTS_PER_RUN + 2 }, async () => startGuest(ta)));
    await Promise.all(guests.map((g) => endGuestAt(tdb(), g.userId)));
    expect((await cleanUp()).removed).toBe(GUESTS_PER_RUN);
    expect((await cleanUp()).removed).toBe(2);
    expect(await cleanUp()).toEqual({ removed: 0, waiting: 0, failed: 0 });
  });

  it('begins no guest when its time is up', async () => {
    await endGuestAt(tdb(), (await newGuest()).userId);
    expect((await cleanUp({ budgetMs: 0 })).removed).toBe(0);
    expect((await cleanUp()).removed).toBe(1);
  });

  it('goes on after an error, and tries that guest again next time', async () => {
    const [bad, good] = [await newGuest(), await newGuest()];
    await endGuestAt(tdb(), bad.userId);
    await endGuestAt(tdb(), good.userId);
    await sql.raw(`create trigger test_no_delete before delete on user for each row begin if old.id = '${bad.userId}' then signal sqlstate '45000' set message_text = 'not today'; end if; end`).execute(owner());
    try {
      expect(await cleanUp()).toEqual({ removed: 1, waiting: 0, failed: 1 });
      expect([await alive(bad), await alive(good)]).toEqual([true, false]);
      // Half deleted, and still no way in.
      expect((await send(bad.cookie, 'GET', '/api/me')).status).toBe(401);
    } finally {
      await sql.raw('drop trigger test_no_delete').execute(owner());
    }
    expect(await cleanUp()).toEqual({ removed: 1, waiting: 0, failed: 0 });
    expect(await whereIs([bad.userId, bad.workspaceId])).toEqual([]);
  });

  it('two at once do no harm', async () => {
    const guests = [await newGuest(), await newGuest(), await newGuest()];
    for (const g of guests) await endGuestAt(tdb(), g.userId);
    const runs = await Promise.all([cleanUp(), cleanUp()]);
    expect(runs.map((r) => r.waiting)).toEqual([0, 0]);
    await cleanUp();
    for (const g of guests) expect(await whereIs([g.userId, g.workspaceId])).toEqual([]);
  });

  it('leaves no gap that other people’s notifications would wait at', async () => {
    const guest = await newGuest();
    await projectPendingEvents(tdb().dbs.worker);
    // An event of the guest nobody has read yet, then one of the owner's.
    await emitEvent(tdb().dbs.owner, { type: 'delivery.failed', subjectKind: 'delivery', subjectId: null, workspaceId: guest.workspaceId, payload: { reason: 'the guest’s' } });
    await endGuestAt(tdb(), guest.userId);
    await cleanUp();
    await emitEvent(tdb().dbs.owner, { type: 'delivery.failed', subjectKind: 'delivery', subjectId: null, workspaceId: ownerWorkspace, payload: { reason: 'the owner’s' } });
    await projectPendingEvents(tdb().dbs.worker);
    const news = await owner().selectFrom('notification').select('body').where('workspace_id', '=', ownerWorkspace).where('body', '=', 'the owner’s').execute();
    expect(news).toHaveLength(1);
  });

  it('forgets the place of a start that failed, after an hour', async () => {
    await sql`insert into guest (email, created_at, expires_at) values ('old@guest.invalid', now(3) - interval 61 minute, now(3) + interval 22 hour), ('new@guest.invalid', now(3) - interval 2 minute, now(3) + interval 23 hour)`.execute(owner());
    await cleanUp();
    expect((await owner().selectFrom('guest').select('email').execute()).map((g) => g.email)).toEqual(['new@guest.invalid']);
  });
});
