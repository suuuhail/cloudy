/**
 * The API keeps one workspace's rows away from another's, by its own `workspace_id` conditions
 * (plan item H4).
 *
 * On Postgres row-level security hid the other workspace's rows, so a handler that looked a row
 * up by nothing but an id from the address still could not reach them. MariaDB hides nothing.
 * This is the test of the rule that holds now, for the routes that had no workspace condition of
 * their own before the port (channels, platform apps, the OAuth connect flow) and for
 * notifications:
 *
 * - the owner of workspace A asks for, changes and deletes things by the ids of workspace B, and
 *   gets "not found" or an empty list every time;
 * - afterwards every row of workspace B is exactly as it was;
 * - and no statement any of those requests made was without its workspace condition (the check
 *   on `dbs.app`, see ../helpers/workspace-filter.ts).
 *
 * Campaigns have the same proof in campaigns.test.ts, credentials in credentials.test.ts, pieces
 * and deliveries in ../engine/api.test.ts.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { oauthStateAad } from '../../src/api/routes/connect';
import { createOAuthState } from '../../src/connectors/oauth-state';
import { toJson } from '../../src/db/index';
import { insertCredential } from '../../src/vault/credentials';
import { toCredentialColumns } from '../../src/vault/index';
import { useTestDatabase } from '../helpers/db';
import { addMember, createTestApp, createUser, createWorkspace, jsonInit, signUp, type TestApp } from '../helpers/fixtures';

const tdb = useTestDatabase();

let ta: TestApp;
let cookie = '';
let wsA = '';
let wsB = '';
let userB = '';
let appB = '';
let appSecretB = '';
let channelB = '';
let tokenB = '';
let notificationB = '';
let stateB = '';
let stateRowB = '';

const get = (path: string): Promise<Response> => Promise.resolve(ta.app.request(path, { headers: { cookie } }));
const send = (method: string, path: string, body?: unknown): Promise<Response> => Promise.resolve(ta.app.request(path, jsonInit(ta.deps, method, body, cookie)));

/** Everything workspace B owns that these routes could reach, as the test's own handle sees it. */
async function snapshotB() {
  const o = tdb().dbs.owner;
  return {
    channels: await o.selectFrom('channel').select(['id', 'display_name', 'health', 'health_reason', 'deleted_at', 'credential_id', 'app_credential_id', 'settings']).where('workspace_id', '=', wsB).orderBy('id').execute(),
    apps: await o.selectFrom('app_credential').select(['id', 'platform', 'client_id', 'secret_credential_id', 'label']).where('workspace_id', '=', wsB).orderBy('id').execute(),
    credentials: await o.selectFrom('credential').select(['id', 'version', 'ciphertext', 'last_refresh_error', 'expires_at']).where('workspace_id', '=', wsB).orderBy('id').execute(),
    states: await o.selectFrom('oauth_state').select(['id', 'state_hash']).where('workspace_id', '=', wsB).orderBy('id').execute(),
    notifications: await o.selectFrom('notification').select(['id', 'read_at']).where('workspace_id', '=', wsB).orderBy('id').execute(),
    events: await o.selectFrom('event').select(['id', 'type']).where('workspace_id', '=', wsB).orderBy('seq').execute(),
  };
}

beforeAll(async () => {
  const t = tdb();
  const o = t.dbs.owner;
  ta = createTestApp(t);
  cookie = await signUp(ta, { email: 'owner-a@example.com' });
  wsA = ((await (await get('/api/me')).json()) as { workspace: { id: string } }).workspace.id;

  // Workspace B, written by the test's own handle: a second user with a platform app, a
  // connected channel with a token, a sign-in that is under way, and an unread notification.
  wsB = await createWorkspace(o, { name: 'B' });
  userB = await createUser(o, { email: 'owner-b@example.com' });
  await addMember(o, wsB, userB);
  appSecretB = await insertCredential(o, ta.deps.vault, { workspaceId: wsB, ownerKind: 'app', ownerId: null, kind: 'client_secret', secret: { clientSecret: 'b-client-secret' } });
  appB = randomUUID();
  await o.insertInto('app_credential').values({ id: appB, workspace_id: wsB, platform: 'youtube', mode: 'byo', client_id: 'b-client-id', secret_credential_id: appSecretB, label: 'B app' }).execute();
  channelB = randomUUID();
  tokenB = await insertCredential(o, ta.deps.vault, {
    workspaceId: wsB,
    ownerKind: 'channel',
    ownerId: channelB,
    kind: 'oauth',
    secret: { accessToken: 'b-access-token', refreshToken: 'b-refresh-token' },
    expiresAt: new Date(Date.now() + 3600_000),
  });
  await o
    .insertInto('channel')
    .values({ id: channelB, workspace_id: wsB, connector_id: 'youtube', external_id: 'UC-b', display_name: 'B channel', app_credential_id: appB, credential_id: tokenB, capabilities: toJson({}), settings: toJson({ privacy: 'private' }) })
    .execute();
  const sessionB = randomBytes(16).toString('hex');
  await o.insertInto('session').values({ id: sessionB, expiresAt: new Date(Date.now() + 3600_000), token: randomBytes(24).toString('hex'), updatedAt: new Date(), ipAddress: null, userAgent: null, userId: userB }).execute();
  const s = createOAuthState();
  stateB = s.state;
  stateRowB = randomUUID();
  await o
    .insertInto('oauth_state')
    .values({
      id: stateRowB,
      workspace_id: wsB,
      connector_id: 'youtube',
      state_hash: s.stateHash,
      session_id: sessionB,
      user_id: userB,
      app_credential_id: appB,
      reconnect_channel_id: null,
      redirect_uri: 'http://localhost:5173/api/connect/youtube/callback',
      ...toCredentialColumns(ta.deps.vault.sealJson({ codeVerifier: 'v'.repeat(43) }, { aad: oauthStateAad(stateRowB) })),
      expires_at: new Date(Date.now() + 600_000),
    })
    .execute();
  const eventB = randomUUID();
  await o.insertInto('event').values({ id: eventB, workspace_id: wsB, type: 'channel.unhealthy', subject_kind: 'channel', subject_id: channelB, payload: toJson({ channelId: channelB }) }).execute();
  notificationB = randomUUID();
  await o.insertInto('notification').values({ id: notificationB, workspace_id: wsB, event_id: eventB, user_id: userB, title: 'B channel needs attention', level: 'warning' }).execute();
});

describe('one workspace cannot reach another through the API', () => {
  it('finds, changes and deletes nothing of the other workspace, and every statement names its own', async () => {
    const t = tdb();
    const before = await snapshotB();
    expect(before.channels).toHaveLength(1);
    expect(before.apps).toHaveLength(1);
    expect(before.credentials).toHaveLength(2);
    expect(before.states).toHaveLength(1);
    expect(before.notifications).toEqual([{ id: notificationB, read_at: null }]);
    t.workspaceFilter.reset();

    // Lists show only the caller's own rows (workspace A has none yet).
    expect(((await (await get('/api/channels')).json()) as { items: unknown[] }).items).toEqual([]);
    expect(((await (await get('/api/app-credentials')).json()) as { items: unknown[] }).items).toEqual([]);
    const connectors = (await (await get('/api/connectors')).json()) as { items: { id: string; setup: { issues: { code: string }[] } }[] };
    // B has a YouTube app; A is still told it needs one.
    expect(connectors.items.find((k) => k.id === 'youtube')?.setup.issues.map((i) => i.code)).toContain('needs_app_credential');
    const feed = (await (await get('/api/notifications')).json()) as { items: unknown[]; unreadCount: number };
    expect(feed).toEqual({ items: [], unreadCount: 0 });

    // A channel id of the other workspace is "not found" on every route that takes one.
    for (const [method, path] of [
      ['DELETE', `/api/channels/${channelB}`],
      ['POST', `/api/channels/${channelB}/refresh`],
      ['POST', `/api/channels/${channelB}/check`],
    ] as const) {
      const res = await send(method, path);
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect((await get(`/api/deliveries?channelId=${channelB}`)).status).toBe(200);
    expect(((await (await get(`/api/deliveries?channelId=${channelB}`)).json()) as { items: unknown[] }).items).toEqual([]);

    // The platform app is found by platform name: A has none, so there is nothing to delete, and
    // starting a sign-in says so instead of using B's app.
    expect((await send('DELETE', '/api/app-credentials/youtube')).status).toBe(404);
    const noApp = await get('/api/connect/youtube/start');
    expect(new URL(noApp.headers.get('location') ?? '').searchParams.get('error')).toBe('needs_app_credential');

    // Saving A's own app creates A's row and leaves B's as it is.
    const put = await send('PUT', '/api/app-credentials/youtube', { clientId: 'a-client-id', clientSecret: 'a-client-secret' });
    expect(put.status).toBe(200);
    const appsA = await t.dbs.owner.selectFrom('app_credential').select(['id', 'client_id']).where('workspace_id', '=', wsA).execute();
    expect(appsA).toHaveLength(1);
    expect(appsA[0]?.client_id).toBe('a-client-id');
    expect(appsA[0]?.id).not.toBe(appB);

    // Reconnecting a channel of the other workspace: "that channel no longer exists", no state row written.
    const reconnect = await get(`/api/connect/youtube/start?reconnectChannelId=${channelB}`);
    expect(reconnect.status).toBe(302);
    expect(new URL(reconnect.headers.get('location') ?? '').searchParams.get('error')).toBe('not_found');
    expect(await t.dbs.owner.selectFrom('oauth_state').select('id').where('workspace_id', '=', wsA).execute()).toEqual([]);

    // A sign-in that workspace B started cannot be finished, or used up, from workspace A.
    const callback = await get(`/api/connect/youtube/callback?code=some-code&state=${stateB}`);
    expect(callback.status).toBe(302);
    expect(new URL(callback.headers.get('location') ?? '').searchParams.get('error')).toBe('invalid_state');
    expect(await t.dbs.owner.selectFrom('oauth_state').select('id').where('id', '=', stateRowB).execute()).toEqual([{ id: stateRowB }]);

    // Marking notifications read, all of them or by B's id, touches none of B's.
    expect(await (await send('POST', '/api/notifications/read', { all: true })).json()).toEqual({ updated: 0 });
    expect(await (await send('POST', '/api/notifications/read', { ids: [notificationB] })).json()).toEqual({ updated: 0 });

    // Removing A's own app again takes A's secret with it, and only A's.
    expect((await send('DELETE', '/api/app-credentials/youtube')).status).toBe(204);
    expect(await t.dbs.owner.selectFrom('credential').select('id').where('workspace_id', '=', wsA).execute()).toEqual([]);

    expect(await snapshotB()).toEqual(before);
    expect(t.workspaceFilter.violations).toEqual([]);
  });
});
