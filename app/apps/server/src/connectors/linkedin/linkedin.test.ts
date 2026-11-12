/**
 * LinkedIn connector contract tests (connectors.md §6): sign-in helpers, the code exchange, media
 * uploads in prepare (and their reuse on a repeat), the single post call, every row of the error
 * table, and "no secret in the logs", against a fake LinkedIn behind the shared HTTP client's
 * injectable fetch. Request and answer shapes follow docs/spec/platforms/linkedin.md.
 */
import { describe, expect, it } from 'vitest';
import { LINKEDIN_LIMITS, linkedinCommentary, linkedinEscape, linkedinPermalink, linkedinSettingsSchema, type LinkedinSettings, type MediaProbe } from '@cloudclipp/shared';
import { nextMidnightInZone } from '@cloudclipp/shared/connectors-extra/index';
import { captureLogger, fakeApp, FakeMedia, FakePlatform, formOf, jsonOf, testConnectCtx, testCtx, testRefreshCtx, transportError, type FakeReply } from '../../../test/connectors/fake-platform';
import { matchErrorTable } from '../error-table';
import { ConnectorError, validateManifest, type AttemptInput, type CredentialData, type PartInput, type PartMedia, type PreparedRef } from '../sdk';
import { isLinkedinUploadUrl } from './api';
import { classifyLinkedinError, errorTable } from './errors';
import { linkedinConnector as li, linkedinPreparedRefSchema } from './index';
import { buildLinkedinAuthorizeUrl, linkedinOAuthFlow } from './oauth';

const NOW = new Date('2026-11-12T12:00:00.000Z');
const TOKEN = 'AQX-test-linkedin-access-token-abcdefghijklmnopqrstuvwxyz';
const SECRET = 'WPL_AP1.test-client-secret';
const CODE = 'AQT-test-authorization-code-0123456789';
const SUB = '782bbtaQ';
const OWNER = `urn:li:person:${SUB}`;
const IMG_A = '11111111-1111-4111-8111-111111111111';
const IMG_B = '22222222-2222-4222-8222-222222222222';
const VID = '33333333-3333-4333-8333-333333333333';
const POST_URN = 'urn:li:share:7000000000000000001';
const PART_BYTES = 4 * 1024 * 1024;

const imageProbe = (o: Partial<Extract<MediaProbe, { kind: 'image' }>> = {}): MediaProbe => ({ kind: 'image', format: 'jpeg', width: 1200, height: 800, orientation: 1, bytes: 0, ...o });
const videoProbe = (o: Partial<Extract<MediaProbe, { kind: 'video' }>> = {}): MediaProbe => ({
  kind: 'video', container: 'mp4', formatName: 'mov,mp4', durationSec: 60, bytes: 0, bitrate: null, width: 1080, height: 1920, rotation: 0, fps: 30,
  videoCodec: 'h264', videoCodecName: 'h264', videoProfile: 'High', pixFmt: 'yuv420p', colorTransfer: null, colorPrimaries: null, hdr: false, videoBitrate: null, audio: null, ...o,
});

function fileOf(bytes: number, seed = 0): Buffer {
  const b = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i++) b[i] = (i + seed) % 251;
  return b;
}

function image(assetId: string, bytes = 5000, altText: string | null = null): PartMedia {
  return { assetId, renditionId: null, kind: 'image', mime: 'image/jpeg', bytes, probe: imageProbe({ bytes }), altText, coverMs: null };
}

function video(bytes: number): PartMedia {
  return { assetId: VID, renditionId: null, kind: 'video', mime: 'video/mp4', bytes, probe: videoProbe({ bytes }), altText: null, coverMs: null };
}

function part(postTypeId: string, media: PartMedia[], text = 'Hello LinkedIn'): PartInput {
  return { id: '44444444-4444-4444-8444-444444444444', deliveryId: '55555555-5555-4555-8555-555555555555', seq: 1, kind: 'root', text, postTypeId, media, parentPlatformId: null, dueAt: new Date(NOW.getTime() + 3600_000) };
}

function settings(s: Partial<LinkedinSettings> & Pick<LinkedinSettings, 'postType'>): LinkedinSettings {
  return linkedinSettingsSchema.parse(s);
}

function attempt(): AttemptInput {
  return { id: '66666666-6666-4666-8666-666666666666', attemptNo: 1, idemKey: 'cc:p', outcome: 'unknown', dispatchedAt: NOW, deadlineAt: new Date(NOW.getTime() + 30_000), platformId: null };
}

function restError(status: number, message: string, code?: string): FakeReply {
  return { status, json: { status, message, ...(code ? { code } : {}) } };
}

/** A fake LinkedIn: token, userinfo, image and video uploads, and the post call. */
function fakeLinkedin(o: { videoStatus?: FakeReply; postReply?: FakeReply | (() => FakeReply) } = {}) {
  const fp = new FakePlatform();
  let images = 0;
  const stored = new Map<string, Buffer[]>();
  fp.on('POST', '/oauth/v2/accessToken', { json: { access_token: TOKEN, expires_in: 5_184_000, scope: 'openid profile w_member_social' } });
  fp.on('GET', '/v2/userinfo', { json: { sub: SUB, name: 'Ada Example', given_name: 'Ada', family_name: 'Example', picture: 'https://media.licdn.com/pic.jpg', locale: 'en-US' } });
  fp.on('POST', '/rest/images', () => {
    const id = `IMG${++images}`;
    return { json: { value: { uploadUrlExpiresAt: NOW.getTime() + 3600_000, uploadUrl: `https://www.linkedin.com/dms-uploads/${id}/uploaded-image/0`, image: `urn:li:image:${id}` } } };
  });
  fp.on('PUT', /^\/dms-uploads\/IMG\d+\/uploaded-image\/0$/, (call) => {
    stored.set(call.path, [Buffer.from(call.bodyRaw ?? new Uint8Array())]);
    return { status: 201 };
  });
  fp.on('POST', '/rest/videos', (call) => {
    const body = jsonOf(call) as { initializeUploadRequest?: { fileSizeBytes: number }; finalizeUploadRequest?: unknown };
    if (call.url.searchParams.get('action') === 'finalizeUpload') return { status: 200, json: {} };
    const total = body.initializeUploadRequest?.fileSizeBytes ?? 0;
    const uploadInstructions = [];
    for (let first = 0, n = 0; first < total; first += PART_BYTES, n++) {
      uploadInstructions.push({ uploadUrl: `https://www.linkedin.com/dms-uploads/VID1/uploadedVideo/${n}`, firstByte: first, lastByte: Math.min(first + PART_BYTES, total) - 1 });
    }
    return { json: { value: { uploadUrlsExpireAt: NOW.getTime() + 3600_000, video: 'urn:li:video:VID1', uploadInstructions, uploadToken: 'upload-token-1' } } };
  });
  fp.on('PUT', /^\/dms-uploads\/VID1\/uploadedVideo\/\d+$/, (call) => {
    const n = call.path.split('/').pop() ?? '0';
    stored.set(call.path, [Buffer.from(call.bodyRaw ?? new Uint8Array())]);
    return { status: 200, headers: { etag: `/ambry-video/part-${n}.bin` } };
  });
  fp.on('GET', /^\/rest\/videos\//, o.videoStatus ?? restError(403, 'Not enough permissions to access: GET /videos'));
  fp.on('POST', '/rest/posts', o.postReply ?? { status: 201, headers: { 'x-restli-id': POST_URN } });
  return { fp, stored };
}

function ctxFor(fp: FakePlatform, media: FakeMedia, log?: ReturnType<typeof captureLogger>['log']) {
  return testCtx({ fp, connectorId: 'linkedin', externalId: SUB, settings: { authorUrn: OWNER }, token: TOKEN, now: () => NOW, media, app: fakeApp('86abcd1efgh2ij', SECRET), ...(log ? { log } : {}) });
}

async function prepared(ctx: ReturnType<typeof ctxFor>, p: PartInput, s: LinkedinSettings, prev: PreparedRef | null = null): Promise<PreparedRef> {
  const r = await li.prepare(ctx, p, s, prev);
  if (r.status !== 'prepared') throw new Error(`prepare failed: ${JSON.stringify(r)}`);
  return r.preparedRef;
}

// ================================================================================================

describe('manifest', () => {
  it('validates and matches docs/spec/platforms/linkedin.md', () => {
    expect(validateManifest(li.manifest)).toEqual({ ok: true });
    const m = li.manifest;
    expect(m.connect).toBe('oauth2');
    expect(m.appCredential).toBe('required');
    expect(m.scopes).toEqual(['openid', 'profile', 'w_member_social']);
    expect(m.postTypes.map((t) => [t.id, t.media.min, t.media.max])).toEqual([['text', 0, 0], ['image', 1, 1], ['images', 2, 20], ['video', 1, 1]]);
    expect(m.text.maxChars).toBe(3000);
    expect(m.idempotency).toBe('none');
    expect(m.capabilities.readBack).toBe(false);
    expect(m.verifyDelays).toEqual([]);
    expect(m.token).toMatchObject({ refresh: 'none', lifetimeSeconds: 60 * 24 * 3600 });
    expect(m.rate).toEqual([{ scope: 'channel', op: 'publish', kind: 'calendar', capacity: 30, windowSeconds: 86_400, resetTz: 'UTC' }]);
    expect(m.prepareLeadSeconds({ postTypeId: 'text', media: [], nativeSchedule: false })).toBe(0);
    expect(m.prepareLeadSeconds({ postTypeId: 'images', media: [], nativeSchedule: false })).toBe(120);
    expect(m.prepareLeadSeconds({ postTypeId: 'video', media: [], nativeSchedule: false })).toBe(900);
    expect(li.verify).toBeUndefined();
    expect(li.needsPublicMediaUrl).toBe(false);
  });
});

describe('sign-in helpers', () => {
  it('builds the authorize URL with %20-separated scopes and no PKCE', () => {
    const url = buildLinkedinAuthorizeUrl({ clientId: '86abcd1efgh2ij', redirectUri: 'https://cloudy.example/api/connect/linkedin/callback', state: 'abcdefghijklmnopqrstuv' });
    expect(url.startsWith('https://www.linkedin.com/oauth/v2/authorization?')).toBe(true);
    expect(url).toContain('response_type=code');
    expect(url).toContain('scope=openid%20profile%20w_member_social');
    expect(url).not.toContain('+');
    expect(url).not.toContain('code_challenge');
    const parsed = new URL(url);
    expect(parsed.searchParams.get('redirect_uri')).toBe('https://cloudy.example/api/connect/linkedin/callback');
    expect(parsed.searchParams.get('state')).toBe('abcdefghijklmnopqrstuv');
    expect(linkedinOAuthFlow).toMatchObject({ connectorId: 'linkedin', provider: 'LinkedIn', pkce: false });
    expect(linkedinOAuthFlow.cancelledErrors).toEqual(['user_cancelled_login', 'user_cancelled_authorize']);
    expect(linkedinOAuthFlow.redirectUri('https://cloudy.example')).toBe('https://cloudy.example/api/connect/linkedin/callback');
  });

  it('only accepts https upload addresses on linkedin.com', () => {
    expect(isLinkedinUploadUrl('https://www.linkedin.com/dms-uploads/x/0')).toBe(true);
    expect(isLinkedinUploadUrl('https://linkedin.com/dms-uploads/x')).toBe(true);
    expect(isLinkedinUploadUrl('http://www.linkedin.com/dms-uploads/x')).toBe(false);
    expect(isLinkedinUploadUrl('https://www.linkedin.com.evil.test/x')).toBe(false);
    expect(isLinkedinUploadUrl('https://evil.test/www.linkedin.com')).toBe(false);
    expect(isLinkedinUploadUrl('not a url')).toBe(false);
  });
});

describe('text', () => {
  it('escapes the reserved characters of the little text format', () => {
    expect(linkedinEscape('a|b{c}d@e[f]g(h)i<j>k\\l*m_n~o')).toBe('a\\|b\\{c\\}d\\@e\\[f\\]g\\(h\\)i\\<j\\>k\\\\l\\*m\\_n\\~o');
    expect(linkedinCommentary('Plain text, nothing special.')).toBe('Plain text, nothing special.');
    expect(linkedinCommentary('50% off (today) *only*')).toBe('50% off \\(today\\) \\*only\\*');
  });

  it('writes hashtags as the documented template and leaves other # signs as text', () => {
    expect(linkedinCommentary('New video #launch')).toBe('New video {hashtag|\\#|launch}');
    expect(linkedinCommentary('#first and #my_tag!')).toBe('{hashtag|\\#|first} and {hashtag|\\#|my\\_tag}!');
    expect(linkedinCommentary('We are #1 in C# and issue#42')).toBe('We are \\#1 in C\\# and issue\\#42');
    expect(linkedinCommentary('ask @ada')).toBe('ask \\@ada');
    expect(linkedinPermalink(POST_URN)).toBe(`https://www.linkedin.com/feed/update/${POST_URN}/`);
  });
});

describe('connect', () => {
  it('exchanges the code without PKCE, reads who signed in, and keeps no refresh token', async () => {
    const { fp } = fakeLinkedin();
    const res = await li.connect(testConnectCtx({ fp, now: () => NOW, app: fakeApp('86abcd1efgh2ij', SECRET) }), { kind: 'oauth_code', code: CODE, redirectUri: 'https://cloudy.example/api/connect/linkedin/callback' });
    const form = formOf(fp.callsTo('POST', '/oauth/v2/accessToken')[0]!);
    expect(Object.fromEntries(form)).toEqual({ grant_type: 'authorization_code', code: CODE, client_id: '86abcd1efgh2ij', client_secret: SECRET, redirect_uri: 'https://cloudy.example/api/connect/linkedin/callback' });
    expect(fp.callsTo('GET', '/v2/userinfo')[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(res.externalId).toBe(SUB);
    expect(res.displayName).toBe('Ada Example');
    expect(res.avatarUrl).toBe('https://media.licdn.com/pic.jpg');
    expect(res.settings).toEqual({ authorUrn: OWNER });
    expect(res.credential?.secret.accessToken).toBe(TOKEN);
    expect(res.credential?.secret.refreshToken).toBeUndefined();
    expect(res.credential?.expiresAt?.toISOString()).toBe(new Date(NOW.getTime() + 5_184_000_000).toISOString());
    expect(res.credential?.refreshAfter).toBeNull();
    expect(fp.unmatched).toEqual([]);
  });

  it('refuses a sign-in that may not post, and one that does not say who signed in', async () => {
    const noPost = fakeLinkedin();
    noPost.fp.on('POST', '/oauth/v2/accessToken', { json: { access_token: TOKEN, expires_in: 5_184_000, scope: 'openid profile' } });
    await expect(li.connect(testConnectCtx({ fp: noPost.fp, now: () => NOW, app: fakeApp() }), { kind: 'oauth_code', code: CODE, redirectUri: 'https://x.example/cb' })).rejects.toMatchObject({ kind: 'permission_missing' });

    const noName = fakeLinkedin();
    noName.fp.on('GET', '/v2/userinfo', { json: { name: 'No Id' } });
    await expect(li.connect(testConnectCtx({ fp: noName.fp, now: () => NOW, app: fakeApp() }), { kind: 'oauth_code', code: CODE, redirectUri: 'https://x.example/cb' })).rejects.toMatchObject({ kind: 'permission_missing' });
  });

  it('needs the app, an OAuth code, and maps token-endpoint errors', async () => {
    const { fp } = fakeLinkedin();
    await expect(li.connect(testConnectCtx({ fp, now: () => NOW }), { kind: 'oauth_code', code: CODE, redirectUri: 'https://x.example/cb' })).rejects.toMatchObject({ kind: 'permission_missing' });
    await expect(li.connect(testConnectCtx({ fp, now: () => NOW, app: fakeApp() }), { kind: 'token', accessToken: TOKEN })).rejects.toMatchObject({ kind: 'validation' });
    fp.on('POST', '/oauth/v2/accessToken', { status: 400, json: { error: 'invalid_redirect_uri', error_description: 'Unable to retrieve access token: appid/redirect uri/code verifier does not match authorization code.' } });
    await expect(li.connect(testConnectCtx({ fp, now: () => NOW, app: fakeApp() }), { kind: 'oauth_code', code: CODE, redirectUri: 'https://x.example/cb' })).rejects.toMatchObject({ kind: 'validation', field: 'redirectUri' });
  });
});

describe('refresh and probe', () => {
  const cred = (expiresAt: Date): CredentialData => ({ kind: 'oauth', secret: { accessToken: TOKEN }, expiresAt, refreshAfter: null });

  it('has nothing to renew: a valid sign-in is unchanged, an expired one needs the owner', async () => {
    const { fp } = fakeLinkedin();
    const ctx = testRefreshCtx({ fp, connectorId: 'linkedin', externalId: SUB, now: () => NOW, app: fakeApp() });
    const valid = cred(new Date(NOW.getTime() + 86_400_000));
    await expect(li.refresh(ctx, valid)).resolves.toEqual({ credential: valid });
    await expect(li.refresh(ctx, cred(new Date(NOW.getTime() - 1)))).rejects.toMatchObject({ kind: 'auth_revoked' });
    expect(fp.calls).toEqual([]);
  });

  it('reports healthy, needs_reconnect on 401, and degraded for another account', async () => {
    const ok = fakeLinkedin();
    await expect(li.probe(ctxFor(ok.fp, new FakeMedia()))).resolves.toEqual({ health: 'healthy' });
    const gone = fakeLinkedin();
    gone.fp.on('GET', '/v2/userinfo', restError(401, 'The token used in the request has been revoked by the user'));
    await expect(li.probe(ctxFor(gone.fp, new FakeMedia()))).resolves.toMatchObject({ health: 'needs_reconnect' });
    const other = fakeLinkedin();
    other.fp.on('GET', '/v2/userinfo', { json: { sub: 'someone-else' } });
    await expect(li.probe(ctxFor(other.fp, new FakeMedia()))).resolves.toMatchObject({ health: 'degraded' });
  });
});

describe('validate (pure)', () => {
  const asset = (m: PartMedia) => ({ assetId: m.assetId, kind: m.kind, mime: m.mime, bytes: m.bytes, probe: m.probe });
  const rules = (p: PartInput, s: LinkedinSettings) => li.validate(p, s, p.media.map(asset)).filter((r) => r.status === 'blocking').map((r) => r.rule);

  it('needs 1 to 3,000 characters of text on every post', () => {
    expect(rules(part('text', [], 'Fine'), settings({ postType: 'text' }))).toEqual([]);
    expect(rules(part('text', [], '   '), settings({ postType: 'text' }))).toEqual(['text.root.min']);
    expect(rules(part('image', [image(IMG_A)], ''), settings({ postType: 'image' }))).toEqual(['text.root.min']);
    expect(rules(part('text', [], 'x'.repeat(3000)), settings({ postType: 'text' }))).toEqual([]);
    expect(rules(part('text', [], 'x'.repeat(3001)), settings({ postType: 'text' }))).toEqual(['text.root.max']);
  });

  it('checks the media count and kind of each post type', () => {
    expect(rules(part('text', [image(IMG_A)]), settings({ postType: 'text' }))).toContain('media.count');
    expect(rules(part('image', []), settings({ postType: 'image' }))).toEqual(['media.count']);
    expect(rules(part('images', [image(IMG_A)]), settings({ postType: 'images' }))).toEqual(['media.count']);
    expect(rules(part('images', [image(IMG_A), image(IMG_B)]), settings({ postType: 'images' }))).toEqual([]);
    expect(rules(part('video', [image(IMG_A)]), settings({ postType: 'video' }))).toEqual(['media.kind']);
    expect(rules(part('video', [video(5_000_000)]), settings({ postType: 'video' }))).toEqual([]);
    expect(rules(part('nope', []), settings({ postType: 'text' }))).toEqual(['post_type']);
  });

  it('blocks an image at or over the pixel limit and a video under 75 KB', () => {
    const huge: PartMedia = { ...image(IMG_A), probe: imageProbe({ width: 6013, height: 6013 }) };
    expect(6013 * 6013).toBeGreaterThanOrEqual(LINKEDIN_LIMITS.imageMaxPixels);
    expect(rules(part('image', [huge]), settings({ postType: 'image' }))).toEqual(['image.pixels.max']);
    expect(rules(part('video', [video(50_000)]), settings({ postType: 'video' }))).toEqual(['video.bytes.min']);
  });
});

describe('prepare', () => {
  it('uploads nothing for a text post', async () => {
    const { fp } = fakeLinkedin();
    const ref = linkedinPreparedRefSchema.parse(await prepared(ctxFor(fp, new FakeMedia()), part('text', []), settings({ postType: 'text' })));
    expect(ref).toMatchObject({ owner: OWNER, postType: 'text', images: [], video: null });
    expect(fp.calls).toEqual([]);
  });

  it('uploads an image with the bearer token, and reuses it on a repeat', async () => {
    const { fp, stored } = fakeLinkedin();
    const file = fileOf(5000);
    const ctx = ctxFor(fp, new FakeMedia().add(IMG_A, file));
    const p = part('image', [image(IMG_A)]);
    const first = await li.prepare(ctx, p, settings({ postType: 'image' }), null);
    if (first.status !== 'prepared') throw new Error('prepare failed');
    const init = fp.callsTo('POST', '/rest/images')[0]!;
    expect(init.url.searchParams.get('action')).toBe('initializeUpload');
    expect(jsonOf(init)).toEqual({ initializeUploadRequest: { owner: OWNER } });
    expect(init.headers).toMatchObject({ authorization: `Bearer ${TOKEN}`, 'linkedin-version': '202610', 'x-restli-protocol-version': '2.0.0' });
    const put = fp.callsTo('PUT', /uploaded-image/)[0]!;
    expect(put.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(Buffer.concat(stored.get(put.path) ?? []).equals(file)).toBe(true);
    expect(linkedinPreparedRefSchema.parse(first.preparedRef).images).toEqual([{ assetId: IMG_A, renditionId: null, bytes: 5000, urn: 'urn:li:image:IMG1' }]);
    expect(first.expiresAt?.toISOString()).toBe(new Date(NOW.getTime() + 86_400_000).toISOString());

    const calls = fp.calls.length;
    const again = await li.prepare(ctx, p, settings({ postType: 'image' }), first.preparedRef);
    expect(again).toEqual(first);
    expect(fp.calls.length).toBe(calls);
  });

  it('uploads each image of a multi-image post, and only the changed one on a repeat', async () => {
    const { fp } = fakeLinkedin();
    const ctx = ctxFor(fp, new FakeMedia().add(IMG_A, fileOf(4000)).add(IMG_B, fileOf(6000, 7)).add(VID, fileOf(3000, 3)));
    const s = settings({ postType: 'images' });
    const first = await prepared(ctx, part('images', [image(IMG_A, 4000), image(IMG_B, 6000)]), s);
    expect(linkedinPreparedRefSchema.parse(first).images.map((i) => i.urn)).toEqual(['urn:li:image:IMG1', 'urn:li:image:IMG2']);
    expect(fp.callsTo('POST', '/rest/images')).toHaveLength(2);
    const swapped: PartMedia = { ...image(VID, 3000) };
    const second = await prepared(ctx, part('images', [image(IMG_A, 4000), swapped]), s, first);
    expect(linkedinPreparedRefSchema.parse(second).images.map((i) => [i.assetId, i.urn])).toEqual([[IMG_A, 'urn:li:image:IMG1'], [VID, 'urn:li:image:IMG3']]);
    expect(fp.callsTo('POST', '/rest/images')).toHaveLength(3);
  });

  it('uploads a video in parts without the token, finalizes with the ETags in order, and ignores a refused status read', async () => {
    const { fp, stored } = fakeLinkedin();
    const total = PART_BYTES * 2 + 1234;
    const file = fileOf(total);
    const ctx = ctxFor(fp, new FakeMedia().add(VID, file));
    const p = part('video', [video(total)]);
    const ref = linkedinPreparedRefSchema.parse(await prepared(ctx, p, settings({ postType: 'video' })));
    const [init, finalize] = fp.callsTo('POST', '/rest/videos');
    expect(jsonOf(init!)).toEqual({ initializeUploadRequest: { owner: OWNER, fileSizeBytes: total, uploadCaptions: false, uploadThumbnail: false } });
    const puts = fp.callsTo('PUT', /uploadedVideo/);
    expect(puts.map((c) => c.bodyBytes)).toEqual([PART_BYTES, PART_BYTES, 1234]);
    for (const c of puts) {
      expect(c.headers.authorization).toBeUndefined();
      expect(c.headers['content-type']).toBe('application/octet-stream');
    }
    expect(Buffer.concat(puts.flatMap((c) => stored.get(c.path) ?? [])).equals(file)).toBe(true);
    expect(finalize?.url.searchParams.get('action')).toBe('finalizeUpload');
    expect(jsonOf(finalize!)).toEqual({ finalizeUploadRequest: { video: 'urn:li:video:VID1', uploadToken: 'upload-token-1', uploadedPartIds: ['/ambry-video/part-0.bin', '/ambry-video/part-1.bin', '/ambry-video/part-2.bin'] } });
    expect(ref.video).toEqual({ assetId: VID, renditionId: null, bytes: total, urn: 'urn:li:video:VID1' });

    const calls = fp.calls.length;
    await prepared(ctx, p, settings({ postType: 'video' }), ref as unknown as PreparedRef);
    expect(fp.calls.length).toBe(calls);
  });

  it('blocks when LinkedIn says the video failed processing', async () => {
    const { fp } = fakeLinkedin({ videoStatus: { json: { id: 'urn:li:video:VID1', status: 'PROCESSING_FAILED', processingFailureReason: 'UNSUPPORTED_CODEC' } } });
    const r = await li.prepare(ctxFor(fp, new FakeMedia().add(VID, fileOf(200_000))), part('video', [video(200_000)]), settings({ postType: 'video' }), null);
    expect(r).toMatchObject({ status: 'failed', kind: 'media_rejected', rule: 'video.processing' });
  });

  it('refuses an upload address outside linkedin.com before sending any bytes', async () => {
    const { fp } = fakeLinkedin();
    fp.on('POST', '/rest/images', { json: { value: { uploadUrl: 'https://uploads.evil.test/steal', image: 'urn:li:image:X' } } });
    const r = await li.prepare(ctxFor(fp, new FakeMedia().add(IMG_A, fileOf(100))), part('image', [image(IMG_A, 100)]), settings({ postType: 'image' }), null);
    expect(r).toMatchObject({ status: 'failed', kind: 'validation', rule: 'media.upload_url' });
    expect(fp.calls.filter((c) => c.method === 'PUT')).toEqual([]);
  });

  it('retries later when upload instructions do not cover the file, on a transport error, and reports an expired sign-in', async () => {
    const gap = fakeLinkedin();
    gap.fp.on('POST', '/rest/videos', { json: { value: { video: 'urn:li:video:V', uploadToken: '', uploadInstructions: [{ uploadUrl: 'https://www.linkedin.com/dms-uploads/V/0', firstByte: 0, lastByte: 99 }] } } });
    await expect(li.prepare(ctxFor(gap.fp, new FakeMedia().add(VID, fileOf(200_000))), part('video', [video(200_000)]), settings({ postType: 'video' }), null)).resolves.toMatchObject({ status: 'failed', kind: 'transient' });

    const reset = fakeLinkedin();
    reset.fp.on('PUT', /uploaded-image/, () => {
      throw transportError('ECONNRESET');
    });
    await expect(li.prepare(ctxFor(reset.fp, new FakeMedia().add(IMG_A, fileOf(100))), part('image', [image(IMG_A, 100)]), settings({ postType: 'image' }), null)).resolves.toMatchObject({ status: 'failed', kind: 'transient' });

    const expired = fakeLinkedin();
    expired.fp.on('POST', '/rest/images', restError(401, 'Expired access token'));
    await expect(li.prepare(ctxFor(expired.fp, new FakeMedia().add(IMG_A, fileOf(100))), part('image', [image(IMG_A, 100)]), settings({ postType: 'image' }), null)).resolves.toMatchObject({ status: 'failed', kind: 'auth_expired' });
  });
});

describe('commit', () => {
  it('creates a text post and returns the URN from x-restli-id with its link', async () => {
    const { fp } = fakeLinkedin();
    const ctx = ctxFor(fp, new FakeMedia());
    const p = part('text', [], 'Shipping the #launch (finally) today');
    const s = settings({ postType: 'text', visibility: 'CONNECTIONS' });
    const out = await li.commit(ctx, p, s, await prepared(ctx, p, s), 'cc:p');
    expect(out).toEqual({ outcome: 'accepted', platformId: POST_URN, permalink: `https://www.linkedin.com/feed/update/${POST_URN}/` });
    const call = fp.callsTo('POST', '/rest/posts')[0]!;
    expect(call.headers).toMatchObject({ authorization: `Bearer ${TOKEN}`, 'linkedin-version': '202610', 'x-restli-protocol-version': '2.0.0' });
    expect(jsonOf(call)).toEqual({
      author: OWNER,
      commentary: 'Shipping the {hashtag|\\#|launch} \\(finally\\) today',
      visibility: 'CONNECTIONS',
      distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
    });
    expect(fp.callsTo('POST', '/rest/posts')).toHaveLength(1);
  });

  it('refers to the uploaded image, images and video with alt text and title', async () => {
    const one = fakeLinkedin();
    const ctx1 = ctxFor(one.fp, new FakeMedia().add(IMG_A, fileOf(100)));
    const p1 = part('image', [image(IMG_A, 100, 'A cat on a desk')]);
    const s1 = settings({ postType: 'image' });
    await li.commit(ctx1, p1, s1, await prepared(ctx1, p1, s1), 'cc:p');
    expect((jsonOf(one.fp.callsTo('POST', '/rest/posts')[0]!) as { content: unknown }).content).toEqual({ media: { id: 'urn:li:image:IMG1', altText: 'A cat on a desk' } });

    const many = fakeLinkedin();
    const ctx2 = ctxFor(many.fp, new FakeMedia().add(IMG_A, fileOf(100)).add(IMG_B, fileOf(200)));
    const p2 = part('images', [image(IMG_A, 100), image(IMG_B, 200)]);
    const s2 = settings({ postType: 'images', altTexts: { [IMG_B]: 'Second image' } });
    await li.commit(ctx2, p2, s2, await prepared(ctx2, p2, s2), 'cc:p');
    expect((jsonOf(many.fp.callsTo('POST', '/rest/posts')[0]!) as { content: unknown }).content).toEqual({ multiImage: { images: [{ id: 'urn:li:image:IMG1' }, { id: 'urn:li:image:IMG2', altText: 'Second image' }] } });

    const vid = fakeLinkedin();
    const ctx3 = ctxFor(vid.fp, new FakeMedia().add(VID, fileOf(300_000)));
    const p3 = part('video', [video(300_000)]);
    const s3 = settings({ postType: 'video', videoTitle: 'Studio tour' });
    const out = await li.commit(ctx3, p3, s3, await prepared(ctx3, p3, s3), 'cc:p');
    expect(out.outcome).toBe('accepted');
    expect((jsonOf(vid.fp.callsTo('POST', '/rest/posts')[0]!) as { content: unknown }).content).toEqual({ media: { id: 'urn:li:video:VID1', title: 'Studio tour' } });
  });

  it('sends nothing without a matching prepared reference', async () => {
    const { fp } = fakeLinkedin();
    const ctx = ctxFor(fp, new FakeMedia().add(IMG_A, fileOf(100)));
    await expect(li.commit(ctx, part('text', []), settings({ postType: 'text' }), null, 'cc:p')).resolves.toMatchObject({ outcome: 'not_sent', kind: 'transient' });
    const textRef = await prepared(ctx, part('text', []), settings({ postType: 'text' }));
    await expect(li.commit(ctx, part('image', [image(IMG_A, 100)]), settings({ postType: 'image' }), textRef, 'cc:p')).resolves.toMatchObject({ outcome: 'not_sent', kind: 'transient' });
    expect(fp.callsTo('POST', '/rest/posts')).toEqual([]);
  });

  it('treats an unclear answer as unknown and never sends twice', async () => {
    const cases: [string, FakeReply | (() => FakeReply)][] = [
      ['201 without an id', { status: 201 }],
      ['500', restError(500, 'Internal Server Error')],
      ['504', restError(504, 'Gateway Timeout')],
      ['reset after sending', () => { throw transportError('ECONNRESET'); }],
    ];
    for (const [name, postReply] of cases) {
      const { fp } = fakeLinkedin({ postReply });
      const ctx = ctxFor(fp, new FakeMedia());
      const p = part('text', []);
      const s = settings({ postType: 'text' });
      const out = await li.commit(ctx, p, s, await prepared(ctx, p, s), 'cc:p');
      expect(out.outcome, name).toBe('unknown');
      expect(fp.callsTo('POST', '/rest/posts'), name).toHaveLength(1);
    }
  });

  it('reports not_sent when LinkedIn could not be reached at all', async () => {
    const { fp } = fakeLinkedin({ postReply: () => { throw transportError('ECONNREFUSED'); } });
    const ctx = ctxFor(fp, new FakeMedia());
    const p = part('text', []);
    const s = settings({ postType: 'text' });
    await expect(li.commit(ctx, p, s, await prepared(ctx, p, s), 'cc:p')).resolves.toMatchObject({ outcome: 'not_sent', kind: 'transient' });
  });

  it('maps definite refusals: duplicate, daily limit, expired sign-in, retired version, too long', async () => {
    const run = async (postReply: FakeReply) => {
      const { fp } = fakeLinkedin({ postReply });
      const ctx = ctxFor(fp, new FakeMedia());
      const p = part('text', []);
      const s = settings({ postType: 'text' });
      return li.commit(ctx, p, s, await prepared(ctx, p, s), 'cc:p');
    };
    const dup = await run(restError(422, `Content is a duplicate of ${POST_URN}`));
    expect(dup).toMatchObject({ outcome: 'rejected', kind: 'policy_blocked', platformCode: '422' });
    expect(dup.outcome === 'rejected' ? dup.message : '').toContain(POST_URN);

    const limit = await run(restError(429, 'Resource level throttle limit for calls to this resource is reached.'));
    expect(limit).toMatchObject({ outcome: 'rejected', kind: 'rate_limited' });
    expect(limit.outcome === 'rejected' ? limit.retryAt?.toISOString() : '').toBe(nextMidnightInZone(NOW, 'UTC').toISOString());

    await expect(run(restError(401, 'Expired access token'))).resolves.toMatchObject({ outcome: 'rejected', kind: 'auth_expired' });
    await expect(run(restError(426, 'Version Header is Deprecated'))).resolves.toMatchObject({ outcome: 'rejected', kind: 'validation' });
    await expect(run(restError(400, 'Reduce the length of the commentary', 'FIELD_LENGTH_TOO_LONG'))).resolves.toMatchObject({ outcome: 'rejected', kind: 'validation', field: 'text', platformCode: '400/FIELD_LENGTH_TOO_LONG' });
    await expect(run(restError(400, 'Something new', 'SOMETHING_NEW'))).resolves.toMatchObject({ outcome: 'rejected', kind: 'validation', platformCode: '400/SOMETHING_NEW' });
  });
});

describe('reconcile', () => {
  it('cannot tell, so the owner decides (strategy none)', async () => {
    const { fp } = fakeLinkedin();
    const res = await li.reconcile(ctxFor(fp, new FakeMedia()), attempt(), part('text', []), null);
    expect(res).toMatchObject({ unknowable: true });
    expect(fp.calls).toEqual([]);
  });
});

describe('error table', () => {
  it('has a fixture for every row', () => {
    const fixtures: { status: number; code?: string; message?: string; kind: string }[] = [
      { status: 400, code: 'invalid_redirect_uri', kind: 'validation' },
      { status: 401, code: 'invalid_client', kind: 'permission_missing' },
      { status: 401, code: 'invalid_request', kind: 'validation' },
      { status: 401, kind: 'auth_expired' },
      { status: 403, kind: 'permission_missing' },
      { status: 400, code: 'FIELD_LENGTH_TOO_LONG', kind: 'validation' },
      { status: 400, code: 'MEDIA_ASSET_PROCESSING_FAILED', kind: 'media_rejected' },
      { status: 400, code: 'EXPIRED_UPLOAD_URL', kind: 'transient' },
      { status: 404, kind: 'validation' },
      { status: 409, kind: 'transient' },
      { status: 426, kind: 'validation' },
      { status: 429, kind: 'rate_limited' },
      { status: 503, kind: 'transient' },
      { status: 422, message: 'Content is a duplicate of urn:li:share:1', kind: 'policy_blocked' },
    ];
    const hit = new Set<number>();
    for (const f of fixtures) {
      const row = matchErrorTable(errorTable, f);
      expect(row?.kind, JSON.stringify(f)).toBe(f.kind);
      if (row) hit.add(errorTable.indexOf(row));
    }
    expect([...hit].sort((a, b) => a - b)).toEqual(errorTable.map((_, i) => i));
  });

  it('reads OAuth and REST error bodies, honours Retry-After, and leaves an ordinary 422 unmapped', () => {
    const oauth = classifyLinkedinError({ status: 400, json: { error: 'invalid_request', error_description: 'A required parameter "code" is missing' }, retryAfter: null }, NOW);
    expect(oauth).toMatchObject({ mapped: true, platformCode: '400/invalid_request' });
    const later = new Date(NOW.getTime() + 60_000);
    expect(classifyLinkedinError({ status: 429, json: { status: 429, message: 'slow down' }, retryAfter: later }, NOW).retryAt).toEqual(later);
    const plain = classifyLinkedinError({ status: 422, json: { status: 422, message: 'Unprocessable', serviceErrorCode: 100 }, retryAfter: null }, NOW);
    expect(plain).toMatchObject({ mapped: false, platformCode: '422/100' });
    expect(plain.row.kind).toBe('validation');
    expect(classifyLinkedinError({ status: 502, json: null, retryAfter: null }, NOW).facts.parsed).toBe(false);
  });
});

describe('logs', () => {
  it('never contain the access token, the client secret or the sign-in code', async () => {
    const cap = captureLogger();
    const { fp } = fakeLinkedin();
    await li.connect(testConnectCtx({ fp, now: () => NOW, app: fakeApp('86abcd1efgh2ij', SECRET), log: cap.log }), { kind: 'oauth_code', code: CODE, redirectUri: 'https://cloudy.example/api/connect/linkedin/callback' });
    const ctx = ctxFor(fp, new FakeMedia().add(IMG_A, fileOf(100)), cap.log);
    const p = part('image', [image(IMG_A, 100)]);
    const s = settings({ postType: 'image' });
    await li.commit(ctx, p, s, await prepared(ctx, p, s), 'cc:p');
    expect(cap.lines.length).toBeGreaterThan(3);
    const text = cap.text();
    for (const secret of [TOKEN, SECRET, CODE]) expect(text).not.toContain(secret);
    expect(new ConnectorError('transient', 'x').kind).toBe('transient');
  });
});
