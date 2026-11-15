/**
 * What an invited user can reach (ADR 0009 §2, §3), through the HTTP app:
 *
 * - the Users page, the platform apps and the doctor are the owner's: anyone else gets 404;
 * - an invited user connects through the owner's platform app (once the owner has added it),
 *   and is told to ask the owner before that;
 * - the storage cap refuses an upload that does not fit, before reading it.
 *
 * See test/helpers/users.ts for why the invited-user tests are three files.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, jsonInit, signUp, type TestApp } from '../helpers/fixtures';
import { makeInvite, meOf, problemCode } from '../helpers/users';

const tdb = useTestDatabase();

let ta: TestApp;
let owner = '';
let user = '';

const get = (path: string, cookie: string): Promise<Response> => Promise.resolve(ta.app.request(path, { headers: { cookie } }));
const send = (method: string, path: string, cookie: string, body?: unknown): Promise<Response> => Promise.resolve(ta.app.request(path, jsonInit(ta.deps, method, body, cookie)));

beforeAll(async () => {
  ta = createTestApp(tdb());
  owner = await signUp(ta, { email: 'owner@example.com', name: 'Owner' });
  const inv = await makeInvite(ta, owner);
  user = await signUp(ta, { email: 'friend@example.com', name: 'Friend', invite: inv.code });
});

describe('an invited user', () => {
  it('gets 404 from the owner-only routes', async () => {
    for (const [method, path, body] of [
      ['GET', '/api/users'],
      ['POST', '/api/invites', {}],
      ['DELETE', `/api/invites/${randomUUID()}`],
      ['POST', '/api/users/whoever/disable'],
      ['POST', '/api/users/whoever/reset-link'],
      ['PUT', '/api/users/whoever/storage-limit', { limitMb: 1 }],
      ['DELETE', '/api/users/whoever'],
      ['GET', '/api/app-credentials'],
      ['PUT', '/api/app-credentials/youtube', { clientId: 'x', clientSecret: 'y' }],
      ['DELETE', '/api/app-credentials/youtube'],
      ['GET', '/api/doctor'],
    ] as const) {
      const res = await send(method, path, user, body);
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect((await meOf(ta, user)).isOwner).toBe(false);
    expect(await tdb().dbs.owner.selectFrom('platform_app').select('id').execute()).toEqual([]);
    expect(await tdb().dbs.owner.selectFrom('invite').select('id').execute()).toHaveLength(1);
  });

  it('connects through the owner’s platform app, once the owner has added it', async () => {
    // Not set up yet: the user is told to ask the owner.
    const before = await get('/api/connect/youtube/start', user);
    expect(before.status).toBe(302);
    const err = new URL(before.headers.get('location') ?? '').searchParams;
    expect(err.get('error')).toBe('needs_app_credential');
    expect(err.get('message')).toMatch(/Ask the owner/);
    const connectors = (await (await get('/api/connectors', user)).json()) as { items: { id: string; setup: { issues: { message: string }[] } }[] };
    expect(connectors.items.find((k) => k.id === 'youtube')?.setup.issues.map((i) => i.message).join(' ')).toMatch(/Ask the owner/);

    expect((await send('PUT', '/api/app-credentials/youtube', owner, { clientId: 'owner-client.apps.googleusercontent.com', clientSecret: 'GOCSPX-owner' })).status).toBe(200);
    const app = await tdb().dbs.owner.selectFrom('platform_app').select('id').where('platform', '=', 'youtube').executeTakeFirstOrThrow();

    const start = await get('/api/connect/youtube/start', user);
    expect(start.status).toBe(302);
    const consent = new URL(start.headers.get('location') ?? '');
    expect(consent.searchParams.get('client_id')).toBe('owner-client.apps.googleusercontent.com');
    const ws = (await meOf(ta, user)).workspace.id;
    const states = await tdb().dbs.owner.selectFrom('oauth_state').select(['app_credential_id']).where('workspace_id', '=', ws).execute();
    expect(states).toEqual([{ app_credential_id: app.id }]);
    // The user still cannot read the app.
    expect((await get('/api/app-credentials', user)).status).toBe(404);
  });

  it('cannot upload past the storage cap', async () => {
    const id = (await meOf(ta, user)).user.id;
    expect((await send('PUT', `/api/users/${id}/storage-limit`, owner, { limitMb: 0 })).status).toBe(204);
    expect((await meOf(ta, user)).storage.limitMb).toBe(0);

    const form = new FormData();
    form.set('file', new Blob([randomBytes(1024)], { type: 'image/png' }), 'tiny.png');
    const res = await ta.app.request('/api/media', { method: 'POST', body: form, headers: { origin: ta.deps.config.appOrigin, cookie: user } });
    expect(res.status).toBe(413);
    expect(await problemCode(res)).toBe('storage_full');
    expect(await tdb().dbs.owner.selectFrom('asset').select('id').execute()).toEqual([]);
  });
});
