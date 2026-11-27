/**
 * YouTube connector contract tests (connectors.md §6, first-run.md §13.4): OAuth helpers, token
 * exchange and refresh, the resumable upload (308 resume, unknown outcome + status probe), the
 * publishAt path, reconcile, verify and the error table, against a fake Google API behind the shared
 * HTTP client's injectable fetch. Error fixtures follow Google's documented JSON shapes.
 */
import { describe, expect, it } from 'vitest';
import { YOUTUBE_LIMITS, youtubeSettingsSchema, type MediaProbe, type YoutubeSettings } from '@cloudclipp/shared';
import { nextMidnightInZone, startOfDayInZone } from '@cloudclipp/shared/connectors-extra/index';
import { captureLogger, fakeApp, FakeMedia, FakePlatform, formOf, jsonOf, testConnectCtx, testCtx, testRefreshCtx, transportError, type FakeReply, type RecordedCall } from '../../../test/connectors/fake-platform';
import { matchErrorTable } from '../error-table';
import { ConnectorError, validateManifest, type AttemptInput, type PartInput, type PartMedia, type PreparedRef } from '../sdk';
import { classifyYoutubeError, errorTable } from './errors';
import { createYoutubeConnector, NATIVE_SCHEDULE_MIN_LEAD_MS, youtubeConnector } from './index';
import * as ytApi from './api';
import { buildAuthorizeUrl, createOAuthState, createPkcePair, hashState, isWellFormedState, pkceChallenge } from './oauth';

const NOW = new Date('2026-11-11T12:00:00.000Z');
const TOKEN = 'ya29.test-access-token-abcdefghijklmnop';
const NEW_TOKEN = 'ya29.refreshed-access-token-zyxwvut';
const REFRESH = '1//0g-test-refresh-token-0123456789';
const SECRET = 'GOCSPX-test-client-secret';
const CODE = '4/0AY0e-g7-test-authorization-code';
const CHANNEL = 'UCabcdefghijklmnopqrstuv';
const UPLOADS = 'UUabcdefghijklmnopqrstuv';
const VID_ASSET = '33333333-3333-4333-8333-333333333333';
const KIB = 1024;
const CHUNK = 256 * KIB;
const UPLOAD_PATH = '/upload/youtube/v3/videos';

const yt = createYoutubeConnector({ chunkBytes: CHUNK });

const videoProbe = (o: Partial<Extract<MediaProbe, { kind: 'video' }>> = {}): MediaProbe => ({
  kind: 'video', container: 'mp4', formatName: 'mov,mp4', durationSec: 60, bytes: 0, bitrate: null, width: 1920, height: 1080, rotation: 0, fps: 30,
  videoCodec: 'h264', videoCodecName: 'h264', videoProfile: 'High', pixFmt: 'yuv420p', colorTransfer: null, colorPrimaries: null, hdr: false, videoBitrate: null, audio: null, ...o,
});

function fileOf(bytes: number): Buffer {
  const b = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i++) b[i] = i % 251;
  return b;
}

function media(bytes: number): PartMedia {
  return { assetId: VID_ASSET, renditionId: null, kind: 'video', mime: 'video/mp4', bytes, probe: videoProbe({ bytes }), altText: null, coverMs: null };
}

function part(bytes: number, dueAt = new Date(NOW.getTime() + 3 * 3600_000), text = 'Behind the scenes'): PartInput {
  return { id: '44444444-4444-4444-8444-444444444444', deliveryId: '55555555-5555-4555-8555-555555555555', seq: 1, kind: 'root', text, postTypeId: 'video', media: [media(bytes)], parentPlatformId: null, dueAt };
}

function settings(s: Partial<YoutubeSettings> = {}): YoutubeSettings {
  return youtubeSettingsSchema.parse({ title: 'Studio tour', privacy: 'unlisted', madeForKids: false, tags: ['studio', 'behind the scenes'], ...s });
}

function attempt(dispatchedAt: Date): AttemptInput {
  return { id: '66666666-6666-4666-8666-666666666666', attemptNo: 1, idemKey: 'cc:p', outcome: 'unknown', dispatchedAt, deadlineAt: new Date(dispatchedAt.getTime() + 120_000), platformId: null };
}

function googleError(status: number, reason: string, message = 'error'): FakeReply {
  return { status, json: { error: { code: status, message, errors: [{ message, domain: 'youtube.video', reason }] } } };
}

function oauthError(status: number, error: string, description = 'error'): FakeReply {
  return { status, json: { error, error_description: description } };
}

// ------------------------------------------------------------------ a fake resumable upload service

type Fault = 'reset_before_store' | 'reset_after_store' | 'server_error' | 'partial';

class FakeUploads {
  readonly sessions = new Map<string, { total: number; bytes: Buffer[]; received: number; videoId: string | null; metadata: unknown; headers: Record<string, string> }>();
  readonly faults: { onChunk: number; fault: Fault }[] = [];
  #n = 0;
  #chunkNo = 0;
  sessionStarts = 0;

  constructor(readonly fp: FakePlatform) {
    fp.on('POST', UPLOAD_PATH, (call) => this.start(call));
    fp.on('PUT', UPLOAD_PATH, (call) => this.put(call));
  }

  start(call: RecordedCall): FakeReply {
    this.sessionStarts++;
    const id = `up-${++this.#n}`;
    this.sessions.set(id, { total: Number(call.headers['x-upload-content-length']), bytes: [], received: 0, videoId: null, metadata: jsonOf(call), headers: call.headers });
    return { status: 200, headers: { location: `https://www.googleapis.com${UPLOAD_PATH}?uploadType=resumable&upload_id=${id}` } };
  }

  put(call: RecordedCall): FakeReply {
    const s = this.sessions.get(call.url.searchParams.get('upload_id') ?? '');
    if (!s) return googleError(404, 'notFound', 'Upload session not found');
    const range = call.headers['content-range'] ?? '';
    const range0 = (): Record<string, string> => (s.received > 0 ? { range: `bytes=0-${s.received - 1}` } : {});
    if (range.startsWith('bytes */')) {
      return s.videoId ? { status: 200, json: { kind: 'youtube#video', id: s.videoId } } : { status: 308, headers: range0() };
    }
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
    if (!m) return googleError(400, 'badRequest', 'bad range');
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (end < start) return googleError(400, 'badRequest', 'bad range');
    const chunkNo = ++this.#chunkNo;
    const fault = this.faults.find((f) => f.onChunk === chunkNo)?.fault;
    if (fault === 'reset_before_store') throw transportError('ECONNRESET');
    if (fault === 'server_error') return { status: 503, json: { error: { code: 503, message: 'Backend Error', errors: [{ reason: 'backendError' }] } } };
    if (start !== s.received) return { status: 308, headers: range0() };
    const body = call.bodyRaw ?? new Uint8Array();
    const keep = fault === 'partial' ? Math.floor(body.length / 2) : body.length;
    s.bytes.push(Buffer.from(body.subarray(0, keep)));
    s.received += keep;
    const complete = s.received === s.total;
    if (complete) s.videoId = `vid-${this.#n}`;
    if (fault === 'reset_after_store') throw transportError('ECONNRESET');
    if (complete) return { status: 201, json: { kind: 'youtube#video', id: s.videoId } };
    return { status: 308, headers: range0() };
  }

  data(id = 'up-1'): Buffer {
    return Buffer.concat(this.sessions.get(id)?.bytes ?? []);
  }
}

function setup(bytes: number, o: { checkpoint?: (ref: PreparedRef) => Promise<void>; now?: Date; settingsChannel?: Record<string, string>; log?: ReturnType<typeof captureLogger>['log'] } = {}) {
  const fp = new FakePlatform();
  const uploads = new FakeUploads(fp);
  const file = fileOf(bytes);
  const m = new FakeMedia().add(VID_ASSET, file);
  const saved: PreparedRef[] = [];
  const now = o.now ?? NOW;
  const ctx = testCtx({
    fp,
    connectorId: 'youtube',
    externalId: CHANNEL,
    settings: o.settingsChannel ?? { uploadsPlaylistId: UPLOADS },
    token: TOKEN,
    now: () => now,
    media: m,
    app: fakeApp(),
    ...(o.log ? { log: o.log } : {}),
    extra: {
      checkpoint:
        o.checkpoint ??
        (async (ref: PreparedRef) => {
          saved.push(ref);
        }),
    },
  });
  return { fp, uploads, file, ctx, saved };
}

describe('youtube manifest', () => {
  it('validates and matches platforms/youtube.md §2-5', () => {
    const m = youtubeConnector.manifest;
    expect(validateManifest(m)).toEqual({ ok: true });
    expect(m.connect).toBe('oauth2_pkce');
    expect(m.appCredential).toBe('required');
    // youtube.force-ssl only for taking back a scheduled video (§3.1, ADR 0014).
    expect(m.scopes).toEqual(['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly', 'https://www.googleapis.com/auth/youtube.force-ssl']);
    expect(m.capabilities.nativeSchedule).toBe(true);
    expect(m.idempotency).toBe('container');
    expect(m.secondaryIdempotency).toBe('lookup');
    expect(m.rate).toEqual([
      { scope: 'app', op: 'upload', kind: 'calendar', capacity: 100, windowSeconds: 86_400, resetTz: 'America/Los_Angeles' },
      { scope: 'app', op: 'units', kind: 'calendar', capacity: 10_000, windowSeconds: 86_400, resetTz: 'America/Los_Angeles' },
    ]);
    expect(YOUTUBE_LIMITS).toMatchObject({ titleMaxChars: 100, descriptionMaxBytes: 5000, tagsMaxLength: 500, resumableChunkBytes: 8 * 1024 * 1024 });
    expect(m.prepareLeadSeconds({ postTypeId: 'video', media: [{ kind: 'video', bytes: 250 * 1024 * 1024 }], nativeSchedule: true })).toBe(3600 + 3 * 60);
    expect(m.token.refresh).toBe('oauth_refresh');
  });
});

describe('youtube error table', () => {
  const fixtures: { name: string; reply: FakeReply; kind: string; field?: string }[] = [
    { name: 'invalid_grant', reply: oauthError(400, 'invalid_grant', 'Token has been expired or revoked.'), kind: 'auth_revoked' },
    { name: 'invalid_client', reply: oauthError(401, 'invalid_client', 'The OAuth client was not found.'), kind: 'permission_missing' },
    { name: 'redirect_uri_mismatch', reply: oauthError(400, 'redirect_uri_mismatch', 'Bad Request'), kind: 'validation', field: 'redirectUri' },
    { name: '401 unauthenticated', reply: { status: 401, json: { error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } } }, kind: 'auth_expired' },
    { name: 'authError reason', reply: googleError(403, 'authError', 'Invalid Credentials'), kind: 'auth_expired' },
    { name: 'quotaExceeded', reply: googleError(403, 'quotaExceeded', 'The request cannot be completed because you have exceeded your quota.'), kind: 'quota_exhausted' },
    { name: 'uploadLimitExceeded (400)', reply: googleError(400, 'uploadLimitExceeded', 'The user has exceeded the number of videos they may upload.'), kind: 'quota_exhausted' },
    { name: 'rateLimitExceeded', reply: googleError(403, 'rateLimitExceeded', 'Rate Limit Exceeded'), kind: 'rate_limited' },
    { name: '429', reply: { status: 429, json: { error: { code: 429, message: 'Too Many Requests' } } }, kind: 'rate_limited' },
    { name: 'insufficientPermissions', reply: googleError(403, 'insufficientPermissions', 'Insufficient Permission'), kind: 'permission_missing' },
    { name: 'invalidTitle', reply: googleError(400, 'invalidTitle', 'The request metadata specifies an invalid or empty video title.'), kind: 'validation', field: 'title' },
    { name: 'invalidDescription', reply: googleError(400, 'invalidDescription', 'invalid description'), kind: 'validation', field: 'description' },
    { name: 'invalidTags', reply: googleError(400, 'invalidTags', 'invalid keywords'), kind: 'validation', field: 'tags' },
    { name: 'invalidCategoryId', reply: googleError(400, 'invalidCategoryId', 'invalid category'), kind: 'validation', field: 'categoryId' },
    { name: 'invalidPublishAt', reply: googleError(400, 'invalidPublishAt', 'invalid scheduled publishing time'), kind: 'validation', field: 'publishAt' },
    { name: 'invalidVideoMetadata', reply: googleError(400, 'invalidVideoMetadata', 'invalid metadata'), kind: 'validation' },
    { name: 'mediaBodyRequired', reply: googleError(400, 'mediaBodyRequired', 'no video content'), kind: 'validation', field: 'media' },
    { name: 'forbiddenPrivacySetting', reply: googleError(403, 'forbiddenPrivacySetting', 'invalid privacy setting'), kind: 'validation', field: 'privacy' },
    { name: 'forbiddenLicenseSetting', reply: googleError(403, 'forbiddenLicenseSetting', 'invalid license'), kind: 'validation' },
    { name: '503 backendError', reply: { status: 503, json: { error: { code: 503, message: 'Backend Error', errors: [{ reason: 'backendError' }] } } }, kind: 'transient' },
  ];

  it('maps every documented error shape and exercises every row', () => {
    const hit = new Set<object>();
    for (const f of fixtures) {
      const c = classifyYoutubeError({ status: f.reply.status ?? 200, json: f.reply.json, retryAfter: null }, NOW);
      expect(c.row.kind, f.name).toBe(f.kind);
      if (f.field) expect(c.row.field, f.name).toBe(f.field);
      const row = matchErrorTable(errorTable, c.facts);
      if (row) hit.add(row);
    }
    expect(errorTable.filter((r) => !hit.has(r)).map((r) => JSON.stringify(r.match))).toEqual([]);
  });

  it('quota errors reset at the next Pacific midnight; unmapped 4xx show the raw reason', () => {
    const q = classifyYoutubeError({ status: 403, json: googleError(403, 'quotaExceeded').json, retryAfter: null }, NOW);
    expect(q.retryAt).toEqual(new Date('2026-11-12T08:00:00.000Z'));
    const u = classifyYoutubeError({ status: 400, json: googleError(400, 'somethingNew', 'nope').json, retryAfter: null }, NOW);
    expect(u.mapped).toBe(false);
    expect(u.row.kind).toBe('validation');
    expect(u.row.userMessage).toMatch(/400\/somethingNew/);
  });
});

describe('Pacific quota windows', () => {
  it('handles standard time, daylight time and the DST change', () => {
    const tz = 'America/Los_Angeles';
    expect(nextMidnightInZone(NOW, tz)).toEqual(new Date('2026-11-12T08:00:00.000Z'));
    expect(nextMidnightInZone(new Date('2026-07-01T12:00:00Z'), tz)).toEqual(new Date('2026-07-02T07:00:00.000Z'));
    expect(nextMidnightInZone(new Date('2026-03-07T20:00:00Z'), tz)).toEqual(new Date('2026-03-08T08:00:00.000Z'));
    expect(nextMidnightInZone(new Date('2026-03-08T12:00:00Z'), tz)).toEqual(new Date('2026-03-09T07:00:00.000Z'));
    expect(nextMidnightInZone(new Date('2026-12-31T09:00:00Z'), tz)).toEqual(new Date('2027-01-01T08:00:00.000Z'));
    expect(startOfDayInZone(NOW, tz)).toEqual(new Date('2026-11-11T08:00:00.000Z'));
  });
});

describe('youtube OAuth helpers (state + PKCE)', () => {
  it('uses a 128-bit state, stores only its hash, and S256 challenges (RFC 7636 vector)', () => {
    const { state, stateHash } = createOAuthState();
    expect(Buffer.from(state, 'base64url')).toHaveLength(16);
    expect(isWellFormedState(state)).toBe(true);
    expect(isWellFormedState('short')).toBe(false);
    expect(stateHash).toBe(hashState(state));
    expect(stateHash).toMatch(/^[0-9a-f]{64}$/);
    expect(createOAuthState().state).not.toBe(state);
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    const pair = createPkcePair();
    expect(pair.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pair.codeChallenge).toBe(pkceChallenge(pair.codeVerifier));
  });

  it('builds the consent URL with offline access, forced consent and S256', () => {
    const url = new URL(buildAuthorizeUrl({ clientId: 'cid', redirectUri: 'http://localhost:5173/api/connect/youtube/callback', state: 's'.repeat(22), codeChallenge: 'ch' }));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'cid',
      redirect_uri: 'http://localhost:5173/api/connect/youtube/callback',
      response_type: 'code',
      scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.force-ssl',
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state: 's'.repeat(22),
      code_challenge: 'ch',
      code_challenge_method: 'S256',
    });
  });
});

describe('youtube connect and refresh', () => {
  const tokenReply: FakeReply = { json: { access_token: TOKEN, expires_in: 3599, refresh_token: REFRESH, scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly', token_type: 'Bearer' } };
  const channelsReply: FakeReply = {
    json: { items: [{ id: CHANNEL, snippet: { title: 'Acme Studio', customUrl: '@acmestudio', thumbnails: { default: { url: 'https://yt3.example/a.jpg' } } }, contentDetails: { relatedPlaylists: { uploads: UPLOADS } } }] },
  };

  it('exchanges the code with the PKCE verifier and the owner client, then reads the channel', async () => {
    const fp = new FakePlatform();
    fp.on('POST', '/token', tokenReply);
    fp.on('GET', '/youtube/v3/channels', channelsReply);
    const r = await youtubeConnector.connect(testConnectCtx({ fp, now: () => NOW, app: fakeApp() }), { kind: 'oauth_code', code: CODE, codeVerifier: 'v'.repeat(43), redirectUri: 'http://localhost:5173/api/connect/youtube/callback' });
    expect(Object.fromEntries(formOf(fp.callsTo('POST', '/token')[0]!))).toEqual({
      grant_type: 'authorization_code',
      code: CODE,
      redirect_uri: 'http://localhost:5173/api/connect/youtube/callback',
      client_id: 'client-123.apps.googleusercontent.com',
      client_secret: SECRET,
      code_verifier: 'v'.repeat(43),
    });
    const ch = fp.callsTo('GET', '/youtube/v3/channels')[0]!;
    expect(ch.url.searchParams.get('mine')).toBe('true');
    expect(ch.url.searchParams.get('part')).toBe('snippet,contentDetails');
    expect(ch.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(r).toMatchObject({ externalId: CHANNEL, displayName: 'Acme Studio', handle: '@acmestudio', avatarUrl: 'https://yt3.example/a.jpg', settings: { uploadsPlaylistId: UPLOADS } });
    expect(r.credential).toMatchObject({ kind: 'oauth', secret: { accessToken: TOKEN, refreshToken: REFRESH }, expiresAt: new Date(NOW.getTime() + 3599_000) });
  });

  it('refuses a missing upload scope, an account without a channel, invalid_grant and a missing app', async () => {
    const fp = new FakePlatform();
    fp.on('POST', '/token', { json: { access_token: TOKEN, expires_in: 3599, refresh_token: REFRESH, scope: 'https://www.googleapis.com/auth/youtube.readonly' } });
    const input = { kind: 'oauth_code' as const, code: CODE, codeVerifier: 'v'.repeat(43), redirectUri: 'http://x/cb' };
    await expect(youtubeConnector.connect(testConnectCtx({ fp, app: fakeApp() }), input)).rejects.toMatchObject({ kind: 'permission_missing' });
    fp.on('POST', '/token', tokenReply);
    fp.on('GET', '/youtube/v3/channels', { json: { items: [] } });
    await expect(youtubeConnector.connect(testConnectCtx({ fp, app: fakeApp() }), input)).rejects.toMatchObject({ kind: 'validation' });
    fp.on('POST', '/token', oauthError(400, 'invalid_grant', 'Bad Request'));
    await expect(youtubeConnector.connect(testConnectCtx({ fp, app: fakeApp() }), input)).rejects.toMatchObject({ kind: 'auth_revoked' });
    await expect(youtubeConnector.connect(testConnectCtx({ fp }), input)).rejects.toMatchObject({ kind: 'permission_missing' });
  });

  it('refresh keeps the saved refresh token when Google omits it, stores a rotated one', async () => {
    const fp = new FakePlatform();
    fp.on('POST', '/token', { json: { access_token: NEW_TOKEN, expires_in: 3599, token_type: 'Bearer' } });
    const cred = { kind: 'oauth' as const, secret: { accessToken: TOKEN, refreshToken: REFRESH, scope: 'x' }, expiresAt: NOW, refreshAfter: NOW };
    const rctx = () => testRefreshCtx({ fp, connectorId: 'youtube', externalId: CHANNEL, now: () => NOW, app: fakeApp() });
    const r = await youtubeConnector.refresh(rctx(), cred);
    expect(r.credential.secret).toEqual({ accessToken: NEW_TOKEN, refreshToken: REFRESH, scope: 'x', tokenType: 'Bearer' });
    expect(r.credential.expiresAt).toEqual(new Date(NOW.getTime() + 3599_000));
    expect(Object.fromEntries(formOf(fp.callsTo('POST', '/token')[0]!))).toEqual({ grant_type: 'refresh_token', refresh_token: REFRESH, client_id: 'client-123.apps.googleusercontent.com', client_secret: SECRET });
    fp.on('POST', '/token', { json: { access_token: NEW_TOKEN, expires_in: 3599, refresh_token: '1//rotated' } });
    expect((await youtubeConnector.refresh(rctx(), cred)).credential.secret.refreshToken).toBe('1//rotated');
  });

  it('refresh failures: invalid_grant revoked, 5xx transient, no refresh token revoked', async () => {
    const fp = new FakePlatform();
    const cred = { kind: 'oauth' as const, secret: { accessToken: TOKEN, refreshToken: REFRESH }, expiresAt: NOW, refreshAfter: NOW };
    const rctx = () => testRefreshCtx({ fp, connectorId: 'youtube', now: () => NOW, app: fakeApp() });
    fp.on('POST', '/token', oauthError(400, 'invalid_grant', 'Token has been expired or revoked.'));
    await expect(youtubeConnector.refresh(rctx(), cred)).rejects.toMatchObject({ kind: 'auth_revoked' });
    fp.on('POST', '/token', { status: 503, text: 'unavailable' });
    await expect(youtubeConnector.refresh(rctx(), cred)).rejects.toMatchObject({ kind: 'transient' });
    await expect(youtubeConnector.refresh(rctx(), { ...cred, secret: { accessToken: TOKEN } })).rejects.toMatchObject({ kind: 'auth_revoked' });
  });
});

describe('youtube resumable upload (commit)', () => {
  it('starts a session, saves it before any byte, uploads 256 KiB-multiple chunks and accepts', async () => {
    const savedRefs: PreparedRef[] = [];
    let putsAtCheckpoint = -1;
    const holder: { fp?: FakePlatform } = {};
    const { fp, uploads, file, ctx } = setup(600 * KIB, {
      checkpoint: async (ref) => {
        putsAtCheckpoint = holder.fp ? holder.fp.callsTo('PUT', UPLOAD_PATH).length : -1;
        savedRefs.push(ref);
      },
    });
    holder.fp = fp;
    const s = settings({ privacy: 'unlisted', description: 'Desc', categoryId: '28' });
    const prep = await yt.prepare(ctx, part(file.length), s, null);
    if (prep.status !== 'prepared') throw new Error('expected prepared');
    expect(prep.preparedRef).not.toHaveProperty('session');
    const out = await yt.commit(ctx, part(file.length), s, prep.preparedRef, 'cc:p');
    expect(out).toEqual({ outcome: 'accepted', platformId: 'vid-1', permalink: 'https://youtu.be/vid-1' });
    // session start
    const start = fp.callsTo('POST', UPLOAD_PATH)[0]!;
    expect(Object.fromEntries(start.url.searchParams)).toEqual({ uploadType: 'resumable', part: 'snippet,status' });
    expect(start.headers).toMatchObject({ authorization: `Bearer ${TOKEN}`, 'x-upload-content-length': String(file.length), 'x-upload-content-type': 'video/mp4', 'content-type': 'application/json; charset=UTF-8' });
    expect(jsonOf(start)).toEqual({
      snippet: { title: 'Studio tour', description: 'Desc', tags: ['studio', 'behind the scenes'], categoryId: '28' },
      status: { privacyStatus: 'unlisted', selfDeclaredMadeForKids: false, embeddable: true, license: 'youtube' },
    });
    // the session URI is saved before the first PUT
    expect(putsAtCheckpoint).toBe(0);
    expect(savedRefs).toHaveLength(1);
    expect(savedRefs[0]).toMatchObject({ session: { uri: expect.stringContaining('upload_id=up-1'), mode: 'direct', total: file.length } });
    // chunks
    const puts = fp.callsTo('PUT', UPLOAD_PATH);
    expect(puts.map((c) => c.headers['content-range'])).toEqual([`bytes 0-262143/${file.length}`, `bytes 262144-524287/${file.length}`, `bytes 524288-614399/${file.length}`]);
    expect(puts.map((c) => c.bodyBytes)).toEqual([CHUNK, CHUNK, file.length - 2 * CHUNK]);
    expect(uploads.data().equals(file)).toBe(true);
    expect(uploads.sessionStarts).toBe(1);
  });

  it('follows a 308 Range that acknowledges fewer bytes than sent', async () => {
    const { uploads, file, ctx } = setup(600 * KIB);
    uploads.faults.push({ onChunk: 1, fault: 'partial' });
    const out = await yt.commit(ctx, part(file.length), settings(), null, 'cc:p');
    expect(out.outcome).toBe('accepted');
    expect(uploads.data().equals(file)).toBe(true);
    expect(uploads.fp.callsTo('PUT', UPLOAD_PATH)[1]?.headers['content-range']).toBe(`bytes 131072-393215/${file.length}`);
  });

  it('resumes after a failed middle chunk with a status probe, in the same session', async () => {
    const { uploads, file, ctx } = setup(600 * KIB);
    uploads.faults.push({ onChunk: 2, fault: 'server_error' });
    uploads.faults.push({ onChunk: 3, fault: 'reset_before_store' });
    const out = await yt.commit(ctx, part(file.length), settings(), null, 'cc:p');
    expect(out).toMatchObject({ outcome: 'accepted', platformId: 'vid-1' });
    expect(uploads.sessionStarts).toBe(1);
    expect(uploads.data().equals(file)).toBe(true);
    const probes = uploads.fp.callsTo('PUT', UPLOAD_PATH).filter((c) => c.headers['content-range']?.startsWith('bytes */'));
    expect(probes).toHaveLength(2);
    expect(probes[0]?.headers['content-length']).toBe('0');
  });

  it('a 5xx or reset on the final chunk is unknown, and the status probe then finds the video', async () => {
    const { uploads, file, ctx, saved } = setup(300 * KIB);
    uploads.faults.push({ onChunk: 2, fault: 'reset_after_store' });
    const out = await yt.commit(ctx, part(file.length), settings(), null, 'cc:p');
    expect(out.outcome).toBe('unknown');
    const ref = saved[0] ?? null;
    expect(await yt.reconcile(ctx, attempt(NOW), part(file.length), ref)).toEqual({ found: { platformId: 'vid-1', permalink: 'https://youtu.be/vid-1' } });

    const second = setup(300 * KIB);
    second.uploads.faults.push({ onChunk: 2, fault: 'server_error' });
    expect((await yt.commit(second.ctx, part(300 * KIB), settings(), null, 'cc:p')).outcome).toBe('unknown');
    // the server never stored the final chunk: the probe says 308 -> absent, the next attempt resumes
    const r = await yt.reconcile(second.ctx, attempt(NOW), part(300 * KIB), second.saved[0] ?? null);
    expect(r).toMatchObject({ absent: true, evidence: { session: 'incomplete', receivedBytes: CHUNK } });
    const again = await yt.commit(second.ctx, part(300 * KIB), settings(), second.saved[0] ?? null, 'cc:p');
    expect(again).toMatchObject({ outcome: 'accepted', platformId: 'vid-1' });
    expect(second.uploads.sessionStarts).toBe(1);
    expect(second.uploads.data().equals(second.file)).toBe(true);
  });

  it('session start failures send nothing: 5xx/reset not_sent, quota and validation rejected', async () => {
    const cases: [FakeReply | (() => never), Record<string, unknown>][] = [
      [{ status: 503, text: 'unavailable' }, { outcome: 'not_sent', kind: 'transient' }],
      [() => { throw transportError('ECONNRESET'); }, { outcome: 'not_sent', kind: 'transient' }],
      [googleError(403, 'quotaExceeded'), { outcome: 'rejected', kind: 'quota_exhausted', retryAt: new Date('2026-11-12T08:00:00.000Z'), platformCode: '403/quotaExceeded' }],
      [googleError(400, 'uploadLimitExceeded'), { outcome: 'rejected', kind: 'quota_exhausted' }],
      [googleError(400, 'invalidTitle', 'The request metadata specifies an invalid or empty video title.'), { outcome: 'rejected', kind: 'validation', field: 'title' }],
      [{ status: 401, json: { error: { code: 401, message: 'Invalid Credentials', errors: [{ reason: 'authError' }] } } }, { outcome: 'rejected', kind: 'auth_expired' }],
    ];
    for (const [reply, want] of cases) {
      const fp = new FakePlatform();
      fp.on('POST', UPLOAD_PATH, reply);
      const ctx = testCtx({ fp, connectorId: 'youtube', externalId: CHANNEL, now: () => NOW, media: new FakeMedia().add(VID_ASSET, fileOf(1000)), extra: { checkpoint: async () => undefined } });
      expect(await yt.commit(ctx, part(1000), settings(), null, 'cc:p')).toMatchObject(want);
      expect(fp.callsTo('PUT', UPLOAD_PATH)).toHaveLength(0);
    }
  });

  it('refuses an upload session address that is not on googleapis.com: no bytes and no token go there', async () => {
    for (const location of ['https://uploads.example.net/x?upload_id=evil', 'http://www.googleapis.com/upload/youtube/v3/videos?upload_id=plain', 'http://169.254.169.254/latest', 'https://googleapis.com.example.net/u']) {
      const fp = new FakePlatform();
      fp.on('POST', UPLOAD_PATH, { status: 200, headers: { location } });
      const saved: PreparedRef[] = [];
      const ctx = testCtx({ fp, connectorId: 'youtube', externalId: CHANNEL, now: () => NOW, media: new FakeMedia().add(VID_ASSET, fileOf(1000)), extra: { checkpoint: async (ref: PreparedRef) => void saved.push(ref) } });
      expect(await yt.commit(ctx, part(1000), settings(), null, 'cc:p'), location).toMatchObject({ outcome: 'not_sent', kind: 'transient' });
      // Only the session start reached the (fake) platform; the address was never saved or called.
      expect(fp.calls.map((c) => c.method), location).toEqual(['POST']);
      expect(fp.unmatched, location).toHaveLength(0);
      expect(saved, location).toHaveLength(0);
    }
    expect(ytApi.isYoutubeUploadUrl(`https://www.googleapis.com${UPLOAD_PATH}?uploadType=resumable&upload_id=a`)).toBe(true);
    expect(ytApi.isYoutubeUploadUrl('https://youtube.googleapis.com/upload/youtube/v3/videos?upload_id=a')).toBe(true);
    // A saved reference pointing elsewhere (a tampered row) is refused before any request leaves.
    const fp = new FakePlatform();
    const ctx = testCtx({ fp, connectorId: 'youtube', externalId: CHANNEL, now: () => NOW, media: new FakeMedia().add(VID_ASSET, fileOf(1000)) });
    await expect(ytApi.statusProbe(ctx.http, { sessionUri: 'https://uploads.example.net/x', token: TOKEN, total: 1000 })).rejects.toMatchObject({ sent: 'no', phase: 'guard' });
    await expect(ytApi.putChunk(ctx.http, { sessionUri: 'https://uploads.example.net/x', token: TOKEN, data: new Uint8Array(4), start: 0, total: 4, mime: 'video/mp4' })).rejects.toMatchObject({ sent: 'no', phase: 'guard' });
    expect(fp.calls).toHaveLength(0);
  });

  it('does not send bytes when the session cannot be saved', async () => {
    const { uploads, file, ctx } = setup(1000, {
      checkpoint: async () => {
        throw new Error('database down');
      },
    });
    expect(await yt.commit(ctx, part(file.length), settings(), null, 'cc:p')).toMatchObject({ outcome: 'not_sent', kind: 'transient' });
    expect(uploads.fp.callsTo('PUT', UPLOAD_PATH)).toHaveLength(0);
  });

  it('resumes a session saved by an earlier attempt instead of starting another', async () => {
    const first = setup(600 * KIB);
    first.uploads.faults.push({ onChunk: 2, fault: 'server_error' }, { onChunk: 3, fault: 'server_error' }, { onChunk: 4, fault: 'server_error' });
    const out = await createYoutubeConnector({ chunkBytes: CHUNK, maxResumes: 2 }).commit(first.ctx, part(600 * KIB), settings(), null, 'cc:p');
    expect(out).toMatchObject({ outcome: 'not_sent' });
    const ref = first.saved[0] ?? null;
    const prep = await yt.prepare(first.ctx, part(600 * KIB), settings(), ref);
    if (prep.status !== 'prepared') throw new Error('expected prepared');
    expect(prep.preparedRef.session).toBeDefined();
    const second = await yt.commit(first.ctx, part(600 * KIB), settings(), prep.preparedRef, 'cc:p');
    expect(second).toMatchObject({ outcome: 'accepted', platformId: 'vid-1' });
    expect(first.uploads.sessionStarts).toBe(1);
    expect(first.uploads.data().equals(first.file)).toBe(true);
  });
});

describe('youtube native scheduling (publishAt)', () => {
  it('uploads as private with publishAt = due_at for public schedules', async () => {
    const { fp, file, ctx } = setup(1000);
    const due = new Date('2026-11-11T15:30:00.000Z');
    const out = await yt.nativeSchedule!(ctx, part(file.length, due), settings({ privacy: 'public' }), null, due, 'cc:p');
    expect(out).toMatchObject({ outcome: 'accepted', platformId: 'vid-1' });
    expect(jsonOf(fp.callsTo('POST', UPLOAD_PATH)[0]!)).toMatchObject({ status: { privacyStatus: 'private', publishAt: '2026-11-11T15:30:00.000Z', selfDeclaredMadeForKids: false } });
  });

  it('applies only to public posts due far enough ahead, and refuses otherwise', async () => {
    const due = new Date(NOW.getTime() + NATIVE_SCHEDULE_MIN_LEAD_MS);
    expect(youtubeConnector.nativeScheduleApplies(part(10), { privacy: 'public' }, { dueAt: due, now: NOW })).toBe(true);
    expect(youtubeConnector.nativeScheduleApplies(part(10), { privacy: 'unlisted' }, { dueAt: due, now: NOW })).toBe(false);
    expect(youtubeConnector.nativeScheduleApplies(part(10), { privacy: 'public' }, { dueAt: new Date(NOW.getTime() + 60_000), now: NOW })).toBe(false);
    const { fp, ctx } = setup(1000);
    expect(await yt.nativeSchedule!(ctx, part(1000), settings({ privacy: 'unlisted' }), null, due, 'cc:p')).toMatchObject({ outcome: 'not_sent', kind: 'validation' });
    expect(await yt.nativeSchedule!(ctx, part(1000), settings({ privacy: 'public' }), null, new Date(NOW.getTime() + 30_000), 'cc:p')).toMatchObject({ outcome: 'not_sent', kind: 'validation' });
    expect(fp.calls).toHaveLength(0);
  });
});

describe('youtube reconcile', () => {
  const dispatched = new Date(NOW.getTime() - 90_000);
  const baseRef = (session?: Record<string, unknown>): PreparedRef =>
    ({ v: 1, kind: 'youtube_upload', assetId: VID_ASSET, renditionId: null, total: 1000, mime: 'video/mp4', title: 'Studio tour', fingerprint: 'f', ...(session ? { session } : {}) }) as PreparedRef;
  const session = { uri: `https://www.googleapis.com${UPLOAD_PATH}?uploadType=resumable&upload_id=gone`, startedAt: NOW.toISOString(), mode: 'direct', metaHash: 'h', total: 1000 };

  it('expired session -> uploads playlist lookup by title and publishedAt', async () => {
    const { fp, ctx } = setup(1000);
    fp.on('GET', '/youtube/v3/playlistItems', {
      json: {
        items: [
          { snippet: { title: 'Studio tour', publishedAt: '2026-11-01T10:00:00Z', resourceId: { videoId: 'old' } }, contentDetails: { videoId: 'old' } },
          { snippet: { title: 'Studio  tour', publishedAt: '2026-11-11T11:58:50Z', resourceId: { videoId: 'vNew' } }, contentDetails: { videoId: 'vNew' } },
        ],
      },
    });
    expect(await yt.reconcile(ctx, attempt(dispatched), part(1000), baseRef(session))).toEqual({ found: { platformId: 'vNew', permalink: 'https://youtu.be/vNew' } });
    const call = fp.callsTo('GET', '/youtube/v3/playlistItems')[0]!;
    expect(Object.fromEntries(call.url.searchParams)).toEqual({ part: 'snippet,contentDetails', playlistId: UPLOADS, maxResults: '10' });
  });

  it('two absent reads (+60 s, +5 min) before absent; unreadable playlist -> unknowable', async () => {
    const t = (sec: number) => new Date(dispatched.getTime() + sec * 1000);
    const run = async (now: Date, playlist: FakeReply) => {
      const { fp, ctx } = setup(1000, { now });
      fp.on('GET', '/youtube/v3/playlistItems', playlist);
      return yt.reconcile(ctx, attempt(dispatched), part(1000), baseRef(session));
    };
    await expect(run(t(30), { json: { items: [] } })).rejects.toMatchObject({ kind: 'transient', retryAt: t(60) });
    await expect(run(t(90), { json: { items: [] } })).rejects.toMatchObject({ kind: 'transient', retryAt: t(300) });
    expect(await run(t(300), { json: { items: [] } })).toMatchObject({ absent: true });
    expect(await run(t(300), googleError(404, 'playlistNotFound', 'The playlist identified with the request playlistId parameter cannot be found.'))).toMatchObject({ unknowable: true });
  });

  it('looks up the uploads playlist id when the channel has none saved; no ref -> unknowable', async () => {
    const { fp, ctx } = setup(1000, { settingsChannel: {}, now: new Date(dispatched.getTime() + 400_000) });
    fp.on('GET', '/youtube/v3/channels', { json: { items: [{ id: CHANNEL, contentDetails: { relatedPlaylists: { uploads: UPLOADS } } }] } });
    fp.on('GET', '/youtube/v3/playlistItems', { json: { items: [] } });
    expect(await yt.reconcile(ctx, attempt(dispatched), part(1000), baseRef(session))).toMatchObject({ absent: true });
    expect(fp.callsTo('GET', '/youtube/v3/playlistItems')[0]?.url.searchParams.get('playlistId')).toBe(UPLOADS);
    expect(await yt.reconcile(ctx, attempt(dispatched), part(1000), null)).toMatchObject({ unknowable: true });
  });
});

describe('youtube take back (platforms/youtube.md §3.1, engine.md §13.3)', () => {
  const VIDEOS = '/youtube/v3/videos';
  const status = (privacyStatus: string, extra: Record<string, string> = {}): FakeReply => ({ json: { items: [{ id: 'vid-1', status: { uploadStatus: 'uploaded', privacyStatus, ...extra } }] } });
  const scheduled = status('private', { publishAt: '2026-11-11T15:30:00Z' });
  const none: FakeReply = { json: { items: [] } };
  const deleted: FakeReply = { status: 204 };

  it('reads first, then deletes a video that is still private: taken back', async () => {
    const { fp, ctx } = setup(10);
    fp.on('GET', VIDEOS, scheduled);
    fp.on('DELETE', VIDEOS, deleted);
    expect(await yt.takeBack!(ctx, 'vid-1')).toEqual({ status: 'taken_back', how: 'deleted' });
    const del = fp.callsTo('DELETE', VIDEOS);
    expect(del).toHaveLength(1);
    expect(del[0]?.url.searchParams.get('id')).toBe('vid-1');
    expect(del[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(del[0]?.bodyBytes).toBe(0);
    expect(fp.callsTo('GET', VIDEOS)).toHaveLength(1);
  });

  it('never deletes a video that is already public or unlisted', async () => {
    for (const privacy of ['public', 'unlisted']) {
      const { fp, ctx } = setup(10);
      fp.on('GET', VIDEOS, status(privacy));
      fp.on('DELETE', VIDEOS, deleted);
      expect(await yt.takeBack!(ctx, 'vid-1')).toMatchObject({ status: 'already_public' });
      expect(fp.callsTo('DELETE', VIDEOS)).toHaveLength(0);
    }
  });

  it('a video YouTube no longer has counts as taken back (gone before, or 404 on the delete)', async () => {
    const a = setup(10);
    a.fp.on('GET', VIDEOS, none);
    expect(await yt.takeBack!(a.ctx, 'vid-1')).toEqual({ status: 'taken_back', how: 'not_found' });
    expect(a.fp.callsTo('DELETE', VIDEOS)).toHaveLength(0);
    const b = setup(10);
    b.fp.on('GET', VIDEOS, scheduled);
    b.fp.on('DELETE', VIDEOS, googleError(404, 'videoNotFound'));
    expect(await yt.takeBack!(b.ctx, 'vid-1')).toEqual({ status: 'taken_back', how: 'not_found' });
  });

  it('a refused delete is not taken back: missing scope asks to reconnect; quota and auth keep their kinds', async () => {
    const cases: [FakeReply, Record<string, unknown>][] = [
      [googleError(403, 'insufficientPermissions'), { status: 'not_taken_back', kind: 'permission_missing', platformCode: '403/insufficientPermissions' }],
      [googleError(403, 'forbidden'), { status: 'not_taken_back', kind: 'permission_missing' }],
      [googleError(403, 'quotaExceeded'), { status: 'not_taken_back', kind: 'quota_exhausted' }],
      [{ status: 401, json: { error: { code: 401, message: 'Invalid Credentials', errors: [{ reason: 'authError' }] } } }, { status: 'not_taken_back', kind: 'auth_expired' }],
    ];
    for (const [reply, want] of cases) {
      const { fp, ctx } = setup(10);
      fp.on('GET', VIDEOS, scheduled);
      fp.on('DELETE', VIDEOS, reply);
      const r = await yt.takeBack!(ctx, 'vid-1');
      expect(r).toMatchObject(want);
      if (r.status === 'not_taken_back' && r.kind === 'permission_missing') expect(r.reason).toMatch(/Reconnect this YouTube channel/);
      expect(fp.callsTo('DELETE', VIDEOS)).toHaveLength(1);
    }
  });

  it('an unclear delete (5xx or reset) is settled by a second read: gone, still there, or unknown', async () => {
    const gone = setup(10);
    gone.fp.on('GET', VIDEOS, [scheduled, none]);
    gone.fp.on('DELETE', VIDEOS, { status: 503, text: 'unavailable' });
    expect(await yt.takeBack!(gone.ctx, 'vid-1')).toEqual({ status: 'taken_back', how: 'deleted' });

    const still = setup(10);
    still.fp.on('GET', VIDEOS, [scheduled, scheduled]);
    still.fp.on('DELETE', VIDEOS, () => {
      throw transportError('ECONNRESET');
    });
    expect(await yt.takeBack!(still.ctx, 'vid-1')).toMatchObject({ status: 'not_taken_back', kind: 'transient' });
    expect(still.fp.callsTo('DELETE', VIDEOS)).toHaveLength(1);

    const unknown = setup(10);
    unknown.fp.on('GET', VIDEOS, [scheduled, { status: 401, json: { error: { code: 401, message: 'Invalid Credentials', errors: [{ reason: 'authError' }] } } }]);
    unknown.fp.on('DELETE', VIDEOS, { status: 500, text: 'boom' });
    expect(await yt.takeBack!(unknown.ctx, 'vid-1')).toMatchObject({ status: 'unknown' });
  });

  it('nothing is deleted when the first read fails or the delete never left', async () => {
    const read = setup(10);
    read.fp.on('GET', VIDEOS, googleError(403, 'quotaExceeded'));
    expect(await yt.takeBack!(read.ctx, 'vid-1')).toMatchObject({ status: 'not_taken_back', kind: 'quota_exhausted' });
    expect(read.fp.callsTo('DELETE', VIDEOS)).toHaveLength(0);

    const refused = setup(10);
    refused.fp.on('GET', VIDEOS, scheduled);
    refused.fp.on('DELETE', VIDEOS, () => {
      throw transportError('ECONNREFUSED');
    });
    expect(await yt.takeBack!(refused.ctx, 'vid-1')).toMatchObject({ status: 'not_taken_back', kind: 'transient' });
    expect(refused.fp.callsTo('GET', VIDEOS)).toHaveLength(1);
  });
});

describe('youtube verify, probe, prepare and validate', () => {
  it('verify reads status: live (public or not), processing (still scheduled), missing with the reason', async () => {
    const { fp, ctx } = setup(10);
    const reply = (status: Record<string, string>): FakeReply => ({ json: { items: [{ id: 'vid-1', status, processingDetails: { processingStatus: 'succeeded' } }] } });
    fp.on('GET', '/youtube/v3/videos', reply({ uploadStatus: 'processed', privacyStatus: 'public' }));
    expect(await yt.verify!(ctx, 'vid-1')).toEqual({ status: 'live', permalink: 'https://youtu.be/vid-1', public: true });
    fp.on('GET', '/youtube/v3/videos', reply({ uploadStatus: 'uploaded', privacyStatus: 'private', publishAt: '2026-11-11T15:30:00Z' }));
    expect(await yt.verify!(ctx, 'vid-1')).toMatchObject({ status: 'processing', public: false });
    // spec §3 step 4: a natively scheduled public upload must be public at due + 120 s. A video that is
    // still private (no publishAt any more) or unlisted exists, but is reported as not public.
    fp.on('GET', '/youtube/v3/videos', reply({ uploadStatus: 'processed', privacyStatus: 'private' }));
    expect(await yt.verify!(ctx, 'vid-1')).toMatchObject({ status: 'live', public: false });
    fp.on('GET', '/youtube/v3/videos', reply({ uploadStatus: 'processed', privacyStatus: 'unlisted' }));
    expect(await yt.verify!(ctx, 'vid-1')).toMatchObject({ status: 'live', public: false });
    fp.on('GET', '/youtube/v3/videos', reply({ uploadStatus: 'rejected', rejectionReason: 'duplicate' }));
    expect(await yt.verify!(ctx, 'vid-1')).toEqual({ status: 'missing', reason: 'YouTube rejected the video (duplicate).' });
    fp.on('GET', '/youtube/v3/videos', { json: { items: [] } });
    expect(await yt.verify!(ctx, 'vid-1')).toMatchObject({ status: 'missing' });
    expect(fp.callsTo('GET', '/youtube/v3/videos')[0]?.url.searchParams.get('part')).toBe('status,processingDetails');
  });

  it('probe: healthy, wrong channel degraded, revoked needs_reconnect', async () => {
    const { fp, ctx } = setup(10);
    fp.on('GET', '/youtube/v3/channels', { json: { items: [{ id: CHANNEL }] } });
    expect(await yt.probe(ctx)).toEqual({ health: 'healthy' });
    fp.on('GET', '/youtube/v3/channels', { json: { items: [{ id: 'UCother' }] } });
    expect(await yt.probe(ctx)).toMatchObject({ health: 'degraded' });
    fp.on('GET', '/youtube/v3/channels', { status: 401, json: { error: { code: 401, message: 'Invalid Credentials', errors: [{ reason: 'authError' }] } } });
    expect(await yt.probe(ctx)).toMatchObject({ health: 'needs_reconnect' });
  });

  it('prepare only validates and refreshes the token; keeps a saved session for the same content', async () => {
    let asked = 0;
    const fp = new FakePlatform();
    const ctx = Object.assign(testCtx({ fp, connectorId: 'youtube', now: () => NOW }), {
      getAccessToken: async () => {
        asked++;
        return TOKEN;
      },
    });
    const prep = await yt.prepare(ctx, part(1000), settings(), null);
    expect(prep).toMatchObject({ status: 'prepared', preparedRef: { kind: 'youtube_upload', total: 1000, title: 'Studio tour' } });
    expect(asked).toBe(1);
    expect(fp.calls).toHaveLength(0);
    const failing = Object.assign(testCtx({ fp, connectorId: 'youtube' }), {
      getAccessToken: async (): Promise<string> => {
        throw new ConnectorError('auth_revoked', 'Google revoked access');
      },
    });
    expect(await yt.prepare(failing, part(1000), settings(), null)).toMatchObject({ status: 'failed', kind: 'auth_revoked' });
  });

  it('validate: Shorts info and the 2:55 warning, 15-minute warning, text limits', () => {
    const asset = (p: Partial<Extract<MediaProbe, { kind: 'video' }>>) => ({ assetId: VID_ASSET, kind: 'video' as const, mime: 'video/mp4', bytes: 1, probe: videoProbe(p) });
    const short = youtubeConnector.validate(part(1), settings(), [asset({ durationSec: 178, width: 1080, height: 1920 })]);
    expect(short.map((r) => [r.rule, r.status, r.severity])).toEqual([
      ['video.shorts', 'pass', 'info'],
      ['video.shorts.length', 'pass', 'warning'],
    ]);
    const long = youtubeConnector.validate(part(1), settings(), [asset({ durationSec: 20 * 60 })]);
    expect(long.map((r) => r.rule)).toEqual(['video.duration.unverified']);
    const manyTags: YoutubeSettings = { ...settings(), tags: Array.from({ length: 60 }, (_, i) => `tag number ${i}`) };
    const bad = youtubeConnector.validate(part(1, NOW, 'Use <b>bold</b>' + 'é'.repeat(2500)), manyTags, []);
    expect(bad.map((r) => r.rule)).toEqual(['media.count', 'text.description.max', 'text.description.angle_brackets', 'text.tags.max']);
  });
});

describe('youtube logs', () => {
  it('never write tokens, the client secret, the code, the verifier or the upload session id', async () => {
    const cap = captureLogger();
    const fp = new FakePlatform();
    fp.on('POST', '/token', { json: { access_token: TOKEN, expires_in: 3599, refresh_token: REFRESH, scope: 'https://www.googleapis.com/auth/youtube.upload' } });
    fp.on('GET', '/youtube/v3/channels', { json: { items: [{ id: CHANNEL, snippet: { title: 'Acme' } }] } });
    const verifier = 'w'.repeat(43);
    await youtubeConnector.connect(testConnectCtx({ fp, app: fakeApp(), log: cap.log }), { kind: 'oauth_code', code: CODE, codeVerifier: verifier, redirectUri: 'http://x/cb' });
    await youtubeConnector.refresh(testRefreshCtx({ fp, connectorId: 'youtube', app: fakeApp(), log: cap.log }), { kind: 'oauth', secret: { accessToken: TOKEN, refreshToken: REFRESH }, expiresAt: null, refreshAfter: null });
    const { uploads, ctx, file } = setup(300 * KIB, { log: cap.log });
    uploads.faults.push({ onChunk: 1, fault: 'server_error' });
    expect((await yt.commit(ctx, part(file.length), settings(), null, 'cc:p')).outcome).toBe('accepted');
    const text = cap.text();
    expect(cap.lines.length).toBeGreaterThan(5);
    for (const secret of [TOKEN, REFRESH, SECRET, CODE, verifier, 'upload_id=up-1']) expect(text).not.toContain(secret);
  });
});
