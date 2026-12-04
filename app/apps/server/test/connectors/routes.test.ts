/**
 * Channel and connection API (first-run.md §8-9) against a temporary database and fake platforms:
 * platform apps, the Instagram token flow, the YouTube OAuth flow (state + PKCE, session binding,
 * expiry, single use), the LinkedIn OAuth flow (state, no PKCE, several accounts), reconnects keeping
 * the channel id, refresh / check, soft delete rules, and no secrets in responses or captured logs.
 */
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { openClientSecret } from '../../src/connectors/platform-apps';
import { CONNECTORS } from '../../src/connectors/registry';
import type { Connector } from '../../src/connectors/sdk';
import { pkceChallenge } from '../../src/connectors/youtube/oauth';
import { toJson } from '../../src/db/index';
import { readCredential, tokenSecretSchema } from '../../src/vault/credentials';
import { useTestDatabase } from '../helpers/db';
import { cookieFrom, createTestApp, createWorkspace, jsonInit, signUp, type TestApp } from '../helpers/fixtures';
import { captureLogger, FakePlatform, formOf, transportError } from './fake-platform';

const tdb = useTestDatabase();

const IG = '17841400000000009';
const IG_TOKEN = 'EAAG-route-test-token-0123456789abcdef';
const IG_TOKEN_2 = 'EAAG-route-test-token-second-fedcba9876';
const IG_TOKEN_3 = 'EAAG-route-test-token-third-55555555';
const CLIENT_ID = 'client-route.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-route-test-client-secret';
const YT_TOKEN = 'ya29.route-test-access-token';
const YT_REFRESH = '1//route-test-refresh-token';
const AUTH_CODE = '4/0route-test-auth-code';
const YT_CHANNEL = 'UCroutetestchannel000001';
const LI_CLIENT_ID = '86routetest1abc';
const LI_CLIENT_SECRET = 'WPL_AP1.route-test-linkedin-secret';
const LI_TOKEN = 'AQX-route-test-linkedin-access-token-0123456789';
const LI_TOKEN_2 = 'AQX-route-test-linkedin-second-account-token';
const LI_CODE = 'AQT-route-test-linkedin-auth-code';
const LI_SUB = 'liRouteSub01';
const LI_SUB_2 = 'liRouteSub02';
const EMAIL = 'owner@example.com';
const PASSWORD = 'correct-horse-battery';

let clock = new Date();
const cap = captureLogger();
const fp = new FakePlatform();
let ta: TestApp;
let cookie: string;
let workspaceId: string;

const fakeSandbox: Connector = {
  ...CONNECTORS.sandbox,
  async connect(_ctx, input) {
    const options = input.kind === 'none' ? input.options : {};
    return {
      externalId: `sandbox-${Math.random().toString(36).slice(2, 10)}`,
      displayName: typeof options.displayName === 'string' ? options.displayName : 'Sandbox',
      handle: null,
      avatarUrl: null,
      credential: null,
      capabilities: {},
      settings: { profile: options.profile ?? 'reliable', idempotency: options.idempotency ?? 'native_key' },
    };
  },
};

const IG_V = '/v27.0';
const NOT_PRO = { status: 400, json: { error: { message: '(#10) Access is denied because the instagram account type is not business or creator.', type: 'OAuthException', code: 10 } } };

/** The two reads of an Instagram connect (spec v2 §2); `professional: false` makes Meta refuse the account. */
function installIgAccount(professional = true): void {
  fp.on('GET', `${IG_V}/me/assigned_instagram_accounts`, { json: { data: [{ id: IG, username: 'acme.studio' }] } });
  fp.on('GET', `${IG_V}/${IG}`, professional ? { json: { id: IG, username: 'acme.studio', name: 'Acme Studio', profile_picture_url: 'https://cdn.example/p.jpg' } } : NOT_PRO);
}

async function get(path: string, c = cookie): Promise<Response> {
  return ta.app.request(path, { headers: { cookie: c } });
}

async function send(method: string, path: string, body?: unknown, c = cookie): Promise<Response> {
  return ta.app.request(path, jsonInit(ta.deps, method, body, c));
}

function location(res: Response): URL {
  const l = res.headers.get('location');
  if (!l) throw new Error(`no location (status ${res.status})`);
  return new URL(l);
}

beforeAll(async () => {
  const t = tdb();
  ta = createTestApp(t, { fetch: fp.fetch, log: cap.log, now: () => clock, connectors: { ...CONNECTORS, sandbox: fakeSandbox } });
  cookie = await signUp(ta, { email: EMAIL, password: PASSWORD, timezone: 'Europe/London' });
  const me = (await (await get('/api/me')).json()) as { workspace: { id: string } };
  workspaceId = me.workspace.id;
});

describe('GET /api/connectors', () => {
  it('serves manifests with setup status', async () => {
    const res = await get('/api/connectors');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { id: string; setup: { ready: boolean; issues: { code: string }[] }; apiVersion: { value: string }; settingsJsonSchema: object }[] };
    expect(body.items.map((i) => i.id)).toEqual(['instagram', 'youtube', 'linkedin', 'facebook', 'sandbox']);
    const by = Object.fromEntries(body.items.map((i) => [i.id, i]));
    expect(by.instagram?.setup.issues.map((i) => i.code)).toEqual(['needs_media_public_url']);
    expect(by.instagram?.apiVersion.value).toBe('v27.0');
    expect(by.youtube?.setup.issues.map((i) => i.code)).toEqual(['needs_app_credential']);
    expect(by.linkedin?.setup.issues.map((i) => i.code)).toEqual(['needs_app_credential']);
    expect(by.linkedin?.apiVersion.value).toBe('202610');
    expect(by.facebook?.setup.issues.map((i) => i.code)).toEqual(['needs_media_public_url']);
    expect(by.facebook?.apiVersion.value).toBe('v27.0');
    expect(by.sandbox?.setup.ready).toBe(true);
    expect(by.youtube?.settingsJsonSchema).toHaveProperty('properties');
  });
});

describe('platform apps (app credentials)', () => {
  it('stores the client secret encrypted and never returns it', async () => {
    let res = await get('/api/app-credentials');
    expect(await res.json()).toEqual({
      items: [],
      redirectUris: {
        youtube: ['http://localhost:5173/api/connect/youtube/callback', 'http://localhost:18787/api/connect/youtube/callback'],
        linkedin: ['http://localhost:5173/api/connect/linkedin/callback', 'http://localhost:18787/api/connect/linkedin/callback'],
      },
    });
    res = await send('PUT', '/api/app-credentials/youtube', { clientId: CLIENT_ID });
    expect(res.status).toBe(400);
    res = await send('PUT', '/api/app-credentials/tiktok', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    expect(res.status).toBe(404);
    res = await send('PUT', '/api/app-credentials/youtube', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, label: 'My Google app' });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(CLIENT_SECRET);
    expect(JSON.parse(text)).toMatchObject({ appCredential: { platform: 'youtube', mode: 'byo', clientId: CLIENT_ID, label: 'My Google app', hasSecret: true } });

    // The install's app (ADR 0009 §2): one row per platform, the secret sealed inside it.
    const row = await tdb().dbs.owner.selectFrom('platform_app').selectAll().where('platform', '=', 'youtube').executeTakeFirstOrThrow();
    expect(row.secret_id).not.toBeNull();
    expect(row.secret_ciphertext?.includes(Buffer.from(CLIENT_SECRET))).toBe(false);
    expect(openClientSecret(ta.deps.vault, row)).toBe(CLIENT_SECRET);
    // No workspace holds an app secret any more.
    expect(await tdb().dbs.owner.selectFrom('credential').select('id').where('workspace_id', '=', workspaceId).where('owner_kind', '=', 'app').execute()).toEqual([]);

    // keep the secret when only the client id changes
    res = await send('PUT', '/api/app-credentials/youtube', { clientId: CLIENT_ID });
    expect(((await res.json()) as { appCredential: { hasSecret: boolean } }).appCredential.hasSecret).toBe(true);
    const again = await tdb().dbs.owner.selectFrom('platform_app').selectAll().where('id', '=', row.id).executeTakeFirstOrThrow();
    expect(again.secret_id).toBe(row.secret_id);

    const list = await (await get('/api/app-credentials')).text();
    expect(list).not.toContain(CLIENT_SECRET);
    expect(JSON.parse(list)).toMatchObject({ items: [{ platform: 'youtube', hasSecret: true }] });
  });
});

describe('Instagram token connect (Unified login, spec v2)', () => {
  it('creates the channel with the stated expiry, then a reconnect keeps the channel id and replaces the credential', async () => {
    installIgAccount();
    let res = await send('POST', '/api/connect/instagram/token', { accessToken: IG_TOKEN, tokenLifetimeDays: 60 });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(IG_TOKEN);
    const first = JSON.parse(text) as { channel: { id: string; tokenExpiresAt: string; quota: unknown; health: string; externalId: string; displayName: string }; reconnected: boolean; account: unknown };
    expect(first.reconnected).toBe(false);
    expect(first.channel).toMatchObject({ externalId: IG, displayName: 'Acme Studio', health: 'healthy', quota: { used: 0, total: 50, resetAt: null, label: 'publishes in 24 h' } });
    expect(Date.parse(first.channel.tokenExpiresAt) - clock.getTime()).toBe(60 * 86_400_000);
    expect(first.account).toEqual({ username: 'acme.studio', accountType: null, expiresAt: first.channel.tokenExpiresAt });
    const listCall = fp.callsTo('GET', `${IG_V}/me/assigned_instagram_accounts`).at(-1);
    expect(listCall?.url.origin).toBe('https://graph.facebook.com');
    expect(listCall?.url.searchParams.get('access_token')).toBe(IG_TOKEN);

    // the reconnect uses a token that never expires
    res = await send('POST', '/api/connect/instagram/token', { accessToken: IG_TOKEN_2, tokenLifetimeDays: null });
    const second = (await res.json()) as { channel: { id: string; tokenExpiresAt: string | null }; reconnected: boolean; account: { expiresAt: string | null } };
    expect(second).toMatchObject({ reconnected: true, channel: { id: first.channel.id, tokenExpiresAt: null }, account: { expiresAt: null } });

    const owner = tdb().dbs.owner;
    const ch = await owner.selectFrom('channel').selectAll().where('id', '=', first.channel.id).executeTakeFirstOrThrow();
    const cred = await readCredential(owner, ta.deps.vault, workspaceId, ch.credential_id ?? '', tokenSecretSchema);
    expect(cred?.secret.accessToken).toBe(IG_TOKEN_2);
    expect(cred?.version).toBe(2);
    expect(cred?.expiresAt).toBeNull();
    expect(cred?.refreshAfter).toBeNull();
    expect(await owner.selectFrom('channel').select('id').where('workspace_id', '=', workspaceId).where('connector_id', '=', 'instagram').execute()).toHaveLength(1);
  });

  it('requires the token lifetime (a number of days, or null for never)', async () => {
    for (const body of [{ accessToken: IG_TOKEN }, { accessToken: IG_TOKEN, tokenLifetimeDays: 0 }, { accessToken: IG_TOKEN, tokenLifetimeDays: 1.5 }]) {
      const res = await send('POST', '/api/connect/instagram/token', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.text()).not.toContain(IG_TOKEN);
    }
  });

  it('refuses a personal account with a 422 problem', async () => {
    installIgAccount(false);
    const res = await send('POST', '/api/connect/instagram/token', { accessToken: IG_TOKEN, tokenLifetimeDays: 60 });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: 'validation', detail: 'Switch this account to a professional account.' });
    installIgAccount();
  });

  it('searches places for an Instagram location through the channel (spec §4a)', async () => {
    const list = (await (await get('/api/channels')).json()) as { items: { id: string; connectorId: string }[] };
    const ig = list.items.find((i) => i.connectorId === 'instagram');
    if (!ig) throw new Error('instagram channel missing');
    const HOUSTON = { id: '115963528414384', name: 'Houston, Texas', address: 'Texas, United States', checked: true, source: 'preset', nameIsGuess: false };
    const calls = fp.calls.length;
    // Before anything is typed: the presets, and no call to Meta.
    let res = await get(`/api/channels/${ig.id}/places`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [HOUSTON], note: null });
    expect(fp.calls.length).toBe(calls);

    fp.on('GET', `${IG_V}/pages/search`, { json: { data: [{ id: '104023452966123', name: 'Gateway of India', location: { city: 'Mumbai', country: 'India' } }, { id: '7', name: 'No place' }] } });
    res = await get(`/api/channels/${ig.id}/places?q=${encodeURIComponent('Gateway')}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [{ id: '104023452966123', name: 'Gateway of India', address: 'Mumbai, India', checked: true, source: 'search', nameIsGuess: false }], note: null });
    // too short to search
    expect((await get(`/api/channels/${ig.id}/places?q=G`)).status).toBe(400);

    // Meta refuses the search: the presets still answer, and otherwise a note says how to add a place.
    fp.on('GET', `${IG_V}/pages/search`, { status: 400, json: { error: { message: 'Requires Page Public Metadata Access', type: 'OAuthException', code: 10 } } });
    res = await get(`/api/channels/${ig.id}/places?q=${encodeURIComponent('Houston, Texas')}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [HOUSTON], note: null });
    res = await get(`/api/channels/${ig.id}/places?q=Gateway`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [], note: expect.stringContaining('copy its link') });

    // A place used on an earlier post comes back by name, newest first, each place once.
    const owner = tdb().dbs.owner;
    const used: [string, Record<string, unknown> | null][] = [
      ['2026-11-10T10:00:00.000Z', { id: '213385402', name: 'Gateway' }],
      ['2026-11-11T10:00:00.000Z', { id: '213385402', name: 'Gateway of India', address: 'Mumbai, India' }],
      ['2026-11-12T10:00:00.000Z', null],
    ];
    for (const [at, location] of used) {
      const piece = await owner.insertInto('piece').values({ workspace_id: workspaceId, base_text: at }).returning('id').executeTakeFirstOrThrow();
      const settings = { postType: 'reel', shareToFeed: true, ...(location ? { location } : {}) };
      await owner.insertInto('variant').values({ workspace_id: workspaceId, piece_id: piece.id, channel_id: ig.id, settings: toJson(settings), updated_at: new Date(at) }).execute();
    }
    res = await get(`/api/channels/${ig.id}/places`);
    expect(await res.json()).toEqual({ items: [HOUSTON, { id: '213385402', name: 'Gateway of India', address: 'Mumbai, India', checked: false, source: 'recent', nameIsGuess: false }], note: null });
    res = await get(`/api/channels/${ig.id}/places?q=gateway`);
    expect(await res.json()).toMatchObject({ items: [{ id: '213385402', name: 'Gateway of India', source: 'recent' }], note: null });

    // Another workspace's places stay its own.
    const otherWs = await createWorkspace(owner);
    const otherChannel = await owner
      .insertInto('channel')
      .values({ workspace_id: otherWs, connector_id: 'instagram', external_id: '17841400000000777', display_name: 'Other' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const otherPiece = await owner.insertInto('piece').values({ workspace_id: otherWs, base_text: 'theirs' }).returning('id').executeTakeFirstOrThrow();
    await owner
      .insertInto('variant')
      .values({ workspace_id: otherWs, piece_id: otherPiece.id, channel_id: otherChannel.id, settings: toJson({ postType: 'image', location: { id: '999999999', name: 'Their Secret Spot' } }) })
      .execute();
    const mine = await (await get(`/api/channels/${ig.id}/places`)).text();
    expect(mine).not.toContain('Their Secret Spot');
    expect((await get(`/api/channels/${otherChannel.id}/places`)).status).toBe(404);
    // Later tests look for "the" Instagram channel: leave only this workspace's.
    await owner.deleteFrom('variant').where('workspace_id', '=', otherWs).execute();
    await owner.deleteFrom('piece').where('workspace_id', '=', otherWs).execute();
    await owner.deleteFrom('channel').where('workspace_id', '=', otherWs).execute();
    await owner.deleteFrom('workspace').where('id', '=', otherWs).execute();
  });

  it('searches Instagram audio for a reel through the channel (spec §4b)', async () => {
    const list = (await (await get('/api/channels')).json()) as { items: { id: string; connectorId: string }[] };
    const ig = list.items.find((i) => i.connectorId === 'instagram');
    if (!ig) throw new Error('instagram channel missing');
    const SONG = { id: '587784541076604', type: 'music', title: 'Sunny Days', artist: 'The Examples', username: null, durationMs: 83_400, coverUrl: null, previewUrl: 'https://audio.example.fbcdn.net/p.m4a' };
    fp.on('GET', `${IG_V}/ig_audio`, { json: { audio: [{ audio_id: SONG.id, title: SONG.title, display_artist: SONG.artist, duration_in_ms: SONG.durationMs, audio_type: 'music', download_url: SONG.previewUrl }] } });

    // No query: trending music, asked for with the channel's own account and token.
    let res = await get(`/api/channels/${ig.id}/audio`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [SONG], note: null });
    let call = fp.callsTo('GET', `${IG_V}/ig_audio`).at(-1);
    expect(call?.url.searchParams.get('audio_type')).toBe('music');
    expect(call?.url.searchParams.get('user_id')).toBe(IG);
    expect([IG_TOKEN, IG_TOKEN_2]).toContain(call?.url.searchParams.get('access_token'));
    expect(call?.url.searchParams.has('search_query')).toBe(false);

    res = await get(`/api/channels/${ig.id}/audio?type=original_sound&q=${encodeURIComponent('sunny days')}`);
    expect(res.status).toBe(200);
    call = fp.callsTo('GET', `${IG_V}/ig_audio`).at(-1);
    expect(call?.url.searchParams.get('audio_type')).toBe('original_sound');
    expect(call?.url.searchParams.get('search_query')).toBe('sunny days');
    expect(((await res.json()) as { items: { type: string }[] }).items.map((t) => t.type)).toEqual(['original_sound']);

    // A bad type is refused before Meta is asked.
    const before = fp.calls.length;
    expect((await get(`/api/channels/${ig.id}/audio?type=sfx`)).status).toBe(400);
    expect(fp.calls.length).toBe(before);

    // Meta refuses: a note, never an error.
    fp.on('GET', `${IG_V}/ig_audio`, { status: 400, json: { error: { message: 'Application does not have permission for this action', type: 'OAuthException', code: 10 } } });
    res = await get(`/api/channels/${ig.id}/audio?q=sunny`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [], note: expect.stringContaining('Instagram did not allow an audio search') });

    // The search text and the token stay out of the logs.
    expect(cap.text()).not.toContain('sunny days');
    for (const secret of [IG_TOKEN, IG_TOKEN_2]) expect(cap.text()).not.toContain(secret);
  });

  it('has no audio search for channels whose platform has none', async () => {
    const owner = tdb().dbs.owner;
    const yt = await owner
      .insertInto('channel')
      .values({ workspace_id: workspaceId, connector_id: 'youtube', external_id: 'UCaudiotestchannel00001', display_name: 'No audio here' })
      .returning('id')
      .executeTakeFirstOrThrow();
    expect((await get(`/api/channels/${yt.id}/audio`)).status).toBe(404);
    await owner.deleteFrom('channel').where('id', '=', yt.id).execute();
  });

  it('lists the channel, checks it (live quota), has nothing to refresh, and flags a revoked token', async () => {
    const list = (await (await get('/api/channels')).json()) as { items: { id: string; connectorId: string }[] };
    const ig = list.items.find((i) => i.connectorId === 'instagram');
    if (!ig) throw new Error('instagram channel missing');

    fp.on('GET', `${IG_V}/${IG}/content_publishing_limit`, { json: { data: [{ config: { quota_total: 100, quota_duration: 86_400 }, quota_usage: 4 }] } });
    let res = await send('POST', `/api/channels/${ig.id}/check`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ probe: { health: 'healthy', reason: null, quota: { used: 4, total: 100, label: 'publishes in 24 h' } }, channel: { id: ig.id, quota: { used: 4, total: 100 } } });

    // nothing renews this token (spec §3, like LinkedIn): the route says so and calls nothing
    const before = fp.calls.length;
    res = await send('POST', `/api/channels/${ig.id}/refresh`);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'no_credential' });
    expect(fp.calls.length).toBe(before);

    // a revoked token (code 190) marks the channel needs_reconnect
    fp.on('GET', `${IG_V}/${IG}/content_publishing_limit`, { status: 400, json: { error: { message: 'Error validating access token', type: 'OAuthException', code: 190, error_subcode: 460 } } });
    res = await send('POST', `/api/channels/${ig.id}/check`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ probe: { health: 'needs_reconnect' } });
    const after = (await (await get('/api/channels')).json()) as { items: { id: string; health: string; healthReason: string }[] };
    expect(after.items.find((i) => i.id === ig.id)).toMatchObject({ health: 'needs_reconnect', healthReason: 'Instagram access expired or was revoked. Paste a new token.' });
    const events = await tdb().dbs.owner.selectFrom('event').select(['type', 'payload']).where('subject_id', '=', ig.id).execute();
    expect(events.map((e) => e.type)).toContain('channel.unhealthy');

    // reconnecting with a new token recovers it and keeps the id
    res = await send('POST', '/api/connect/instagram/token', { accessToken: IG_TOKEN_3, tokenLifetimeDays: 60 });
    expect(await res.json()).toMatchObject({ reconnected: true, channel: { id: ig.id, health: 'healthy' } });
    const events2 = await tdb().dbs.owner.selectFrom('event').select(['type']).where('subject_id', '=', ig.id).execute();
    expect(events2.map((e) => e.type)).toContain('channel.recovered');
  });
});

describe('Facebook token connect (platforms/facebook.md §2)', () => {
  const FB_USER_TOKEN = 'EAAG-route-test-facebook-user-token-0123456789';
  const FB_PAGE_TOKEN = 'EAAG-route-test-facebook-page-token-aaaaaaaa';
  const FB_PAGE2_TOKEN = 'EAAG-route-test-facebook-page-token-bbbbbbbb';
  const PAGE_A = '111222333444555';
  const PAGE_B = '555444333222111';

  function installPages(): void {
    fp.on('GET', `${IG_V}/me/accounts`, {
      json: {
        data: [
          { id: PAGE_A, name: 'Gigaholics', access_token: FB_PAGE_TOKEN, tasks: ['CREATE_CONTENT', 'MANAGE'] },
          { id: PAGE_B, name: 'Clips HQ', access_token: FB_PAGE2_TOKEN, tasks: ['CREATE_CONTENT'] },
        ],
      },
    });
    fp.on('GET', `${IG_V}/debug_token`, { json: { data: { is_valid: true, expires_at: 0 } } });
    fp.on('GET', new RegExp(`^${IG_V}/\\d+/picture$`), { json: { data: { url: 'https://scontent.example/page.jpg' } } });
  }

  it('asks which Page, then connects the one picked and stores only its token', async () => {
    installPages();
    let res = await send('POST', '/api/connect/facebook/token', { accessToken: FB_USER_TOKEN });
    expect(res.status).toBe(200);
    let text = await res.text();
    expect(text).not.toContain('EAAG');
    expect(JSON.parse(text)).toEqual({
      status: 'choose_page',
      pages: [
        { id: PAGE_A, name: 'Gigaholics' },
        { id: PAGE_B, name: 'Clips HQ' },
      ],
    });

    res = await send('POST', '/api/connect/facebook/token', { accessToken: FB_USER_TOKEN, pageId: PAGE_B });
    expect(res.status).toBe(200);
    text = await res.text();
    expect(text).not.toContain('EAAG');
    const done = JSON.parse(text) as { status: string; reconnected: boolean; channel: { id: string; externalId: string; displayName: string; connectorId: string; tokenExpiresAt: string | null }; page: unknown };
    expect(done).toMatchObject({ status: 'connected', reconnected: false, channel: { externalId: PAGE_B, displayName: 'Clips HQ', connectorId: 'facebook', tokenExpiresAt: null }, page: { name: 'Clips HQ', expiresAt: null, expiryKnown: true } });

    const owner = tdb().dbs.owner;
    const ch = await owner.selectFrom('channel').selectAll().where('id', '=', done.channel.id).executeTakeFirstOrThrow();
    const cred = await readCredential(owner, ta.deps.vault, workspaceId, ch.credential_id ?? '', tokenSecretSchema);
    expect(cred?.secret.accessToken).toBe(FB_PAGE2_TOKEN);

    // The same token again for the same Page: a reconnect of the same channel.
    res = await send('POST', '/api/connect/facebook/token', { accessToken: FB_USER_TOKEN, pageId: PAGE_B });
    expect(await res.json()).toMatchObject({ status: 'connected', reconnected: true, channel: { id: done.channel.id } });
    expect(cap.text()).not.toContain(FB_USER_TOKEN);
    expect(cap.text()).not.toContain(FB_PAGE2_TOKEN);
  });

  it('refuses a Page the token cannot reach, and a malformed Page id', async () => {
    installPages();
    let res = await send('POST', '/api/connect/facebook/token', { accessToken: FB_USER_TOKEN, pageId: '999' });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: 'validation' });
    res = await send('POST', '/api/connect/facebook/token', { accessToken: FB_USER_TOKEN, pageId: 'not-a-page' });
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain(FB_USER_TOKEN);
  });
});

describe('YouTube OAuth connect', () => {
  let challenge = '';

  function installGoogle(o: { refreshToken?: boolean } = {}): void {
    fp.on('POST', '/token', (call) => {
      const form = formOf(call);
      if (form.get('grant_type') !== 'authorization_code') return { status: 400, json: { error: 'unsupported_grant_type' } };
      if (form.get('client_id') !== CLIENT_ID || form.get('client_secret') !== CLIENT_SECRET) return { status: 401, json: { error: 'invalid_client' } };
      if (form.get('code') !== AUTH_CODE) return { status: 400, json: { error: 'invalid_grant', error_description: 'Bad Request' } };
      if (pkceChallenge(form.get('code_verifier') ?? '') !== challenge) return { status: 400, json: { error: 'invalid_grant', error_description: 'Invalid code verifier.' } };
      if (form.get('redirect_uri') !== 'http://localhost:5173/api/connect/youtube/callback') return { status: 400, json: { error: 'redirect_uri_mismatch' } };
      return {
        json: {
          access_token: YT_TOKEN,
          expires_in: 3599,
          ...(o.refreshToken === false ? {} : { refresh_token: YT_REFRESH }),
          scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
          token_type: 'Bearer',
        },
      };
    });
    fp.on('GET', '/youtube/v3/channels', {
      json: { items: [{ id: YT_CHANNEL, snippet: { title: 'Acme on YouTube', customUrl: '@acme', thumbnails: { default: { url: 'https://yt3.example/a.jpg' } } }, contentDetails: { relatedPlaylists: { uploads: 'UUroutetestchannel000001' } } }] },
    });
  }

  async function start(query = '', c = cookie): Promise<{ state: string; url: URL; res: Response }> {
    const res = await get(`/api/connect/youtube/start${query}`, c);
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const url = location(res);
    challenge = url.searchParams.get('code_challenge') ?? '';
    return { state: url.searchParams.get('state') ?? '', url, res };
  }

  async function callback(params: Record<string, string>, c = cookie): Promise<URL> {
    const res = await get(`/api/connect/youtube/callback?${new URLSearchParams(params).toString()}`, c);
    expect(res.status).toBe(302);
    return location(res);
  }

  it('redirects to Google with state + S256 PKCE, storing only the state hash', async () => {
    const { state, url } = await start();
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: CLIENT_ID,
      redirect_uri: 'http://localhost:5173/api/connect/youtube/callback',
      response_type: 'code',
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      code_challenge_method: 'S256',
    });
    expect(Buffer.from(state, 'base64url')).toHaveLength(16);
    const rows = await sql<{ state_hash: string; expires_at: Date; session_id: string }>`select * from oauth_state order by created_at`.execute(tdb().dbs.owner);
    const row = rows.rows.at(-1);
    expect(row?.state_hash).toBe(createHash('sha256').update(state).digest('hex'));
    expect(JSON.stringify(rows.rows)).not.toContain(state);
    expect((row?.expires_at.getTime() ?? 0) - clock.getTime()).toBe(10 * 60_000);
  });

  it('rejects a bad, foreign-session, expired or replayed state', async () => {
    installGoogle();
    expect(Object.fromEntries((await callback({ code: AUTH_CODE, state: 'not-a-real-state-value' })).searchParams)).toMatchObject({ error: 'invalid_state' });
    expect(Object.fromEntries((await callback({ code: AUTH_CODE })).searchParams)).toMatchObject({ error: 'invalid_state' });

    // another session of the same user cannot use this session's state (and the state is burnt)
    const s1 = await start();
    const signIn = await ta.app.request('/api/auth/sign-in/email', jsonInit(ta.deps, 'POST', { email: EMAIL, password: PASSWORD }));
    expect(signIn.status).toBe(200);
    const other = cookieFrom(signIn);
    expect((await callback({ code: AUTH_CODE, state: s1.state }, other)).searchParams.get('error')).toBe('invalid_state');
    expect((await callback({ code: AUTH_CODE, state: s1.state })).searchParams.get('error')).toBe('invalid_state');

    // expired after 10 minutes
    const s2 = await start();
    clock = new Date(clock.getTime() + 10 * 60_000 + 1000);
    expect((await callback({ code: AUTH_CODE, state: s2.state })).searchParams.get('error')).toBe('state_expired');

    // the user cancelled on Google's page
    const s3 = await start();
    expect(Object.fromEntries((await callback({ error: 'access_denied', state: s3.state })).searchParams)).toMatchObject({ error: 'access_denied' });
    expect(fp.callsTo('POST', '/token')).toHaveLength(0);
  });

  it('exchanges the code with the PKCE verifier, creates the channel, and burns the state', async () => {
    installGoogle();
    const { state } = await start();
    const back = await callback({ code: AUTH_CODE, state, scope: 'https://www.googleapis.com/auth/youtube.upload' });
    expect(back.origin + back.pathname).toBe('http://localhost:5173/channels');
    const channelId = back.searchParams.get('connected');
    expect(channelId).toMatch(/^[0-9a-f-]{36}$/);
    const owner = tdb().dbs.owner;
    const ch = await owner.selectFrom('channel').selectAll().where('id', '=', channelId ?? '').executeTakeFirstOrThrow();
    expect(ch).toMatchObject({ connector_id: 'youtube', external_id: YT_CHANNEL, display_name: 'Acme on YouTube', handle: '@acme', settings: { uploadsPlaylistId: 'UUroutetestchannel000001' } });
    expect(ch.app_credential_id).not.toBeNull();
    const cred = await readCredential(owner, ta.deps.vault, workspaceId, ch.credential_id ?? '', tokenSecretSchema);
    expect(cred?.secret).toMatchObject({ accessToken: YT_TOKEN, refreshToken: YT_REFRESH });
    expect(cred?.kind).toBe('oauth');
    // replay
    expect((await callback({ code: AUTH_CODE, state })).searchParams.get('error')).toBe('invalid_state');

    const list = (await (await get('/api/channels')).json()) as { items: { id: string; tokenExpiresAt: string | null; quota: unknown }[] };
    expect(list.items.find((i) => i.id === channelId)).toMatchObject({ tokenExpiresAt: null, quota: { used: 0, total: 100, label: 'uploads today' } });

    // the app can no longer be deleted
    const del = await send('DELETE', '/api/app-credentials/youtube');
    expect(del.status).toBe(409);
    expect(await del.json()).toMatchObject({ code: 'app_credential_in_use' });
  });

  it('reconnect keeps the channel id and the saved refresh token when Google omits it', async () => {
    const owner = tdb().dbs.owner;
    const existing = await owner.selectFrom('channel').selectAll().where('connector_id', '=', 'youtube').where('deleted_at', 'is', null).executeTakeFirstOrThrow();
    installGoogle({ refreshToken: false });
    const { state } = await start(`?reconnectChannelId=${existing.id}`);
    const back = await callback({ code: AUTH_CODE, state });
    expect(Object.fromEntries(back.searchParams)).toEqual({ connected: existing.id, reconnected: '1' });
    const cred = await readCredential(owner, ta.deps.vault, workspaceId, existing.credential_id ?? '', tokenSecretSchema);
    expect(cred?.secret.refreshToken).toBe(YT_REFRESH);
    expect(cred?.version).toBe(2);
  });

  it('a refresh Google never answered changes nothing; once Google answers, Check now heals a needs_reconnect channel (ADR 0020)', async () => {
    const owner = tdb().dbs.owner;
    const ch = await owner.selectFrom('channel').selectAll().where('connector_id', '=', 'youtube').where('deleted_at', 'is', null).executeTakeFirstOrThrow();
    const credentialId = ch.credential_id ?? '';
    await owner.updateTable('credential').set({ last_refresh_error: null, expires_at: new Date(Date.now() - 60_000) }).where('id', '=', credentialId).execute();

    // No answer at all (the connection is refused, like a proxy that is down): nothing is recorded.
    fp.on('POST', '/token', () => {
      throw transportError('ECONNREFUSED');
    });
    let res = await send('POST', `/api/channels/${ch.id}/refresh`);
    expect(res.status).not.toBe(200);
    expect(await owner.selectFrom('credential').select('last_refresh_error').where('id', '=', credentialId).executeTakeFirstOrThrow()).toEqual({ last_refresh_error: null });
    expect(await owner.selectFrom('channel').select('health').where('id', '=', ch.id).executeTakeFirstOrThrow()).toEqual({ health: ch.health });

    // A channel left needs_reconnect by an outage (as on 2026-12-04): once Google answers again,
    // Check now refreshes the token and the channel is healthy, with no new sign-in.
    await owner.updateTable('channel').set({ health: 'needs_reconnect', health_reason: 'Could not reach Google (EPROXY_UNREACHABLE); retrying.' }).where('id', '=', ch.id).execute();
    fp.on('POST', '/token', (call) => {
      const form = formOf(call);
      if (form.get('grant_type') !== 'refresh_token' || form.get('refresh_token') !== YT_REFRESH) return { status: 400, json: { error: 'invalid_grant' } };
      return { json: { access_token: 'ya29.route-test-refreshed-token', expires_in: 3599, token_type: 'Bearer' } };
    });
    res = await send('POST', `/api/channels/${ch.id}/check`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ probe: { health: 'healthy' }, channel: { id: ch.id, health: 'healthy' } });
    const events = await owner.selectFrom('event').select(['type']).where('subject_id', '=', ch.id).orderBy('seq').execute();
    expect(events.map((e) => e.type).at(-1)).toBe('channel.recovered');
  });

  it('without the app credential the start route sends the owner back with a clear error', async () => {
    // The app is in use (delete is refused), so drop its secret to exercise the start-route guard.
    await tdb()
      .dbs.owner.updateTable('platform_app')
      .set({ secret_id: null, secret_ciphertext: null, secret_nonce: null, secret_wrapped_dek: null, secret_dek_nonce: null, secret_key_id: null })
      .where('platform', '=', 'youtube')
      .execute();
    const res = await get('/api/connect/youtube/start');
    expect(res.status).toBe(302);
    expect(Object.fromEntries(location(res).searchParams)).toMatchObject({ error: 'needs_app_credential' });
  });
});

describe('LinkedIn OAuth connect', () => {
  const REDIRECT = 'http://localhost:5173/api/connect/linkedin/callback';

  function installLinkedin(o: { sub?: string; token?: string } = {}): void {
    fp.on('POST', '/oauth/v2/accessToken', (call) => {
      const form = formOf(call);
      if (form.get('grant_type') !== 'authorization_code') return { status: 400, json: { error: 'invalid_request', error_description: 'bad grant type' } };
      if (form.get('client_id') !== LI_CLIENT_ID || form.get('client_secret') !== LI_CLIENT_SECRET) return { status: 401, json: { error: 'invalid_client' } };
      if (form.get('code') !== LI_CODE) return { status: 401, json: { error: 'invalid_request', error_description: 'authorization code not found' } };
      if (form.get('redirect_uri') !== REDIRECT) return { status: 400, json: { error: 'invalid_redirect_uri' } };
      // LinkedIn documents no PKCE for this flow: nothing PKCE-related may be sent.
      if (form.has('code_verifier')) return { status: 400, json: { error: 'invalid_request', error_description: 'unexpected code_verifier' } };
      return { json: { access_token: o.token ?? LI_TOKEN, expires_in: 5_184_000, scope: 'openid profile w_member_social' } };
    });
    fp.on('GET', '/v2/userinfo', { json: { sub: o.sub ?? LI_SUB, name: 'Ada Example', picture: 'https://media.licdn.example/a.jpg' } });
  }

  async function start(query = ''): Promise<{ state: string; url: URL; raw: string }> {
    const res = await get(`/api/connect/linkedin/start${query}`);
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const url = location(res);
    return { state: url.searchParams.get('state') ?? '', url, raw: res.headers.get('location') ?? '' };
  }

  async function callback(params: Record<string, string>): Promise<URL> {
    const res = await get(`/api/connect/linkedin/callback?${new URLSearchParams(params).toString()}`);
    expect(res.status).toBe(302);
    return location(res);
  }

  it('asks for the LinkedIn app first, then stores it without returning the secret', async () => {
    const before = await get('/api/connect/linkedin/start');
    expect(Object.fromEntries(location(before).searchParams)).toMatchObject({ error: 'needs_app_credential', message: 'Add your LinkedIn app (client ID and secret) in Settings → Platform apps first.' });
    const res = await send('PUT', '/api/app-credentials/linkedin', { clientId: LI_CLIENT_ID, clientSecret: LI_CLIENT_SECRET });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(LI_CLIENT_SECRET);
    expect(JSON.parse(text)).toMatchObject({ appCredential: { platform: 'linkedin', clientId: LI_CLIENT_ID, hasSecret: true } });
  });

  it('redirects to LinkedIn with a state and no PKCE', async () => {
    const { state, url, raw } = await start();
    expect(url.origin + url.pathname).toBe('https://www.linkedin.com/oauth/v2/authorization');
    expect(Object.fromEntries(url.searchParams)).toEqual({ response_type: 'code', client_id: LI_CLIENT_ID, redirect_uri: REDIRECT, state, scope: 'openid profile w_member_social' });
    expect(raw).toContain('scope=openid%20profile%20w_member_social');
    expect(Buffer.from(state, 'base64url')).toHaveLength(16);
    const rows = await sql<{ state_hash: string; connector_id: string }>`select * from oauth_state where connector_id = 'linkedin' order by created_at`.execute(tdb().dbs.owner);
    expect(rows.rows.at(-1)?.state_hash).toBe(createHash('sha256').update(state).digest('hex'));
    expect(JSON.stringify(rows.rows)).not.toContain(state);
  });

  it('refuses a sign-in started from another website, and starts none of its own', async () => {
    const count = async (): Promise<number> => Number((await sql<{ n: string }>`select count(*) as n from oauth_state`.execute(tdb().dbs.owner)).rows[0]?.n ?? 0);
    const before = await count();
    for (const site of ['cross-site', 'same-site']) {
      const res = await ta.app.request('/api/connect/linkedin/start', { headers: { cookie, 'sec-fetch-site': site } });
      expect(res.status, site).toBe(403);
      expect(await res.json(), site).toMatchObject({ code: 'cross_site' });
      expect(res.headers.get('location'), site).toBeNull();
    }
    expect(await count()).toBe(before);
    // The same rule covers every other /api route, of any method: another site cannot make the
    // owner's browser run the health checks or read anything.
    for (const path of ['/api/doctor', '/api/channels', '/api/me']) {
      const res = await ta.app.request(path, { headers: { cookie, 'sec-fetch-site': 'cross-site' } });
      expect(res.status, path).toBe(403);
    }
    // The platform's redirect back after a sign-in is the one cross-site arrival that is expected.
    const back = await ta.app.request('/api/connect/linkedin/callback?state=x', { headers: { cookie, 'sec-fetch-site': 'cross-site' } });
    expect(back.status).toBe(302);
    expect(location(back).searchParams.get('error')).toBe('invalid_state');
    // From our own page, or typed into the address bar, it goes to LinkedIn as before.
    for (const site of ['same-origin', 'none']) {
      const res = await ta.app.request('/api/connect/linkedin/start', { headers: { cookie, 'sec-fetch-site': site } });
      expect(location(res).hostname, site).toBe('www.linkedin.com');
    }
  });

  it('tells a cancelled sign-in apart, and refuses a state issued for another platform', async () => {
    installLinkedin();
    const s1 = await start();
    expect(Object.fromEntries((await callback({ error: 'user_cancelled_authorize', error_description: 'The user cancelled', state: s1.state })).searchParams)).toMatchObject({ error: 'access_denied', message: 'LinkedIn sign-in was cancelled.' });
    const s2 = await start();
    const res = await get(`/api/connect/youtube/callback?${new URLSearchParams({ code: LI_CODE, state: s2.state }).toString()}`);
    expect(location(res).searchParams.get('error')).toBe('invalid_state');
    expect(fp.callsTo('POST', '/oauth/v2/accessToken')).toHaveLength(0);
  });

  it('creates the channel, shows when the sign-in runs out, and burns the state', async () => {
    installLinkedin();
    const { state } = await start();
    const back = await callback({ code: LI_CODE, state });
    expect(back.origin + back.pathname).toBe('http://localhost:5173/channels');
    const channelId = back.searchParams.get('connected');
    expect(channelId).toMatch(/^[0-9a-f-]{36}$/);
    const owner = tdb().dbs.owner;
    const ch = await owner.selectFrom('channel').selectAll().where('id', '=', channelId ?? '').executeTakeFirstOrThrow();
    expect(ch).toMatchObject({ connector_id: 'linkedin', external_id: LI_SUB, display_name: 'Ada Example', settings: { authorUrn: `urn:li:person:${LI_SUB}` } });
    expect(ch.app_credential_id).not.toBeNull();
    const cred = await readCredential(owner, ta.deps.vault, workspaceId, ch.credential_id ?? '', tokenSecretSchema);
    expect(cred?.secret.accessToken).toBe(LI_TOKEN);
    expect(cred?.secret.refreshToken).toBeUndefined();
    expect(cred?.expiresAt?.getTime()).toBe(clock.getTime() + 60 * 24 * 3600 * 1000);
    expect((await callback({ code: LI_CODE, state })).searchParams.get('error')).toBe('invalid_state');

    const list = (await (await get('/api/channels')).json()) as { items: { id: string; health: string; tokenExpiresAt: string | null; quota: { used: number; total: number } | null }[] };
    const item = list.items.find((i) => i.id === channelId);
    expect(item).toMatchObject({ health: 'healthy', quota: { used: 0, total: 30 } });
    expect(item?.tokenExpiresAt).toBe(new Date(clock.getTime() + 60 * 24 * 3600 * 1000).toISOString());
  });

  it('warns in the last two weeks and asks to reconnect once the 60 days are over', async () => {
    const saved = clock;
    const health = async (): Promise<string | undefined> => {
      const list = (await (await get('/api/channels')).json()) as { items: { connectorId: string; health: string }[] };
      return list.items.find((i) => i.connectorId === 'linkedin')?.health;
    };
    clock = new Date(saved.getTime() + 50 * 24 * 3600 * 1000);
    expect(await health()).toBe('expiring');
    clock = new Date(saved.getTime() + 61 * 24 * 3600 * 1000);
    expect(await health()).toBe('needs_reconnect');
    clock = saved;
  });

  it('signing in again reconnects the same channel; another account becomes a second channel', async () => {
    const owner = tdb().dbs.owner;
    const existing = await owner.selectFrom('channel').selectAll().where('connector_id', '=', 'linkedin').where('deleted_at', 'is', null).executeTakeFirstOrThrow();
    installLinkedin();
    const again = await start(`?reconnectChannelId=${existing.id}`);
    expect(Object.fromEntries((await callback({ code: LI_CODE, state: again.state })).searchParams)).toEqual({ connected: existing.id, reconnected: '1' });

    installLinkedin({ sub: LI_SUB_2, token: LI_TOKEN_2 });
    const other = await start();
    const back = await callback({ code: LI_CODE, state: other.state });
    const secondId = back.searchParams.get('connected');
    expect(secondId).toMatch(/^[0-9a-f-]{36}$/);
    expect(secondId).not.toBe(existing.id);
    expect(back.searchParams.get('reconnected')).toBeNull();
    const rows = await owner.selectFrom('channel').select(['external_id']).where('connector_id', '=', 'linkedin').where('deleted_at', 'is', null).orderBy('created_at').execute();
    expect(rows.map((r) => r.external_id)).toEqual([LI_SUB, LI_SUB_2]);

    // Reconnecting channel 1 while signed in to LinkedIn as account 2 changes nothing.
    const wrong = await start(`?reconnectChannelId=${existing.id}`);
    expect((await callback({ code: LI_CODE, state: wrong.state })).searchParams.get('error')).toBe('channel_mismatch');
  });
});

describe('Sandbox connect', () => {
  it('creates a sandbox channel through the registry connector', async () => {
    const res = await send('POST', '/api/connect/sandbox', { displayName: 'Demo', profile: 'flaky', idempotency: 'lookup' });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ channel: { connectorId: 'sandbox', displayName: 'Demo', settings: { profile: 'flaky', idempotency: 'lookup' }, tokenExpiresAt: null } });
  });
});

describe('DELETE /api/channels/:id', () => {
  it('refuses while posts are scheduled or publishing, then soft-deletes and drops the token', async () => {
    const owner = tdb().dbs.owner;
    const ch = await owner.selectFrom('channel').selectAll().where('connector_id', '=', 'instagram').where('deleted_at', 'is', null).executeTakeFirstOrThrow();
    const piece = await owner.insertInto('piece').values({ workspace_id: workspaceId, base_text: 'hello' }).returning('id').executeTakeFirstOrThrow();
    const due = new Date(clock.getTime() + 3600_000);
    const delivery = await owner
      .insertInto('delivery')
      .values({ workspace_id: workspaceId, piece_id: piece.id, channel_id: ch.id, occurrence_at: due, prepare_at: due, due_at: due, state: 'scheduled' })
      .returning('id')
      .executeTakeFirstOrThrow();
    let res = await send('DELETE', `/api/channels/${ch.id}`);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'channel_in_use' });
    await owner.updateTable('delivery').set({ state: 'publishing' }).where('id', '=', delivery.id).execute();
    res = await send('DELETE', `/api/channels/${ch.id}`);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'publishing_in_progress' });
    await owner.updateTable('delivery').set({ state: 'published' }).where('id', '=', delivery.id).execute();
    res = await send('DELETE', `/api/channels/${ch.id}`);
    expect(res.status).toBe(204);
    const list = (await (await get('/api/channels')).json()) as { items: { id: string }[] };
    expect(list.items.map((i) => i.id)).not.toContain(ch.id);
    const gone = await owner.selectFrom('channel').selectAll().where('id', '=', ch.id).executeTakeFirstOrThrow();
    expect(gone.deleted_at).not.toBeNull();
    expect(gone.credential_id).toBeNull();
    expect(await owner.selectFrom('credential').select('id').where('id', '=', ch.credential_id ?? '').execute()).toHaveLength(0);
    expect((await send('DELETE', `/api/channels/${ch.id}`)).status).toBe(404);
  });
});

describe('logs', () => {
  it('captured logs never contain tokens, client secrets, codes or states', () => {
    const text = cap.text();
    expect(cap.lines.length).toBeGreaterThan(10);
    for (const secret of [IG_TOKEN, IG_TOKEN_2, IG_TOKEN_3, CLIENT_SECRET, YT_TOKEN, YT_REFRESH, AUTH_CODE, LI_CLIENT_SECRET, LI_TOKEN, LI_TOKEN_2, LI_CODE]) expect(text).not.toContain(secret);
  });
});
