/**
 * API keys (ADR 0011): a program calls the API with `Authorization: Bearer <key>` instead of a
 * signed-in browser.
 *
 * - Keys are made, listed and revoked by the signed-in user only; the key is shown once and only
 *   its hash is stored.
 * - A key works only while it is open (not revoked, not expired) and its user is enabled; every
 *   other key gets the same 401.
 * - Every endpoint of the shared table either names the scope a key needs, or refuses keys: the
 *   table-driven test below walks all of them, so a new endpoint cannot open to keys unnoticed.
 * - A key acts in its own user's workspace only, never as the owner, without the Origin rules
 *   (no cookie, nothing to borrow), and with a write limit per minute.
 *
 * Posts made with a key (scopes `drafts` and `schedule`, `clientRef`) are in ../engine/client-ref.test.ts.
 */
import { createHash, randomUUID } from 'node:crypto';
import { API_KEY_MAX_PER_USER, API_KEY_PREFIX, API_KEY_SCOPES, API_KEY_WRITES_PER_MINUTE, buildPath, endpoints, type ApiKeyScope, type CreateApiKeyResponse } from '@cloudclipp/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDatabase } from '../helpers/db';
import { cookieFrom, createTestApp, jsonInit, signUp, type TestApp } from '../helpers/fixtures';
import { makeInvite, meOf, problemCode } from '../helpers/users';

const tdb = useTestDatabase();

let ta: TestApp;
let owner = '';
let ownerWs = '';
let ownerId = '';
let invited = '';
let invitedId = '';

beforeAll(async () => {
  ta = createTestApp(tdb());
  owner = await signUp(ta, { email: 'owner-keys@example.com' });
  const me = await meOf(ta, owner);
  ownerWs = me.workspace.id;
  ownerId = me.user.id;
  const invite = await makeInvite(ta, owner, 'key tests');
  invited = await signUp(ta, { email: 'invited-keys@example.com', name: 'Invited', invite: invite.code });
  invitedId = (await meOf(ta, invited)).user.id;
});

/** A request as the signed-in browser. */
const browser = (cookie: string, method: string, path: string, body?: unknown) => Promise.resolve(ta.app.request(path, jsonInit(ta.deps, method, body, cookie)));

/** A request as a program: the key, no cookie, no Origin. */
const program = (key: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  Promise.resolve(
    ta.app.request(path, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );

async function makeKey(cookie: string, scopes: readonly ApiKeyScope[], name = 'test key', expiresInDays?: number): Promise<CreateApiKeyResponse> {
  const res = await browser(cookie, 'POST', '/api/api-keys', { name, scopes, ...(expiresInDays ? { expiresInDays } : {}) });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json()) as CreateApiKeyResponse;
}

async function revoke(cookie: string, id: string): Promise<void> {
  expect((await browser(cookie, 'DELETE', `/api/api-keys/${id}`)).status).toBe(204);
}

describe('making, listing and revoking keys (the signed-in browser)', () => {
  it('shows a new key once, keeps only its hash, and lists it without the key', async () => {
    const made = await makeKey(owner, ['schedule', 'read'], 'Uploader on my PC');
    expect(made.secret).toMatch(new RegExp(`^${API_KEY_PREFIX}[A-Za-z0-9_-]{43}$`));
    expect(made.key.prefix).toBe(made.secret.slice(0, API_KEY_PREFIX.length + 4));
    // Scopes come back in their own order, whatever order they were sent in.
    expect(made.key.scopes).toEqual(['read', 'schedule']);
    expect(made.key.expiresAt).toBeNull();
    expect(made.key.lastUsedAt).toBeNull();

    const row = await tdb().dbs.owner.selectFrom('api_key').selectAll().where('id', '=', made.key.id).executeTakeFirstOrThrow();
    expect(row.key_hash).toBe(createHash('sha256').update(made.secret).digest('hex'));
    expect(row.workspace_id).toBe(ownerWs);
    expect(row.user_id).toBe(ownerId);
    expect(JSON.stringify(row)).not.toContain(made.secret);

    const list = await browser(owner, 'GET', '/api/api-keys');
    expect(list.status).toBe(200);
    const text = await list.text();
    expect(text).not.toContain(made.secret);
    expect((JSON.parse(text) as { keys: { id: string }[] }).keys.map((k) => k.id)).toContain(made.key.id);
    await revoke(owner, made.key.id);
  });

  it('refuses a key with no scope, a scope twice, an unknown scope or no name', async () => {
    for (const body of [
      { name: 'x', scopes: [] },
      { name: 'x', scopes: ['read', 'read'] },
      { name: 'x', scopes: ['admin'] },
      { name: '  ', scopes: ['read'] },
    ]) {
      expect((await browser(owner, 'POST', '/api/api-keys', body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it(`allows ${API_KEY_MAX_PER_USER} open keys per user; a revoked key makes room again`, async () => {
    const made: string[] = [];
    for (let i = 0; i < API_KEY_MAX_PER_USER; i++) made.push((await makeKey(invited, ['read'], `k${i}`)).key.id);
    const over = await browser(invited, 'POST', '/api/api-keys', { name: 'one too many', scopes: ['read'] });
    expect(over.status).toBe(409);
    expect(await problemCode(over)).toBe('too_many_keys');
    await revoke(invited, made.pop() ?? '');
    made.push((await makeKey(invited, ['read'], 'room again')).key.id);
    for (const id of made) await revoke(invited, id);
  });

  it('lets each user see and revoke only their own keys, the owner included', async () => {
    const mine = await makeKey(owner, ['read'], 'owner key');
    const theirs = await makeKey(invited, ['read'], 'invited key');
    const ownerList = (await (await browser(owner, 'GET', '/api/api-keys')).json()) as { keys: { id: string }[] };
    expect(ownerList.keys.map((k) => k.id)).not.toContain(theirs.key.id);
    expect((await browser(owner, 'DELETE', `/api/api-keys/${theirs.key.id}`)).status).toBe(404);
    expect((await program(theirs.secret, 'GET', '/api/me')).status).toBe(200);
    await revoke(owner, mine.key.id);
    expect((await browser(owner, 'DELETE', `/api/api-keys/${mine.key.id}`)).status).toBe(404);
    await revoke(invited, theirs.key.id);
  });
});

describe('using a key', () => {
  it('acts as its user in their own workspace, never as the owner, and notes when it was used', async () => {
    const k = await makeKey(owner, ['read']);
    const res = await program(k.secret, 'GET', '/api/me');
    expect(res.status).toBe(200);
    const me = (await res.json()) as { user: { id: string }; workspace: { id: string }; isOwner: boolean };
    expect(me.user.id).toBe(ownerId);
    expect(me.workspace.id).toBe(ownerWs);
    expect(me.isOwner).toBe(false);
    const row = await tdb().dbs.owner.selectFrom('api_key').select('last_used_at').where('id', '=', k.key.id).executeTakeFirstOrThrow();
    expect(row.last_used_at).not.toBeNull();
    await revoke(owner, k.key.id);
  });

  it('needs no Origin and passes the cross-site rule: there is no cookie to borrow', async () => {
    const k = await makeKey(owner, ['read', 'drafts']);
    expect((await program(k.secret, 'GET', '/api/me', undefined, { 'sec-fetch-site': 'cross-site' })).status).toBe(200);
    const created = await program(k.secret, 'POST', '/api/campaigns', { name: `From a program ${randomUUID().slice(0, 8)}` });
    expect(created.status, await created.clone().text()).toBe(201);
    await revoke(owner, k.key.id);
  });

  it('leaves the Origin rules of the public paths as they are, key or not', async () => {
    const k = await makeKey(owner, ['read']);
    const res = await program(k.secret, 'POST', '/api/auth/sign-in/email', { email: 'owner-keys@example.com', password: 'correct-horse-battery' });
    expect(res.status).toBe(403);
    expect(await problemCode(res)).toBe('bad_origin');
    await revoke(owner, k.key.id);
  });

  it('refuses a key sent together with a session cookie', async () => {
    const k = await makeKey(owner, ['read']);
    const res = await program(k.secret, 'GET', '/api/me', undefined, { cookie: owner, origin: ta.deps.config.appOrigin });
    expect(res.status).toBe(400);
    expect(await problemCode(res)).toBe('key_and_cookie');
    await revoke(owner, k.key.id);
  });

  it('gives the same 401 for a wrong, malformed, revoked or expired key, and for another kind of Authorization', async () => {
    const revoked = await makeKey(owner, ['read']);
    await revoke(owner, revoked.key.id);
    const expired = await makeKey(owner, ['read'], 'expires', 1);
    await tdb().dbs.owner.updateTable('api_key').set({ expires_at: new Date(Date.now() - 1000) }).where('id', '=', expired.key.id).execute();
    const wrong = `${API_KEY_PREFIX}${'A'.repeat(43)}`;
    for (const header of [`Bearer ${wrong}`, 'Bearer not-a-key', `Bearer ${revoked.secret}`, `Bearer ${expired.secret}`, `Basic ${Buffer.from('a:b').toString('base64')}`, 'Bearer']) {
      const res = await ta.app.request('/api/me', { headers: { authorization: header } });
      expect(res.status, header).toBe(401);
      expect(await problemCode(res)).toBe('bad_api_key');
    }
    // An expired key is no longer listed.
    const list = (await (await browser(owner, 'GET', '/api/api-keys')).json()) as { keys: { id: string }[] };
    expect(list.keys.map((k) => k.id)).not.toContain(expired.key.id);
  });

  it('stops working while its user is disabled, and works again when they are enabled', async () => {
    const k = await makeKey(invited, ['read']);
    expect((await program(k.secret, 'GET', '/api/me')).status).toBe(200);
    expect((await browser(owner, 'POST', `/api/users/${invitedId}/disable`)).status).toBe(204);
    expect((await program(k.secret, 'GET', '/api/me')).status).toBe(401);
    expect((await browser(owner, 'POST', `/api/users/${invitedId}/enable`)).status).toBe(204);
    expect((await program(k.secret, 'GET', '/api/me')).status).toBe(200);
    // Disabling ended the invited user's sessions; sign in again for the tests below.
    const signIn = await ta.app.request('/api/auth/sign-in/email', jsonInit(ta.deps, 'POST', { email: 'invited-keys@example.com', password: 'correct-horse-battery' }));
    expect(signIn.status).toBe(200);
    invited = cookieFrom(signIn);
    await revoke(invited, k.key.id);
  });

  it('keeps to its own workspace', async () => {
    const name = `Owner only ${randomUUID().slice(0, 8)}`;
    expect((await browser(owner, 'POST', '/api/campaigns', { name })).status).toBe(201);
    const k = await makeKey(invited, ['read']);
    const res = await program(k.secret, 'GET', '/api/campaigns');
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(name);
    await revoke(invited, k.key.id);
  });

  it(`allows ${API_KEY_WRITES_PER_MINUTE} writes a minute per key, then answers 429 with Retry-After`, async () => {
    const k = await makeKey(owner, ['media']);
    const other = await makeKey(owner, ['media']);
    for (let i = 0; i < API_KEY_WRITES_PER_MINUTE; i++) {
      // A missing file: 404, but a write all the same.
      expect((await program(k.secret, 'DELETE', `/api/media/${randomUUID()}`)).status).toBe(404);
    }
    const limited = await program(k.secret, 'DELETE', `/api/media/${randomUUID()}`);
    expect(limited.status).toBe(429);
    expect(await problemCode(limited)).toBe('key_rate_limited');
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    // Reads are not limited, and each key has its own count.
    expect((await program(other.secret, 'DELETE', `/api/media/${randomUUID()}`)).status).toBe(404);
    await revoke(owner, k.key.id);
    await revoke(owner, other.key.id);
  });
});

describe('what a key may reach (every endpoint of the shared table)', () => {
  type Def = { method: string; path: string; public?: boolean; keyScope?: ApiKeyScope };
  const defs = Object.entries(endpoints as Record<string, Def>).filter(([, d]) => !d.public);
  const pathOf = (d: Def) => buildPath(d.path, Object.fromEntries([...d.path.matchAll(/:([A-Za-z_]+)/g)].map((m) => [m[1] ?? 'id', d.path.includes('app-credentials') ? 'youtube' : randomUUID()])));

  it('refuses a key, even with every scope, on each endpoint that names no scope', async () => {
    const all = await makeKey(owner, API_KEY_SCOPES);
    const closed = defs.filter(([, d]) => !d.keyScope);
    // The ones that matter most are among them.
    expect(closed.map(([n]) => n)).toEqual(expect.arrayContaining(['listUsers', 'createInvite', 'deleteUser', 'putAppCredential', 'deleteChannel', 'listApiKeys', 'createApiKey', 'revokeApiKey', 'doctor', 'patchWorkspace']));
    for (const [name, d] of closed) {
      const res = await program(all.secret, d.method, pathOf(d), d.method === 'GET' || d.method === 'DELETE' ? undefined : {});
      expect(res.status, name).toBe(403);
      expect(await problemCode(res), name).toBe('key_not_allowed');
    }
    // Raw endpoints that are not in the table: connect flows and media bytes.
    for (const path of ['/api/connect/youtube/start', '/api/connect/linkedin/start', `/api/media/${randomUUID()}/content`]) {
      expect(await problemCode(await program(all.secret, 'GET', path)), path).toBe('key_not_allowed');
    }
    await revoke(owner, all.key.id);
  });

  it('refuses a key without the scope an endpoint names, and lets one with it through', async () => {
    for (const scope of API_KEY_SCOPES) {
      const without = await makeKey(owner, API_KEY_SCOPES.filter((s) => s !== scope), `without ${scope}`);
      const only = await makeKey(owner, [scope], `only ${scope}`);
      for (const [name, d] of defs.filter(([, x]) => x.keyScope === scope)) {
        const body = d.method === 'GET' || d.method === 'DELETE' ? undefined : {};
        const refused = await program(without.secret, d.method, pathOf(d), body);
        expect(refused.status, name).toBe(403);
        expect(await problemCode(refused), name).toBe('key_scope');
        // Through the key check: whatever the route then says (404 for a made-up id, 400 for an
        // empty body), it is not the key check's answer.
        const through = await program(only.secret, d.method, pathOf(d), body);
        expect(['key_scope', 'key_not_allowed', 'bad_api_key'], name).not.toContain(await problemCode(through.clone()).catch(() => undefined));
        expect(through.status, name).not.toBe(401);
      }
      await revoke(owner, without.key.id);
      await revoke(owner, only.key.id);
    }
  });

  it('takes an upload (the one raw endpoint with a scope) only from a key with `media`', async () => {
    const reader = await makeKey(owner, ['read']);
    const uploader = await makeKey(owner, ['media']);
    const upload = (key: string) => {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }), 'x.png');
      return Promise.resolve(ta.app.request('/api/media', { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: form }));
    };
    const refused = await upload(reader.secret);
    expect(refused.status).toBe(403);
    expect(await problemCode(refused)).toBe('key_scope');
    // Past the key check: the media service judges the (broken) file itself.
    const judged = await upload(uploader.secret);
    expect([401, 403]).not.toContain(judged.status);
    await revoke(owner, reader.key.id);
    await revoke(owner, uploader.key.id);
  });
});

describe('removing a user', () => {
  it('removes their keys with them', async () => {
    const invite = await makeInvite(ta, owner, 'to be removed');
    const cookie = await signUp(ta, { email: 'removed-keys@example.com', name: 'Removed', invite: invite.code });
    const id = (await meOf(ta, cookie)).user.id;
    const k = await makeKey(cookie, ['read']);
    expect((await browser(owner, 'DELETE', `/api/users/${id}`)).status).toBe(204);
    expect(await tdb().dbs.owner.selectFrom('api_key').select('id').where('id', '=', k.key.id).execute()).toEqual([]);
    expect((await program(k.secret, 'GET', '/api/me')).status).toBe(401);
  });
});
