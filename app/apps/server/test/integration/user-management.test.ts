/**
 * The owner's Users page (ADR 0009 §3), through the HTTP app:
 *
 * - disabling ends a user's sessions at once and stops sign-in; enabling lets them back in;
 * - the owner cannot disable, delete or cap their own account;
 * - a reset link sets a new password once and ends the old sessions;
 * - deleting a user waits while a post is in flight, cancels what it can, then removes exactly
 *   that user's rows and nothing of the owner's.
 *
 * See test/helpers/users.ts for why the invited-user tests are three files.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { WORKSPACE_DELETE_LATER, WORKSPACE_DELETE_ORDER } from '../../src/auth/remove-user';
import { toJson } from '../../src/db/index';
import { TENANT_TABLES } from '../../src/db/types';
import { useTestDatabase } from '../helpers/db';
import { cookieFrom, createTestApp, jsonInit, signUp, type TestApp } from '../helpers/fixtures';
import { makeInvite, meOf, problemCode, signIn } from '../helpers/users';

const tdb = useTestDatabase();

let ta: TestApp;
let owner = '';
let ownerWs = '';

const get = (path: string, cookie: string): Promise<Response> => Promise.resolve(ta.app.request(path, { headers: { cookie } }));
const send = (method: string, path: string, cookie: string, body?: unknown): Promise<Response> => Promise.resolve(ta.app.request(path, jsonInit(ta.deps, method, body, cookie)));

async function invitedUser(email: string, name: string): Promise<{ cookie: string; id: string; workspaceId: string }> {
  const inv = await makeInvite(ta, owner);
  const cookie = await signUp(ta, { email, name, invite: inv.code });
  const me = await meOf(ta, cookie);
  return { cookie, id: me.user.id, workspaceId: me.workspace.id };
}

beforeAll(async () => {
  ta = createTestApp(tdb());
  owner = await signUp(ta, { email: 'owner@example.com', name: 'Owner' });
  ownerWs = (await meOf(ta, owner)).workspace.id;
});

describe('disable, enable and reset links', () => {
  it('disabling ends the user’s sessions at once and stops sign-in; enabling lets them back in', async () => {
    const pat = await invitedUser('pat@example.com', 'Pat');

    expect((await send('POST', `/api/users/${pat.id}/disable`, owner)).status).toBe(204);
    expect((await get('/api/me', pat.cookie)).status).toBe(401);
    const denied = await signIn(ta, 'pat@example.com');
    expect(denied.status).toBe(403);
    expect(await tdb().dbs.owner.selectFrom('session').select('id').where('userId', '=', pat.id).execute()).toEqual([]);
    const listed = (await (await get('/api/users', owner)).json()) as { users: { id: string; disabled: boolean; isOwner: boolean }[] };
    expect(listed.users.find((u) => u.id === pat.id)).toMatchObject({ disabled: true, isOwner: false });
    expect(listed.users.filter((u) => u.isOwner)).toHaveLength(1);

    expect((await send('POST', `/api/users/${pat.id}/enable`, owner)).status).toBe(204);
    const back = await signIn(ta, 'pat@example.com');
    expect(back.status).toBe(200);
    expect((await get('/api/me', cookieFrom(back))).status).toBe(200);
  });

  it('the owner cannot disable, delete or cap their own account', async () => {
    const ownerId = (await meOf(ta, owner)).user.id;
    for (const [method, path, body] of [
      ['POST', `/api/users/${ownerId}/disable`],
      ['DELETE', `/api/users/${ownerId}`],
      ['PUT', `/api/users/${ownerId}/storage-limit`, { limitMb: 1 }],
    ] as const) {
      const res = await send(method, path, owner, body);
      expect(res.status, `${method} ${path}`).toBe(409);
      expect(await problemCode(res)).toBe('owner_account');
    }
    expect((await get('/api/me', owner)).status).toBe(200);
  });

  it('a reset link sets a new password once and ends the old sessions', async () => {
    const lee = await invitedUser('lee@example.com', 'Lee');

    const made = await send('POST', `/api/users/${lee.id}/reset-link`, owner);
    expect(made.status).toBe(201);
    const link = new URL(((await made.json()) as { link: string }).link);
    expect(link.pathname).toBe('/reset-password');
    const code = link.hash.slice(1);
    // Only a hash of the code is stored.
    const stored = await tdb().dbs.owner.selectFrom('password_reset_link').select('code_hash').where('user_id', '=', lee.id).execute();
    expect(stored.every((r) => !r.code_hash.includes(code))).toBe(true);

    const reset = (c: string, newPassword: string) => ta.app.request('/api/password-reset', jsonInit(ta.deps, 'POST', { code: c, newPassword }));
    expect((await reset(code, 'a-brand-new-password')).status).toBe(204);
    expect((await get('/api/me', lee.cookie)).status).toBe(401);
    expect((await signIn(ta, 'lee@example.com')).status).not.toBe(200);
    expect((await signIn(ta, 'lee@example.com', 'a-brand-new-password')).status).toBe(200);

    // Once only, and a made-up code does nothing.
    const twice = await reset(code, 'yet-another-password');
    expect(twice.status).toBe(400);
    expect(await problemCode(twice)).toBe('reset_link_invalid');
    expect((await reset(randomBytes(32).toString('base64url'), 'yet-another-password')).status).toBe(400);
    expect((await signIn(ta, 'lee@example.com', 'a-brand-new-password')).status).toBe(200);
  });
});

describe('deleting a user', () => {
  it('lists every tenant table once in the delete order', () => {
    const covered = [...WORKSPACE_DELETE_ORDER, ...WORKSPACE_DELETE_LATER].sort();
    expect(covered).toEqual([...TENANT_TABLES].sort());
    expect(new Set(covered).size).toBe(covered.length);
  });

  it('waits while a post is in flight, then removes exactly that user’s rows', async () => {
    const o = tdb().dbs.owner;
    const gone = await invitedUser('gone@example.com', 'Gone');
    const ws = gone.workspaceId;

    // A bit of everything in their workspace, and an attempt that is being sent.
    const later = new Date(Date.now() + 86_400_000);
    const channel = await o.insertInto('channel').values({ workspace_id: ws, connector_id: 'sandbox', external_id: randomUUID(), display_name: 'Theirs' }).returning('id').executeTakeFirstOrThrow();
    const campaign = await o.insertInto('campaign').values({ workspace_id: ws, name: 'Spring', name_key: 'spring' }).returning('id').executeTakeFirstOrThrow();
    const piece = await o.insertInto('piece').values({ workspace_id: ws, base_text: 'hello', campaign_id: campaign.id }).returning('id').executeTakeFirstOrThrow();
    await o.insertInto('variant').values({ workspace_id: ws, piece_id: piece.id, channel_id: channel.id }).execute();
    const scheduled = await o
      .insertInto('delivery')
      .values({ workspace_id: ws, piece_id: piece.id, channel_id: channel.id, occurrence_at: later, prepare_at: later, due_at: later, state: 'scheduled' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const sending = await o
      .insertInto('delivery')
      .values({ workspace_id: ws, piece_id: piece.id, channel_id: channel.id, occurrence_at: new Date(), prepare_at: new Date(), due_at: new Date(), state: 'publishing' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const part = await o.insertInto('part').values({ workspace_id: ws, delivery_id: sending.id, seq: 1 }).returning('id').executeTakeFirstOrThrow();
    const attempt = await o
      .insertInto('attempt')
      .values({ workspace_id: ws, part_id: part.id, attempt_no: 1, idem_key: `cc:${part.id}`, deadline_at: new Date(Date.now() + 30_000) })
      .returning('id')
      .executeTakeFirstOrThrow();
    const event = await o.insertInto('event').values({ workspace_id: ws, type: 'channel.unhealthy', subject_kind: 'channel', subject_id: channel.id, payload: toJson({}) }).returning('id').executeTakeFirstOrThrow();
    await o.insertInto('notification').values({ workspace_id: ws, event_id: event.id, user_id: gone.id, title: 'Theirs' }).execute();

    const ownerRows = async () => {
      const counts: Record<string, number> = {};
      for (const table of TENANT_TABLES) counts[table] = (await o.selectFrom(table).select('workspace_id').where('workspace_id', '=', ownerWs).execute()).length;
      return counts;
    };
    const ownerBefore = await ownerRows();

    // In flight: refused. The user is disabled already, and the scheduled post is cancelled.
    const busy = await send('DELETE', `/api/users/${gone.id}`, owner);
    expect(busy.status).toBe(409);
    expect(await problemCode(busy)).toBe('posts_in_flight');
    expect((await get('/api/me', gone.cookie)).status).toBe(401);
    expect((await o.selectFrom('delivery').select('state').where('id', '=', scheduled.id).executeTakeFirstOrThrow()).state).toBe('cancelled');

    // The send ends without a request leaving, and the post is settled: now the delete goes through.
    await o.updateTable('attempt').set({ outcome: 'not_sent' }).where('id', '=', attempt.id).execute();
    await o.updateTable('delivery').set({ state: 'failed' }).where('id', '=', sending.id).execute();
    expect((await send('DELETE', `/api/users/${gone.id}`, owner)).status).toBe(204);

    for (const table of TENANT_TABLES) {
      expect(await o.selectFrom(table).select('workspace_id').where('workspace_id', '=', ws).execute(), table).toEqual([]);
    }
    expect(await o.selectFrom('workspace').select('id').where('id', '=', ws).execute()).toEqual([]);
    expect(await o.selectFrom('user').select('id').where('id', '=', gone.id).execute()).toEqual([]);
    expect(await ownerRows()).toEqual(ownerBefore);
    expect((await get('/api/me', owner)).status).toBe(200);
    expect((await send('DELETE', `/api/users/${gone.id}`, owner)).status).toBe(404);
  });
});
