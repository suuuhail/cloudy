/**
 * Starting and ending a guest demo (ADR 0023 §2 to §4, §6), through the real app and the real
 * sign-in library: who gets in, what they get, and when it is over.
 */
import { sql } from 'kysely';
import { GUEST_DEMOS_MAX, GUEST_MESSAGES, installStatusResponseSchema, meResponseSchema, problemDetailsSchema, TIMEZONE_HEADER } from '@cloudclipp/shared';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensureUserWorkspace } from '../../src/auth/workspace';
import { databaseInfoOf } from '../../src/db/pool';
import { useTestDatabase } from '../helpers/db';
import { cookieFrom, createTestApp, jsonInit, testConfig, type TestApp } from '../helpers/fixtures';
import { ageGuests, endGuestAt, guestApp, requestGuest, startGuest, type TestGuest } from '../helpers/guests';

const tdb = useTestDatabase();
const owner = () => tdb().dbs.owner;
const OWNER = { email: 'owner@example.com', password: 'correct-horse-battery' };

let ta: TestApp;
beforeAll(() => {
  ta = guestApp(tdb());
});

const get = (ta: TestApp, path: string, cookie?: string) => Promise.resolve(ta.app.request(path, cookie ? { headers: { cookie } } : {}));
const problem = async (res: Response) => problemDetailsSchema.parse(await res.json());
const install = async (ta: TestApp) => installStatusResponseSchema.parse(await (await get(ta, '/api/install')).json());
const count = async (table: 'user' | 'guest' | 'session' | 'workspace'): Promise<number> => Number((await owner().selectFrom(table).select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow()).n);

/** Guest rows with their users, written straight into the tables (starting 50 for real would take minutes). */
async function fillDemo(n: number, opts: { withUser: boolean; ageMinutes: number; hoursLeft: number }): Promise<void> {
  for (let i = 0; i < n; i++) {
    const id = `filler-${opts.withUser}-${opts.hoursLeft}-${i}`;
    const email = `${id}@guest.invalid`;
    await sql`insert into guest (email, created_at, expires_at) values (${email}, now(3) - interval ${opts.ageMinutes} minute, now(3) + interval 1 hour)`.execute(owner());
    if (opts.withUser) await sql`insert into user (id, name, email, emailVerified, isAnonymous) values (${id}, 'Guest', ${email}, 0, 1)`.execute(owner());
    await sql`update guest set expires_at = now(3) + interval ${opts.hoursLeft} hour where email = ${email}`.execute(owner());
  }
}

describe('before there is an owner', () => {
  it('guest login does not exist, and nobody becomes the owner through it', async () => {
    expect((await install(ta)).guestLogin).toBe(false);
    const res = await requestGuest(ta);
    expect(res.status).toBe(404);
    expect((await problem(res)).code).toBe('not_found');
    expect([await count('user'), await count('guest')]).toEqual([0, 0]);
  });

  it('the database itself refuses a guest without an owner, a place, or time left', async () => {
    const insert = (email: string) => sql`insert into user (id, name, email, emailVerified, isAnonymous) values (${email.slice(0, 20)}, 'Guest', ${email}, 0, 1)`.execute(owner());
    await sql`insert into guest (email, expires_at) values ('early@guest.invalid', now(3) + interval 1 hour)`.execute(owner());
    await expect(insert('early@guest.invalid')).rejects.toThrow(/a guest needs an owner and a place in the demo/);
    expect(await owner().selectFrom('install_owner').selectAll().execute()).toEqual([]);

    // The first account becomes the owner. Asking to be a guest at an ordinary sign-up changes nothing.
    const signedUp = await ta.app.request('/api/auth/sign-up/email', jsonInit(ta.deps, 'POST', { name: 'Owner', ...OWNER, isAnonymous: true }));
    expect(signedUp.status).toBe(200);
    const first = await owner().selectFrom('user').select(['id', 'isAnonymous']).executeTakeFirstOrThrow();
    expect(first.isAnonymous).toBe(false);
    expect(meResponseSchema.parse(await (await get(ta, '/api/me', cookieFrom(signedUp))).json())).toMatchObject({ isGuest: false, isOwner: true });

    await expect(insert('nobody@guest.invalid')).rejects.toThrow(/a guest needs an owner and a place/);
    await sql`insert into guest (email, expires_at) values ('late@guest.invalid', now(3) - interval 1 second)`.execute(owner());
    await expect(insert('late@guest.invalid')).rejects.toThrow(/a guest needs an owner and a place/);
    // With all three, the guest is let in and the owner stays who they were.
    await insert('early@guest.invalid');
    expect(await owner().selectFrom('install_owner').select('user_id').execute()).toEqual([{ user_id: first.id }]);
    await sql`delete from user where isAnonymous = 1`.execute(owner());
    await sql`delete from guest`.execute(owner());
  });
});

describe('with an owner', () => {
  let ownerCookie: string;
  const signIn = async () => cookieFrom(await ta.app.request('/api/auth/sign-in/email', jsonInit(ta.deps, 'POST', OWNER)));

  beforeEach(async () => {
    await ageGuests(tdb());
    ownerCookie ??= await signIn();
  });

  it('is off unless switched on: no button, no address, and an open demo stops', async () => {
    const guest = await startGuest(ta);
    expect((await get(ta, '/api/me', guest.cookie)).status).toBe(200);

    // The same database and secrets, guest login off (the owner changed the setting and redeployed).
    const settings: Record<string, string>[] = [{ ENABLE_GUEST_LOGIN: '' }, { ENABLE_GUEST_LOGIN: 'true', ENABLE_SANDBOX: 'false' }];
    for (const env of settings) {
      const config = testConfig(tdb(), { AUTH_SECRET: ta.deps.config.AUTH_SECRET, CLOUDCLIPP_KEK: ta.deps.config.CLOUDCLIPP_KEK, ...env });
      const off = createTestApp(tdb(), { config });
      expect((await install(off)).guestLogin).toBe(false);
      expect((await requestGuest(off)).status).toBe(404);
      const refused = await get(off, '/api/me', guest.cookie);
      expect(refused.status).toBe(401);
      expect((await problem(refused)).code).toBe('guest_demo_ended');
      // The owner notices nothing.
      expect((await get(off, '/api/me', ownerCookie)).status).toBe(200);
    }
    // Switched on again before the time is up, the demo is still there.
    expect((await get(ta, '/api/me', guest.cookie)).status).toBe(200);
  });

  it('gives a visitor a private workspace with three Sandbox channels and two examples', async () => {
    expect((await install(ta)).guestLogin).toBe(true);
    const res = await requestGuest(ta, { headers: { [TIMEZONE_HEADER]: 'Asia/Kolkata', 'user-agent': 'A browser' }, body: { name: 'Mallory', email: 'mallory@example.com', isAnonymous: false } });
    expect(res.status).toBe(200);
    // The answer holds no session token, and nothing the visitor sent was used.
    const text = await res.text();
    expect(text).not.toContain('token');
    expect(text).not.toContain('allory');
    const cookie = cookieFrom(res);

    const me = meResponseSchema.parse(await (await get(ta, '/api/me', cookie)).json());
    expect(me).toMatchObject({ isGuest: true, isOwner: false, campaignTools: false, workspace: { name: 'Guest demo', timezone: 'Asia/Kolkata' }, storage: { usedBytes: 0, limitMb: 0 }, user: { name: 'Guest' } });
    expect(me.user.email).toMatch(/^guest-[0-9a-f]{32}@guest\.invalid$/);
    const hoursLeft = (Date.parse(me.guestEndsAt ?? '') - Date.now()) / 3_600_000;
    expect(hoursLeft).toBeGreaterThan(23.9);
    expect(hoursLeft).toBeLessThanOrEqual(24.01);

    const channels = await owner().selectFrom('channel').select(['connector_id', 'display_name', 'settings', 'credential_id']).where('workspace_id', '=', me.workspace.id).orderBy('created_at').execute();
    expect(channels).toEqual([
      { connector_id: 'sandbox', display_name: 'Demo: reliable', settings: { profile: 'reliable', idempotency: 'native_key', scripted: true }, credential_id: null },
      { connector_id: 'sandbox', display_name: 'Demo: unreliable', settings: { profile: 'flaky', idempotency: 'record_key', scripted: true }, credential_id: null },
      { connector_id: 'sandbox', display_name: 'Demo: rate limited', settings: { profile: 'rate_limited', idempotency: 'native_key', scripted: true }, credential_id: null },
    ]);
    const drafts = await owner().selectFrom('delivery').select('state').where('workspace_id', '=', me.workspace.id).execute();
    expect(drafts).toEqual([{ state: 'draft' }, { state: 'draft' }]);

    // Nothing of the visitor is kept with the session; the owner's page is as before.
    const session = await owner().selectFrom('session').select(['ipAddress', 'userAgent']).where('userId', '=', me.user.id).executeTakeFirstOrThrow();
    expect([session.ipAddress || null, session.userAgent || null]).toEqual([null, null]);
    const mine = meResponseSchema.parse(await (await get(ta, '/api/me', ownerCookie)).json());
    expect(mine).toMatchObject({ isGuest: false, guestEndsAt: null, isOwner: true });
  });

  it('never makes six channels, however often the set-up runs', async () => {
    const guest = await startGuest(ta);
    const again = () => ensureUserWorkspace(tdb().dbs.app, { id: guest.userId, name: 'Guest' }, 'UTC', { defaultStorageLimitMb: 5 });
    const results = await Promise.all([again(), again(), again()]);
    expect(new Set(results.map((r) => r.workspaceId))).toEqual(new Set([guest.workspaceId]));
    expect(await owner().selectFrom('channel').select('id').where('workspace_id', '=', guest.workspaceId).execute()).toHaveLength(3);

    // A set-up that never happened (the program died right after making the user) is made up for by
    // the first request, with the three channels.
    const conn = await databaseInfoOf(owner()).openDedicated({ applicationName: 'cloudy-test-setup' });
    try {
      await conn.run("SET @cloudy_maintenance = 'on'");
      for (const table of ['delivery_state_change', 'part', 'delivery', 'variant', 'piece', 'channel', 'member']) await conn.run(`DELETE FROM ${table} WHERE workspace_id = ?`, [guest.workspaceId]);
      await conn.run('DELETE FROM workspace WHERE id = ?', [guest.workspaceId]);
    } finally {
      await conn.close();
    }
    expect(await owner().selectFrom('member').select('id').where('user_id', '=', guest.userId).execute()).toEqual([]);
    const me = meResponseSchema.parse(await (await get(ta, '/api/me', guest.cookie)).json());
    expect(me.workspace.id).not.toBe(guest.workspaceId);
    expect(me.storage.limitMb).toBe(0);
    expect(await owner().selectFrom('channel').select('id').where('workspace_id', '=', me.workspace.id).execute()).toHaveLength(3);
  });

  it('refuses a guest after the end time, also when the library has renewed the session', async () => {
    const guest = await startGuest(ta);
    // What the library does: 30 days, renewed on use.
    const session = async () => owner().selectFrom('session').select('expiresAt').where('userId', '=', guest.userId).executeTakeFirstOrThrow();
    expect((await session()).expiresAt.getTime() - Date.now()).toBeGreaterThan(29 * 86_400_000);

    await endGuestAt(tdb(), guest.userId);
    // Every request of an open page gets the same answer, not only the first.
    for (const res of await Promise.all([get(ta, '/api/me', guest.cookie), get(ta, '/api/deliveries', guest.cookie), get(ta, '/api/me', guest.cookie)])) {
      expect(res.status).toBe(401);
      expect(await problem(res)).toMatchObject({ code: 'guest_demo_ended', detail: GUEST_MESSAGES.ended });
    }
    expect((await session()).expiresAt.getTime()).toBeGreaterThan(Date.now());
    const seen = await get(ta, '/api/auth/get-session', guest.cookie);
    expect([seen.status, await seen.json()]).toEqual([200, null]);
  });

  it('counts a guest without a row as ended', async () => {
    const guest = await startGuest(ta);
    await sql`delete from guest where email = (select email from user where id = ${guest.userId})`.execute(owner());
    const res = await get(ta, '/api/me', guest.cookie);
    expect(res.status).toBe(401);
    expect((await problem(res)).code).toBe('guest_demo_ended');
  });

  it('goes on with a running demo, and starts a new one after an ended one', async () => {
    const guest = await startGuest(ta);
    const users = await count('user');
    const again = await requestGuest(ta, { cookie: guest.cookie });
    expect(again.status).toBe(200);
    expect(again.headers.getSetCookie()).toEqual([]);
    expect(await count('user')).toBe(users);

    await endGuestAt(tdb(), guest.userId);
    const next = await requestGuest(ta, { cookie: guest.cookie });
    expect(next.status).toBe(200);
    const nextId = ((await next.json()) as { user: { id: string } }).user.id;
    expect(nextId).not.toBe(guest.userId);
    expect((await get(ta, '/api/me', cookieFrom(next))).status).toBe(200);
  });

  it('End demo signs out and ends the demo for good', async () => {
    const guest = await startGuest(ta);
    const res = await ta.app.request('/api/auth/sign-out', jsonInit(ta.deps, 'POST', {}, guest.cookie));
    expect(res.status).toBe(200);
    expect((await get(ta, '/api/me', guest.cookie)).status).toBe(401);
    const left = await sql<{ ended: number }>`select expires_at <= now(3) as ended from guest where email = (select email from user where id = ${guest.userId})`.execute(owner());
    expect(left.rows).toEqual([{ ended: 1 }]);
    // The owner signing out ends nothing.
    const running = await sql<{ n: number }>`select count(*) as n from guest where expires_at > now(3)`.execute(owner());
    await ta.app.request('/api/auth/sign-out', jsonInit(ta.deps, 'POST', {}, ownerCookie));
    expect((await sql<{ n: number }>`select count(*) as n from guest where expires_at > now(3)`.execute(owner())).rows).toEqual(running.rows);
    ownerCookie = await signIn();
  });

  it('sends a signed-in user away', async () => {
    const res = await requestGuest(ta, { cookie: ownerCookie });
    expect(res.status).toBe(409);
    expect((await problem(res)).code).toBe('already_signed_in');
  });

  it('keeps guests off the Users page, and its actions away from them', async () => {
    const guest: TestGuest = await startGuest(ta);
    const page = (await (await get(ta, '/api/users', ownerCookie)).json()) as { users: { id: string }[] };
    expect(page.users).toHaveLength(1);
    for (const [method, path, body] of [
      ['POST', `/api/users/${guest.userId}/disable`, undefined],
      ['POST', `/api/users/${guest.userId}/enable`, undefined],
      ['POST', `/api/users/${guest.userId}/reset-link`, undefined],
      ['PUT', `/api/users/${guest.userId}/storage-limit`, { limitMb: 100 }],
      ['PUT', `/api/users/${guest.userId}/campaign-tools`, { enabled: true }],
      ['DELETE', `/api/users/${guest.userId}`, undefined],
    ] as const) {
      expect((await ta.app.request(path, jsonInit(ta.deps, method, body, ownerCookie))).status, `${method} ${path}`).toBe(404);
    }
    expect((await get(ta, '/api/me', guest.cookie)).status).toBe(200);
  });
});

describe('how many', () => {
  it('refuses the 51st demo and the 11th in a minute, and frees a place only when a guest is gone', async () => {
    await sql`delete from guest where email not in (select email from user)`.execute(owner());
    await ageGuests(tdb());
    // 50 places: those of the tests above, one that has ended and is not deleted yet, and running ones.
    const taken = await count('guest');
    await fillDemo(1, { withUser: true, ageMinutes: 10, hoursLeft: -1 });
    await fillDemo(GUEST_DEMOS_MAX - taken - 2, { withUser: true, ageMinutes: 10, hoursLeft: 5 });
    // A start that failed long ago takes no place.
    await fillDemo(3, { withUser: false, ageMinutes: 10, hoursLeft: 6 });

    const last = await startGuest(ta);
    const refused = await requestGuest(ta);
    expect(refused.status).toBe(503);
    expect(await problem(refused)).toMatchObject({ code: 'guest_demo_full', detail: GUEST_MESSAGES.full });
    // Ending a demo does not free its place at once: its data is still there.
    await endGuestAt(tdb(), last.userId);
    expect((await requestGuest(ta)).status).toBe(503);
    await sql`delete from user where id like 'filler-true-5-%'`.execute(owner());
    await sql`delete from guest where email like 'filler-true-5-%'`.execute(owner());

    // Ten a minute, all visitors together: one started above, nine more here.
    await fillDemo(9, { withUser: false, ageMinutes: 0, hoursLeft: 7 });
    const busy = await requestGuest(ta);
    expect(busy.status).toBe(429);
    expect(await problem(busy)).toMatchObject({ code: 'guest_demo_busy', detail: GUEST_MESSAGES.busy });
    await ageGuests(tdb());
    expect((await requestGuest(ta)).status).toBe(200);
  });

  it('gives the last place to one of several visitors who ask at the same moment', async () => {
    await sql`delete from guest where email not in (select email from user)`.execute(owner());
    await ageGuests(tdb());
    const taken = await count('guest');
    await sql`delete from guest where email like 'filler-%'`.execute(owner());
    await sql`delete from user where id like 'filler-%'`.execute(owner());
    await fillDemo(GUEST_DEMOS_MAX - 1 - (await count('guest')), { withUser: true, ageMinutes: 10, hoursLeft: 8 });
    expect(await count('guest')).toBe(GUEST_DEMOS_MAX - 1);
    expect(taken).toBeLessThan(GUEST_DEMOS_MAX);
    // Two copies of the website, as Hostinger may run.
    const copies = [guestApp(tdb()), guestApp(tdb())];
    const answers = await Promise.all(Array.from({ length: 6 }, (_, i) => requestGuest(copies[i % 2] as TestApp)));
    expect(answers.map((r) => r.status).sort()).toEqual([200, 503, 503, 503, 503, 503]);
  });
});
