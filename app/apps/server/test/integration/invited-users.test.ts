/**
 * Invites (ADR 0009 §1), through the HTTP app:
 *
 * - after the owner, an account needs an open invite, and a missing or made-up code makes none;
 * - each invite makes exactly one account, also when sign-ups race on it;
 * - the new user gets a workspace of their own with the default storage cap; the owner has none;
 * - a used or revoked invite makes no account, and only open invites are listed.
 *
 * What an invited user can reach is in invited-user-access.test.ts, the owner's tools in
 * user-management.test.ts (see test/helpers/users.ts for why these are three files).
 */
import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, signUp, signUpRequest, type TestApp } from '../helpers/fixtures';
import { makeInvite, meOf, problemCode } from '../helpers/users';

const tdb = useTestDatabase();

let ta: TestApp;
let owner = '';
let ownerWs = '';

beforeAll(async () => {
  ta = createTestApp(tdb());
  owner = await signUp(ta, { email: 'owner@example.com', name: 'Owner' });
  ownerWs = (await meOf(ta, owner)).workspace.id;
});

describe('invites', () => {
  it('after the owner, a sign-up needs an open invite', async () => {
    const me = await meOf(ta, owner);
    expect(me.isOwner).toBe(true);
    expect(me.storage.limitMb).toBeNull();

    const none = await signUpRequest(ta, { email: 'stranger@example.com' });
    expect(none.status).toBe(403);
    expect(await problemCode(none)).toBe('invite_required');
    const madeUp = await signUpRequest(ta, { email: 'stranger@example.com', invite: randomBytes(32).toString('base64url') });
    expect(madeUp.status).toBe(403);
    expect(await problemCode(madeUp)).toBe('invite_invalid');
    expect(await tdb().dbs.owner.selectFrom('user').select('id').where('email', '=', 'stranger@example.com').execute()).toEqual([]);
  });

  it('makes exactly one account per invite, with a workspace of its own and the default storage cap', async () => {
    const inv = await makeInvite(ta, owner, 'Sam');
    const list = (await (await ta.app.request('/api/users', { headers: { cookie: owner } })).json()) as { invites: { id: string; note: string | null }[] };
    expect(list.invites).toContainEqual(expect.objectContaining({ id: inv.id, note: 'Sam' }));
    // Only a hash of the code is stored.
    const row = await tdb().dbs.owner.selectFrom('invite').selectAll().where('id', '=', inv.id).executeTakeFirstOrThrow();
    expect(row.code_hash).not.toContain(inv.code);

    const cookie = await signUp(ta, { email: 'sam@example.com', name: 'Sam', invite: inv.code, timezone: 'Europe/Paris' });
    const sam = await meOf(ta, cookie);
    expect(sam.isOwner).toBe(false);
    expect(sam.workspace.id).not.toBe(ownerWs);
    expect(sam.storage).toEqual({ usedBytes: 0, limitMb: ta.deps.config.USER_STORAGE_LIMIT_MB });
    const used = await tdb().dbs.owner.selectFrom('invite').select(['used_by', 'used_at']).where('id', '=', inv.id).executeTakeFirstOrThrow();
    expect(used.used_by).toBe(sam.user.id);

    // Used: no second account, and it is no longer listed as open.
    const again = await signUpRequest(ta, { email: 'sam2@example.com', invite: inv.code });
    expect(again.status).toBe(403);
    expect(await problemCode(again)).toBe('invite_invalid');
    const after = (await (await ta.app.request('/api/users', { headers: { cookie: owner } })).json()) as { invites: { id: string }[] };
    expect(after.invites.map((i) => i.id)).not.toContain(inv.id);
  });

  it('lets only one of three sign-ups racing on the same invite through', async () => {
    const inv = await makeInvite(ta, owner);
    const results = await Promise.all(['race-1@example.com', 'race-2@example.com', 'race-3@example.com'].map((email) => signUpRequest(ta, { email, invite: inv.code })));
    expect(results.map((r) => r.status).filter((s) => s === 200)).toHaveLength(1);
    expect(results.map((r) => r.status).filter((s) => s !== 200)).toEqual([403, 403]);
    const made = await tdb().dbs.owner.selectFrom('user').select('id').where('email', 'like', 'race-%').execute();
    expect(made).toHaveLength(1);
  });

  it('a revoked invite makes no account', async () => {
    const inv = await makeInvite(ta, owner);
    const revoke = (method: string) => ta.app.request(`/api/invites/${inv.id}`, { method, headers: { origin: ta.deps.config.appOrigin, cookie: owner } });
    expect((await revoke('DELETE')).status).toBe(204);
    expect((await revoke('DELETE')).status).toBe(404);
    const res = await signUpRequest(ta, { email: 'late@example.com', invite: inv.code });
    expect(res.status).toBe(403);
    expect(await problemCode(res)).toBe('invite_invalid');
  });
});
