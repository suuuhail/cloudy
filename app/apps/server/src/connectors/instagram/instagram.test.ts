/**
 * Instagram connector contract tests (connectors.md §6, first-run.md §13.4) against a fake Graph
 * API behind the shared HTTP client's injectable fetch. Error fixtures follow the Graph error shape
 * `{ error: { message, type, code, error_subcode, fbtrace_id } }` from Meta's reference.
 */
import { describe, expect, it } from 'vitest';
import { INSTAGRAM_LIMITS, INSTAGRAM_PREPARE_LEAD_SECONDS, instagramSettingsSchema, type InstagramSettings, type MediaProbe } from '@cloudclipp/shared';
import { captureLogger, FakeMedia, FakePlatform, formOf, testConnectCtx, testCtx, testRefreshCtx, transportError, type FakeReply } from '../../../test/connectors/fake-platform';
import { matchErrorTable } from '../error-table';
import { ConnectorError, validateManifest, type AttemptInput, type PartInput, type PartMedia, type PreparedRef } from '../sdk';
import { classifyInstagramError, errorTable, isMissingObject, isNotProfessionalAccount } from './errors';
import { createInstagramConnector, instagramConnector } from './index';
import { parsePlaceInput } from './places';

const IG = '17841400000000001';
const TOKEN = 'EAAG-secret-system-user-token-value-0123456789';
const V = '/v27.0';
const NOW = new Date('2026-11-11T12:00:00.000Z');
const IMG_ID = '11111111-1111-4111-8111-111111111111';
const IMG2_ID = '22222222-2222-4222-8222-222222222222';
const VID_ID = '33333333-3333-4333-8333-333333333333';

const fast = createInstagramConnector({ sleep: async () => undefined, pollIntervalMs: 15_000 });

function graphError(status: number, code: number | undefined, subcode?: number, message = 'An error occurred', type = 'OAuthException'): FakeReply {
  return { status, json: { error: { message, type, ...(code !== undefined ? { code } : {}), ...(subcode !== undefined ? { error_subcode: subcode } : {}), fbtrace_id: 'AbCdEf123' } } };
}

const imageProbe: MediaProbe = { kind: 'image', format: 'jpeg', width: 1080, height: 1350, orientation: 1, bytes: 400_000 };
const videoProbe: MediaProbe = {
  kind: 'video', container: 'mp4', formatName: 'mov,mp4', durationSec: 20, bytes: 5_000_000, bitrate: 2_000_000, width: 1080, height: 1920, rotation: 0, fps: 30,
  videoCodec: 'h264', videoCodecName: 'h264', videoProfile: 'High', pixFmt: 'yuv420p', colorTransfer: null, colorPrimaries: null, hdr: false, videoBitrate: 1_900_000,
  audio: { codec: 'aac', codecName: 'aac', sampleRate: 48_000, channels: 2, bitrate: 128_000 },
};

function media(assetId: string, kind: 'image' | 'video', extra: Partial<PartMedia> = {}): PartMedia {
  return { assetId, renditionId: null, kind, mime: kind === 'image' ? 'image/jpeg' : 'video/mp4', bytes: kind === 'image' ? 400_000 : 5_000_000, probe: kind === 'image' ? imageProbe : videoProbe, altText: null, coverMs: null, ...extra };
}

function part(postTypeId: string, items: PartMedia[], text = 'Launch day! #cloudclipp'): PartInput {
  return { id: '44444444-4444-4444-8444-444444444444', deliveryId: '55555555-5555-4555-8555-555555555555', seq: 1, kind: 'root', text, postTypeId, media: items, parentPlatformId: null, dueAt: new Date(NOW.getTime() + 3600_000) };
}

function settings(s: Partial<InstagramSettings> & { postType: InstagramSettings['postType'] }): InstagramSettings {
  return instagramSettingsSchema.parse(s);
}

function attempt(dispatchedAt: Date): AttemptInput {
  return { id: '66666666-6666-4666-8666-666666666666', attemptNo: 1, idemKey: 'cc:part', outcome: 'unknown', dispatchedAt, deadlineAt: new Date(dispatchedAt.getTime() + 30_000), platformId: null };
}

function ctxFor(fp: FakePlatform, o: { now?: Date; media?: FakeMedia; log?: ReturnType<typeof captureLogger>['log']; mediaPublicUrl?: string | undefined } = {}) {
  const now = o.now ?? NOW;
  return testCtx({
    fp,
    connectorId: 'instagram',
    externalId: IG,
    token: TOKEN,
    now: () => now,
    media: o.media ?? new FakeMedia(),
    ...(o.log ? { log: o.log } : {}),
    config: { mediaPublicUrl: 'mediaPublicUrl' in o ? o.mediaPublicUrl : 'https://media.example.test' },
  });
}

describe('instagram manifest', () => {
  it('validates and matches platforms/instagram.md §4-5', () => {
    const m = instagramConnector.manifest;
    expect(validateManifest(m)).toEqual({ ok: true });
    expect(m.connect).toBe('token_paste');
    expect(m.idempotency).toBe('container');
    expect(m.secondaryIdempotency).toBe('lookup');
    expect(m.postTypes.map((t) => t.id)).toEqual(['image', 'carousel', 'reel']);
    expect(m.text.maxChars).toBe(2200);
    expect(INSTAGRAM_LIMITS.maxHashtags).toBe(30);
    expect(INSTAGRAM_LIMITS.maxMentions).toBe(20);
    expect(m.mediaRules.image?.image).toMatchObject({ formats: ['jpeg'], maxBytes: 8 * 1024 * 1024, aspect: { min: 0.8, max: 1.91 }, minWidth: 320, maxWidth: 1440 });
    expect(m.mediaRules.reel?.video).toMatchObject({ minDurationSec: 3, maxDurationSec: 900, maxFps: 60, maxWidth: 1920 });
    expect(INSTAGRAM_PREPARE_LEAD_SECONDS).toEqual({ image: 300, carousel: 600, reel: 1200 });
    expect(m.prepareLeadSeconds({ postTypeId: 'reel', media: [], nativeSchedule: false })).toBe(1200);
    expect(m.rate[0]).toMatchObject({ scope: 'channel', op: 'publish', kind: 'rolling', capacity: 50, windowSeconds: 86_400 });
    expect(m.scopes).toEqual(['instagram_basic', 'instagram_content_publish']);
    expect(m.token.refresh).toBe('none');
    expect(m.token.lifetimeSeconds).toBeUndefined();
    expect(m.apiVersion.value).toBe('v27.0');
    expect(instagramConnector.needsPublicMediaUrl).toBe(true);
  });
});

describe('instagram error table', () => {
  const fixtures: { name: string; reply: FakeReply; kind: string; field?: string; rule?: string }[] = [
    { name: '190 expired session', reply: graphError(400, 190, 463, 'Error validating access token: Session has expired.'), kind: 'auth_revoked' },
    { name: '401 OAuthException', reply: graphError(401, 102, undefined, 'Session key invalid.'), kind: 'auth_revoked' },
    { name: 'spam restriction 4/2207051', reply: graphError(400, 4, 2207051, 'We restrict certain activity'), kind: 'policy_blocked' },
    { name: 'restricted account 25/2207050', reply: graphError(400, 25, 2207050, 'The Instagram account is restricted.'), kind: 'policy_blocked' },
    { name: 'publishing limit 9/2207042', reply: graphError(400, 9, 2207042, 'Reached maximum number of posts'), kind: 'quota_exhausted' },
    { name: 'publishing limit sub-code alone', reply: graphError(400, 100, 2207042, 'Reached maximum number of posts'), kind: 'quota_exhausted' },
    { name: 'app rate limit 4', reply: graphError(400, 4, undefined, 'Application request limit reached'), kind: 'rate_limited' },
    { name: 'user rate limit 17', reply: graphError(400, 17, undefined, 'User request limit reached'), kind: 'rate_limited' },
    { name: '429 without code', reply: { status: 429, json: { error: { message: 'Too many requests', type: 'OAuthException' } } }, kind: 'rate_limited' },
    { name: 'permission 10', reply: graphError(403, 10, undefined, 'Application does not have permission for this action'), kind: 'permission_missing' },
    { name: 'permission 200', reply: graphError(403, 200, undefined, 'Requires instagram_content_publish permission'), kind: 'permission_missing' },
    { name: 'media not ready 9007/2207027', reply: graphError(400, 9007, 2207027, 'Media ID is not available'), kind: 'transient' },
    { name: 'container expired 24/2207008', reply: graphError(400, 24, 2207008, 'The media container has expired'), kind: 'transient' },
    { name: 'media not found 24/2207006', reply: graphError(400, 24, 2207006, 'The media could not be found'), kind: 'validation' },
    { name: 'fetch failure 9004/2207052', reply: graphError(400, 9004, 2207052, 'The media could not be fetched from this uri'), kind: 'media_rejected', rule: 'media.public_url' },
    { name: 'fetch failure sub-code alone', reply: graphError(400, -2, 2207052, 'The media could not be fetched'), kind: 'media_rejected', rule: 'media.public_url' },
    { name: 'download timeout -2/2207003', reply: graphError(400, -2, 2207003, 'Timeout downloading media'), kind: 'transient' },
    { name: 'media expired -2/2207020', reply: graphError(400, -2, 2207020, 'The media you are trying to access has expired'), kind: 'transient' },
    { name: 'server error -1/2207001', reply: graphError(400, -1, 2207001, 'Instagram server error'), kind: 'transient' },
    { name: 'video format 352/2207026', reply: graphError(400, 352, 2207026, 'Unsupported video format'), kind: 'media_rejected', rule: 'video.format' },
    { name: 'image size 36000', reply: graphError(400, 36000, 2207004, 'Image is too large'), kind: 'media_rejected', rule: 'image.size' },
    { name: 'image format 36001', reply: graphError(400, 36001, 2207005, 'Unsupported image format'), kind: 'media_rejected', rule: 'image.format' },
    { name: 'aspect 36003', reply: graphError(400, 36003, 2207009, 'Aspect ratio not supported'), kind: 'media_rejected', rule: 'image.aspect' },
    { name: 'caption 36004', reply: graphError(400, 36004, 2207010, 'Caption too long'), kind: 'validation', field: 'caption' },
    { name: 'thumb offset 1/2207057', reply: graphError(400, 1, 2207057, 'Thumbnail offset out of range'), kind: 'validation', field: 'thumbOffsetMs' },
    { name: 'carousel count 100/2207028', reply: graphError(400, 100, 2207028, 'Carousel item count'), kind: 'validation', field: 'media' },
    { name: 'too many tags 100/2207040', reply: graphError(400, 100, 2207040, 'Cannot use more than 20 tags'), kind: 'validation', field: 'caption' },
    { name: 'product tags 100/2207035', reply: graphError(400, 100, 2207035, 'Product tag positions'), kind: 'validation' },
    { name: 'media type 100/2207023', reply: graphError(400, 100, 2207023, 'Unknown media type'), kind: 'media_rejected', rule: 'media.type' },
    { name: 'media sub-code under 100', reply: graphError(400, 100, 2207032, 'Create media failed'), kind: 'media_rejected', rule: 'media' },
    { name: 'invalid parameter 100', reply: graphError(400, 100, 33, 'Invalid parameter'), kind: 'validation' },
    { name: 'unknown error 1', reply: graphError(500, 1, undefined, 'An unknown error occurred'), kind: 'transient' },
    { name: '503 without body', reply: { status: 503, text: 'Service Unavailable' }, kind: 'transient' },
  ];

  it('maps every documented error shape and exercises every row', async () => {
    const hit = new Set<object>();
    for (const f of fixtures) {
      const c = classifyInstagramError({ status: f.reply.status ?? 200, json: f.reply.json, retryAfter: null }, NOW);
      expect(c.row.kind, f.name).toBe(f.kind);
      if (f.field) expect(c.row.field, f.name).toBe(f.field);
      if (f.rule) expect(c.row.rule, f.name).toBe(f.rule);
      const row = matchErrorTable(errorTable, c.facts);
      if (row) hit.add(row);
    }
    const missed = errorTable.filter((r) => !hit.has(r)).map((r) => JSON.stringify(r.match));
    expect(missed).toEqual([]);
  });

  it('sets retryAt: Retry-After or +15 min for rate limits, a re-check for the quota', () => {
    const later = new Date(NOW.getTime() + 120_000);
    expect(classifyInstagramError({ status: 400, json: graphError(400, 4).json, retryAfter: later }, NOW).retryAt).toEqual(later);
    expect(classifyInstagramError({ status: 400, json: graphError(400, 4).json, retryAfter: null }, NOW).retryAt).toEqual(new Date(NOW.getTime() + 15 * 60_000));
    const q = classifyInstagramError({ status: 400, json: graphError(400, 9, 2207042).json, retryAfter: null }, NOW);
    expect(q.retryAt && q.retryAt.getTime()).toBeGreaterThan(NOW.getTime());
    expect(q.platformCode).toBe('9/2207042');
  });

  it('turns unmapped 4xx into a permanent validation error showing the raw code', () => {
    const c = classifyInstagramError({ status: 400, json: graphError(400, 12345, 999).json, retryAfter: null }, NOW);
    expect(c.mapped).toBe(false);
    expect(c.row.kind).toBe('validation');
    expect(c.row.userMessage).toMatch(/400\/12345\/999/);
  });

  it('recognises a vanished media object', () => {
    expect(isMissingObject({ status: 404, json: undefined })).toBe(true);
    expect(isMissingObject({ status: 400, json: graphError(400, 100, 33, "Unsupported get request. Object with ID '1' does not exist").json })).toBe(true);
    expect(isMissingObject({ status: 400, json: graphError(400, 190).json })).toBe(false);
  });

  it('tells a personal account (#10 with the documented text) apart from a missing permission', () => {
    expect(isNotProfessionalAccount({ status: 400, json: graphError(400, 10, undefined, NOT_PRO_TEXT).json })).toBe(true);
    expect(isNotProfessionalAccount({ status: 403, json: graphError(403, 10, undefined, 'Application does not have permission for this action').json })).toBe(false);
    expect(isNotProfessionalAccount({ status: 400, json: graphError(400, 100, undefined, NOT_PRO_TEXT).json })).toBe(false);
  });
});

const NOT_PRO_TEXT = '(#10) Access is denied because the instagram account type is not business or creator.';
const IN_30_DAYS = new Date(NOW.getTime() + 30 * 86_400_000);

function assigned(...accounts: { id: string; username?: string }[]): FakeReply {
  return { json: { data: accounts } };
}

describe('instagram connect and refresh (Unified login, spec v2 §2-3)', () => {
  it('finds the account with /me/assigned_instagram_accounts and stores the expiry the owner stated', async () => {
    const fp = new FakePlatform();
    fp.on('GET', `${V}/me/assigned_instagram_accounts`, assigned({ id: IG, username: 'acme.studio' }));
    fp.on('GET', `${V}/${IG}`, { json: { id: IG, username: 'acme.studio', name: 'Acme Studio', profile_picture_url: 'https://cdn.example/p.jpg' } });
    const r = await instagramConnector.connect(testConnectCtx({ fp, now: () => NOW }), { kind: 'token', accessToken: `  ${TOKEN} `, expiresAt: IN_30_DAYS });
    expect(r.externalId).toBe(IG);
    expect(r.handle).toBe('acme.studio');
    expect(r.displayName).toBe('Acme Studio');
    expect(r.avatarUrl).toBe('https://cdn.example/p.jpg');
    expect(r.credential?.secret.accessToken).toBe(TOKEN);
    expect(r.credential?.expiresAt).toEqual(IN_30_DAYS);
    expect(r.credential?.refreshAfter).toBeNull();
    expect(r.info).toEqual({ username: 'acme.studio' });
    const list = fp.callsTo('GET', `${V}/me/assigned_instagram_accounts`)[0];
    expect(list?.url.origin).toBe('https://graph.facebook.com');
    expect(list?.url.searchParams.get('fields')).toBe('id,username');
    expect(list?.url.searchParams.get('access_token')).toBe(TOKEN);
    expect(fp.callsTo('GET', `${V}/${IG}`)[0]?.url.searchParams.get('fields')).toBe('id,username,name,profile_picture_url');
  });

  it('stores no expiry for a token that never expires', async () => {
    const fp = new FakePlatform();
    fp.on('GET', `${V}/me/assigned_instagram_accounts`, assigned({ id: IG, username: 'acme.studio' }));
    fp.on('GET', `${V}/${IG}`, { json: { id: IG, username: 'acme.studio' } });
    const r = await instagramConnector.connect(testConnectCtx({ fp, now: () => NOW }), { kind: 'token', accessToken: TOKEN, expiresAt: null });
    expect(r.credential?.expiresAt).toBeNull();
    expect(r.displayName).toBe('acme.studio');
  });

  it('falls back to the listed username when the account details are refused', async () => {
    const fp = new FakePlatform();
    fp.on('GET', `${V}/me/assigned_instagram_accounts`, assigned({ id: IG, username: 'acme.studio' }));
    fp.on('GET', `${V}/${IG}`, graphError(400, 100, undefined, 'Tried accessing nonexisting field (name)'));
    const r = await instagramConnector.connect(testConnectCtx({ fp, now: () => NOW }), { kind: 'token', accessToken: TOKEN, expiresAt: null });
    expect(r).toMatchObject({ externalId: IG, handle: 'acme.studio', displayName: 'acme.studio', avatarUrl: null });
  });

  it('refuses a token with no account, or with several', async () => {
    const fp = new FakePlatform();
    fp.on('GET', `${V}/me/assigned_instagram_accounts`, assigned());
    await expect(instagramConnector.connect(testConnectCtx({ fp }), { kind: 'token', accessToken: TOKEN, expiresAt: null })).rejects.toMatchObject({ kind: 'validation', userMessage: expect.stringContaining('no Instagram account') });
    fp.on('GET', `${V}/me/assigned_instagram_accounts`, assigned({ id: IG, username: 'one' }, { id: '17841400000000002', username: 'two' }));
    await expect(instagramConnector.connect(testConnectCtx({ fp }), { kind: 'token', accessToken: TOKEN, expiresAt: null })).rejects.toMatchObject({
      kind: 'validation',
      userMessage: 'This token covers several Instagram accounts (@one, @two). Generate a token for one account at a time.',
    });
  });

  it('refuses personal accounts, revoked tokens and a missing permission', async () => {
    const fp = new FakePlatform();
    fp.on('GET', `${V}/me/assigned_instagram_accounts`, assigned({ id: IG, username: 'me' }));
    fp.on('GET', `${V}/${IG}`, graphError(400, 10, undefined, NOT_PRO_TEXT));
    await expect(instagramConnector.connect(testConnectCtx({ fp }), { kind: 'token', accessToken: TOKEN, expiresAt: null })).rejects.toMatchObject({ kind: 'validation', userMessage: 'Switch this account to a professional account.' });
    const fp2 = new FakePlatform();
    fp2.on('GET', `${V}/me/assigned_instagram_accounts`, graphError(400, 10, undefined, NOT_PRO_TEXT));
    await expect(instagramConnector.connect(testConnectCtx({ fp: fp2 }), { kind: 'token', accessToken: TOKEN, expiresAt: null })).rejects.toMatchObject({ kind: 'validation', userMessage: 'Switch this account to a professional account.' });
    fp2.on('GET', `${V}/me/assigned_instagram_accounts`, graphError(400, 190, 460, 'The session has been invalidated'));
    await expect(instagramConnector.connect(testConnectCtx({ fp: fp2 }), { kind: 'token', accessToken: TOKEN, expiresAt: null })).rejects.toMatchObject({ kind: 'auth_revoked' });
    fp2.on('GET', `${V}/me/assigned_instagram_accounts`, graphError(403, 200, undefined, 'Requires instagram_basic permission'));
    await expect(instagramConnector.connect(testConnectCtx({ fp: fp2 }), { kind: 'token', accessToken: TOKEN, expiresAt: null })).rejects.toMatchObject({ kind: 'permission_missing' });
  });

  it('refresh renews nothing: a valid token comes back unchanged, an expired one needs the owner', async () => {
    const fp = new FakePlatform();
    const valid = { kind: 'token' as const, secret: { accessToken: TOKEN }, expiresAt: IN_30_DAYS, refreshAfter: new Date(NOW.getTime() - 1) };
    const r = await instagramConnector.refresh(testRefreshCtx({ fp, connectorId: 'instagram', now: () => NOW }), valid);
    expect(r.credential).toEqual({ ...valid, refreshAfter: null });
    const never = { ...valid, expiresAt: null };
    expect((await instagramConnector.refresh(testRefreshCtx({ fp, connectorId: 'instagram', now: () => NOW }), never)).credential.secret.accessToken).toBe(TOKEN);
    const expired = { ...valid, expiresAt: new Date(NOW.getTime() - 1) };
    await expect(instagramConnector.refresh(testRefreshCtx({ fp, connectorId: 'instagram', now: () => NOW }), expired)).rejects.toMatchObject({ kind: 'auth_revoked' });
    expect(fp.calls).toHaveLength(0);
  });
});

describe('instagram probe and validate', () => {
  it('reads the live publishing quota', async () => {
    const fp = new FakePlatform();
    fp.on('GET', `${V}/${IG}/content_publishing_limit`, { json: { data: [{ config: { quota_total: 100, quota_duration: 86_400 }, quota_usage: 7 }] } });
    expect(await instagramConnector.probe(ctxFor(fp))).toEqual({ health: 'healthy', quota: { used: 7, total: 100, resetAt: null } });
    fp.on('GET', `${V}/${IG}/content_publishing_limit`, graphError(400, 190, 460));
    expect(await instagramConnector.probe(ctxFor(fp))).toMatchObject({ health: 'needs_reconnect' });
    fp.on('GET', `${V}/${IG}/content_publishing_limit`, { status: 500, json: { error: { code: 2, message: 'Service temporarily unavailable' } } });
    expect(await instagramConnector.probe(ctxFor(fp))).toMatchObject({ health: 'degraded' });
  });

  it('checks post type, media count and kinds, caption, hashtags and mentions', () => {
    const asset = (id: string, kind: 'image' | 'video') => ({ assetId: id, kind, mime: 'x', bytes: 1, probe: kind === 'image' ? imageProbe : videoProbe });
    expect(instagramConnector.validate(part('image', [media(IMG_ID, 'image')]), settings({ postType: 'image' }), [asset(IMG_ID, 'image')])).toEqual([]);
    const tooFew = instagramConnector.validate(part('carousel', [media(IMG_ID, 'image')]), settings({ postType: 'carousel' }), [asset(IMG_ID, 'image')]);
    expect(tooFew.map((r) => r.rule)).toEqual(['media.count']);
    const wrongKind = instagramConnector.validate(part('reel', [media(IMG_ID, 'image')]), settings({ postType: 'reel' }), [asset(IMG_ID, 'image')]);
    expect(wrongKind.map((r) => r.rule)).toEqual(['media.kind']);
    const longText = 'x'.repeat(2201) + ' #a'.repeat(31) + ' @b'.repeat(21);
    const rules = instagramConnector.validate(part('image', [media(IMG_ID, 'image')], longText), settings({ postType: 'carousel' }), [asset(IMG_ID, 'image')]).map((r) => r.rule);
    expect(rules).toEqual(['post_type.mismatch', 'text.caption.max', 'text.caption.hashtags', 'text.caption.mentions']);
  });
});

describe('instagram container lifecycle (prepare)', () => {
  it('image: creates a container with the public URL, caption and alt text, polls until FINISHED', async () => {
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${IG}/media`, { json: { id: 'ctr-1' } });
    fp.on('GET', `${V}/ctr-1`, [{ json: { status_code: 'IN_PROGRESS', status: 'In Progress' } }, { json: { status_code: 'FINISHED', status: 'Finished' } }]);
    const m = new FakeMedia();
    const out = await fast.prepare(ctxFor(fp, { media: m }), part('image', [media(IMG_ID, 'image', { altText: 'A red bike' })]), settings({ postType: 'image' }), null);
    expect(out.status).toBe('prepared');
    if (out.status !== 'prepared') return;
    expect(out.preparedRef).toMatchObject({ v: 1, kind: 'instagram_container', igUserId: IG, containerId: 'ctr-1', childIds: [], mediaType: 'IMAGE', createdAt: NOW.toISOString() });
    expect(out.expiresAt).toEqual(new Date(NOW.getTime() + 24 * 3600_000));
    const form = formOf(fp.callsTo('POST', `${V}/${IG}/media`)[0]!);
    expect(form.get('image_url')).toBe(`https://media.example.test/m/tok-${IMG_ID}`);
    expect(form.get('caption')).toBe('Launch day! #cloudclipp');
    expect(form.get('alt_text')).toBe('A red bike');
    expect(form.get('access_token')).toBe(TOKEN);
    expect(fp.callsTo('GET', `${V}/ctr-1`)).toHaveLength(2);
  });

  it('reel: REELS with share_to_feed and thumb_offset; waits through IN_PROGRESS', async () => {
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${IG}/media`, { json: { id: 'ctr-9' } });
    fp.on('GET', `${V}/ctr-9`, [{ json: { status_code: 'IN_PROGRESS' } }, { json: { status_code: 'IN_PROGRESS' } }, { json: { status_code: 'FINISHED' } }]);
    const out = await fast.prepare(ctxFor(fp), part('reel', [media(VID_ID, 'video')]), settings({ postType: 'reel', shareToFeed: false, thumbOffsetMs: 1500 }), null);
    expect(out).toMatchObject({ status: 'prepared', preparedRef: { mediaType: 'REELS', containerId: 'ctr-9' } });
    const form = formOf(fp.callsTo('POST', `${V}/${IG}/media`)[0]!);
    expect(Object.fromEntries(form)).toMatchObject({ media_type: 'REELS', video_url: `https://media.example.test/m/tok-${VID_ID}`, share_to_feed: 'false', thumb_offset: '1500' });
  });

  it('carousel: one child per item (video as VIDEO), each FINISHED, then the CAROUSEL parent', async () => {
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${IG}/media`, [{ json: { id: 'ctr-c1' } }, { json: { id: 'ctr-c2' } }, { json: { id: 'ctr-c3' } }, { json: { id: 'ctr-p' } }]);
    fp.on('GET', /\/v27\.0\/ctr-(c1|c2|c3|p)$/, { json: { status_code: 'FINISHED' } });
    const items = [media(IMG_ID, 'image'), media(IMG2_ID, 'image'), media(VID_ID, 'video')];
    const out = await fast.prepare(ctxFor(fp), part('carousel', items), settings({ postType: 'carousel' }), null);
    expect(out).toMatchObject({ status: 'prepared', preparedRef: { mediaType: 'CAROUSEL', containerId: 'ctr-p', childIds: ['ctr-c1', 'ctr-c2', 'ctr-c3'] } });
    const forms = fp.callsTo('POST', `${V}/${IG}/media`).map((c) => Object.fromEntries(formOf(c)));
    expect(forms[0]).toMatchObject({ image_url: expect.stringContaining(IMG_ID), is_carousel_item: 'true' });
    expect(forms[2]).toMatchObject({ media_type: 'VIDEO', video_url: expect.stringContaining(VID_ID), is_carousel_item: 'true' });
    expect(forms[3]).toMatchObject({ media_type: 'CAROUSEL', children: 'ctr-c1,ctr-c2,ctr-c3', caption: 'Launch day! #cloudclipp' });
    // children are finished before the parent exists
    const order = fp.calls.map((c) => `${c.method} ${c.path}`);
    expect(order.indexOf(`GET ${V}/ctr-c3`)).toBeLessThan(order.lastIndexOf(`POST ${V}/${IG}/media`));
  });

  it('is idempotent: a valid prepared ref with the same content is reused, nothing is created', async () => {
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${IG}/media`, { json: { id: 'ctr-1' } });
    fp.on('GET', `${V}/ctr-1`, { json: { status_code: 'FINISHED' } });
    const p = part('image', [media(IMG_ID, 'image')]);
    const first = await fast.prepare(ctxFor(fp), p, settings({ postType: 'image' }), null);
    if (first.status !== 'prepared') throw new Error('expected prepared');
    const posts = fp.callsTo('POST', `${V}/${IG}/media`).length;
    const second = await fast.prepare(ctxFor(fp, { now: new Date(NOW.getTime() + 60_000) }), p, settings({ postType: 'image' }), first.preparedRef);
    expect(second).toMatchObject({ status: 'prepared', preparedRef: first.preparedRef });
    expect(fp.callsTo('POST', `${V}/${IG}/media`).length).toBe(posts);
    // edited content: a new container
    const third = await fast.prepare(ctxFor(fp), part('image', [media(IMG_ID, 'image')], 'Edited caption'), settings({ postType: 'image' }), first.preparedRef);
    expect(third.status).toBe('prepared');
    expect(fp.callsTo('POST', `${V}/${IG}/media`).length).toBe(posts + 1);
  });

  it('fails cleanly: container ERROR, fetch failure, no MEDIA_PUBLIC_URL, still processing', async () => {
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${IG}/media`, { json: { id: 'ctr-e' } });
    fp.on('GET', `${V}/ctr-e`, { json: { status_code: 'ERROR', status: 'Error: Unsupported video format (2207026)' } });
    expect(await fast.prepare(ctxFor(fp), part('reel', [media(VID_ID, 'video')]), settings({ postType: 'reel' }), null)).toMatchObject({ status: 'failed', kind: 'media_rejected', rule: 'media.container' });

    const fp2 = new FakePlatform();
    fp2.on('POST', `${V}/${IG}/media`, graphError(400, 9004, 2207052, 'The media could not be fetched from this uri'));
    expect(await fast.prepare(ctxFor(fp2), part('image', [media(IMG_ID, 'image')]), settings({ postType: 'image' }), null)).toMatchObject({ status: 'failed', kind: 'media_rejected', rule: 'media.public_url', platformCode: '9004/2207052' });

    const fp3 = new FakePlatform();
    expect(await fast.prepare(ctxFor(fp3, { mediaPublicUrl: undefined }), part('image', [media(IMG_ID, 'image')]), settings({ postType: 'image' }), null)).toMatchObject({ status: 'failed', kind: 'validation', rule: 'media.public_url' });
    expect(fp3.calls).toHaveLength(0);

    const fp4 = new FakePlatform();
    fp4.on('POST', `${V}/${IG}/media`, { json: { id: 'ctr-s' } });
    fp4.on('GET', `${V}/ctr-s`, { json: { status_code: 'IN_PROGRESS' } });
    const slow = createInstagramConnector({ sleep: async () => undefined, pollIntervalMs: 1000, maxImageWaitMs: 3000 });
    expect(await slow.prepare(ctxFor(fp4), part('image', [media(IMG_ID, 'image')]), settings({ postType: 'image' }), null)).toMatchObject({ status: 'failed', kind: 'transient' });
    expect(fp4.callsTo('GET', `${V}/ctr-s`).length).toBe(4);
  });

  it('by default polls once a minute for at most 5 minutes per prepare run (Meta: spec §4)', async () => {
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${IG}/media`, { json: { id: 'ctr-v' } });
    fp.on('GET', `${V}/ctr-v`, { json: { status_code: 'IN_PROGRESS' } });
    const waits: number[] = [];
    const defaults = createInstagramConnector({
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(await defaults.prepare(ctxFor(fp), part('reel', [media(VID_ID, 'video')]), settings({ postType: 'reel' }), null)).toMatchObject({ status: 'failed', kind: 'transient' });
    expect(new Set(waits)).toEqual(new Set([60_000]));
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(5 * 60_000);
    expect(fp.callsTo('GET', `${V}/ctr-v`).length).toBe(6);
  });
});

function preparedRef(overrides: Partial<Record<string, unknown>> = {}): PreparedRef {
  return { v: 1, kind: 'instagram_container', igUserId: IG, containerId: 'ctr-1', childIds: [], mediaType: 'IMAGE', createdAt: NOW.toISOString(), fingerprint: 'f', ...overrides } as PreparedRef;
}

describe('instagram publish (commit)', () => {
  const p = part('image', [media(IMG_ID, 'image')]);
  const s = settings({ postType: 'image' });

  it('publishes the container once and returns accepted with id and permalink', async () => {
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${IG}/media_publish`, { json: { id: '17900000000000001' } });
    fp.on('GET', `${V}/17900000000000001`, { json: { id: '17900000000000001', permalink: 'https://www.instagram.com/p/AbC123/', timestamp: '2026-11-11T12:00:03+0000' } });
    const out = await fast.commit(ctxFor(fp), p, s, preparedRef(), 'cc:part');
    expect(out).toEqual({ outcome: 'accepted', platformId: '17900000000000001', permalink: 'https://www.instagram.com/p/AbC123/' });
    const call = fp.callsTo('POST', `${V}/${IG}/media_publish`);
    expect(call).toHaveLength(1);
    expect(formOf(call[0]!).get('creation_id')).toBe('ctr-1');
  });

  it('stays accepted without a permalink when the read fails', async () => {
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${IG}/media_publish`, { json: { id: '179' } });
    fp.on('GET', `${V}/179`, { status: 500, text: 'oops' });
    expect(await fast.commit(ctxFor(fp), p, s, preparedRef(), 'cc:part')).toEqual({ outcome: 'accepted', platformId: '179' });
  });

  it('5xx, a reset, an ambiguous code or a 2xx without id are unknown; never re-sent', async () => {
    const cases: (FakeReply | (() => never))[] = [
      { status: 500, json: { error: { code: 2, message: 'Service temporarily unavailable' } } },
      () => {
        throw transportError('ECONNRESET');
      },
      graphError(400, 1, undefined, 'An unknown error occurred'),
      { status: 200, json: { success: true } },
      { status: 400, text: '<html>bad</html>' },
    ];
    for (const reply of cases) {
      const fp = new FakePlatform();
      fp.on('POST', `${V}/${IG}/media_publish`, reply);
      const out = await fast.commit(ctxFor(fp), p, s, preparedRef(), 'cc:part');
      expect(out.outcome).toBe('unknown');
      expect(fp.callsTo('POST', `${V}/${IG}/media_publish`)).toHaveLength(1);
    }
  });

  it('a refused connection is not_sent; definite refusals are rejected with their kind', async () => {
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${IG}/media_publish`, () => {
      throw transportError('ECONNREFUSED');
    });
    expect(await fast.commit(ctxFor(fp), p, s, preparedRef(), 'cc:part')).toMatchObject({ outcome: 'not_sent', kind: 'transient' });

    fp.on('POST', `${V}/${IG}/media_publish`, graphError(400, 9, 2207042, 'Reached maximum number of posts'));
    expect(await fast.commit(ctxFor(fp), p, s, preparedRef(), 'cc:part')).toMatchObject({ outcome: 'rejected', kind: 'quota_exhausted', platformCode: '9/2207042' });

    fp.on('POST', `${V}/${IG}/media_publish`, { ...graphError(400, 4, undefined, 'Application request limit reached'), headers: { 'retry-after': '120' } });
    const rl = await fast.commit(ctxFor(fp), p, s, preparedRef(), 'cc:part');
    expect(rl).toMatchObject({ outcome: 'rejected', kind: 'rate_limited' });

    fp.on('POST', `${V}/${IG}/media_publish`, graphError(400, 190, 463));
    expect(await fast.commit(ctxFor(fp), p, s, preparedRef(), 'cc:part')).toMatchObject({ outcome: 'rejected', kind: 'auth_revoked' });
  });

  it('refuses to send with an expired or missing container', async () => {
    const fp = new FakePlatform();
    const old = preparedRef({ createdAt: new Date(NOW.getTime() - 25 * 3600_000).toISOString() });
    expect(await fast.commit(ctxFor(fp), p, s, old, 'cc:part')).toMatchObject({ outcome: 'not_sent' });
    expect(await fast.commit(ctxFor(fp), p, s, null, 'cc:part')).toMatchObject({ outcome: 'not_sent' });
    expect(fp.calls).toHaveLength(0);
  });

  it('accepted always carries a platform id', async () => {
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${IG}/media_publish`, { json: { id: '' } });
    expect((await fast.commit(ctxFor(fp), p, s, preparedRef(), 'cc:part')).outcome).toBe('unknown');
  });
});

describe('instagram reconcile (container, then lookup)', () => {
  const p = part('image', [media(IMG_ID, 'image')], 'Launch day!  #cloudclipp ');
  const dispatched = new Date(NOW.getTime() - 90_000);

  it('PUBLISHED: found, with the media id from the recent-media fingerprint lookup', async () => {
    const fp = new FakePlatform();
    fp.on('GET', `${V}/ctr-1`, { json: { status_code: 'PUBLISHED', status: 'Published' } });
    fp.on('GET', `${V}/${IG}/media`, {
      json: {
        data: [
          { id: '170', caption: 'Launch day! #cloudclipp', timestamp: '2026-11-10T09:00:00+0000', media_type: 'IMAGE', permalink: 'https://www.instagram.com/p/old/' },
          { id: '171', caption: 'Something else', timestamp: '2026-11-11T11:58:40+0000', media_type: 'IMAGE' },
          { id: '172', caption: 'Launch day! #cloudclipp', timestamp: '2026-11-11T11:58:35+0000', media_type: 'IMAGE', permalink: 'https://www.instagram.com/p/new/' },
        ],
      },
    });
    expect(await fast.reconcile(ctxFor(fp), attempt(dispatched), p, preparedRef())).toEqual({ found: { platformId: '172', permalink: 'https://www.instagram.com/p/new/' } });
  });

  it('a reel is matched by media_product_type REELS (its media_type reads back as VIDEO)', async () => {
    const reel = part('reel', [media(VID_ID, 'video')], 'Launch day! #cloudclipp');
    const fp = new FakePlatform();
    fp.on('GET', `${V}/ctr-1`, { json: { status_code: 'PUBLISHED' } });
    fp.on('GET', `${V}/${IG}/media`, {
      json: {
        data: [
          { id: '180', caption: 'Launch day! #cloudclipp', timestamp: '2026-11-11T11:58:34+0000', media_type: 'VIDEO', media_product_type: 'FEED' },
          { id: '181', caption: 'Launch day! #cloudclipp', timestamp: '2026-11-11T11:58:36+0000', media_type: 'VIDEO', media_product_type: 'REELS', permalink: 'https://www.instagram.com/reel/r1/' },
        ],
      },
    });
    expect(await fast.reconcile(ctxFor(fp), attempt(dispatched), reel, preparedRef({ mediaType: 'REELS' }))).toEqual({ found: { platformId: '181', permalink: 'https://www.instagram.com/reel/r1/' } });
    expect(fp.callsTo('GET', `${V}/${IG}/media`)[0]?.url.searchParams.get('fields')).toBe('id,caption,timestamp,permalink,media_type,media_product_type');
  });

  it('FINISHED (valid, not published): absent, so publishing the same container again is safe', async () => {
    const fp = new FakePlatform();
    fp.on('GET', `${V}/ctr-1`, { json: { status_code: 'FINISHED' } });
    const r = await fast.reconcile(ctxFor(fp), attempt(dispatched), p, preparedRef());
    expect(r).toMatchObject({ absent: true });
    expect('reprepare' in r && r.reprepare).toBeFalsy();
  });

  it('EXPIRED: absent and re-prepare; ERROR: rejected with the container status', async () => {
    const fp = new FakePlatform();
    fp.on('GET', `${V}/ctr-1`, { json: { status_code: 'EXPIRED' } });
    expect(await fast.reconcile(ctxFor(fp), attempt(dispatched), p, preparedRef())).toMatchObject({ absent: true, reprepare: true });
    fp.on('GET', `${V}/ctr-1`, { json: { status_code: 'ERROR', status: 'Error: media failed' } });
    expect(await fast.reconcile(ctxFor(fp), attempt(dispatched), p, preparedRef())).toMatchObject({ rejected: { kind: 'media_rejected' } });
  });

  it('PUBLISHED but not listed yet: retry at +5 min, then unknowable', async () => {
    const fp = new FakePlatform();
    fp.on('GET', `${V}/ctr-1`, { json: { status_code: 'PUBLISHED' } });
    fp.on('GET', `${V}/${IG}/media`, { json: { data: [] } });
    const early = fast.reconcile(ctxFor(fp), attempt(dispatched), p, preparedRef());
    await expect(early).rejects.toBeInstanceOf(ConnectorError);
    await expect(fast.reconcile(ctxFor(fp), attempt(dispatched), p, preparedRef())).rejects.toMatchObject({ kind: 'transient', retryAt: new Date(dispatched.getTime() + 300_000) });
    const late = await fast.reconcile(ctxFor(fp, { now: new Date(dispatched.getTime() + 301_000) }), attempt(dispatched), p, preparedRef());
    expect(late).toMatchObject({ unknowable: true });
  });

  it('container gone: lookup only, two reads before absent', async () => {
    const fp = new FakePlatform();
    fp.on('GET', `${V}/ctr-1`, graphError(400, 24, 2207008, 'The media container has expired'));
    fp.on('GET', `${V}/${IG}/media`, { json: { data: [] } });
    await expect(fast.reconcile(ctxFor(fp, { now: new Date(dispatched.getTime() + 30_000) }), attempt(dispatched), p, preparedRef())).rejects.toMatchObject({ retryAt: new Date(dispatched.getTime() + 60_000) });
    await expect(fast.reconcile(ctxFor(fp), attempt(dispatched), p, preparedRef())).rejects.toMatchObject({ retryAt: new Date(dispatched.getTime() + 300_000) });
    expect(await fast.reconcile(ctxFor(fp, { now: new Date(dispatched.getTime() + 300_000) }), attempt(dispatched), p, preparedRef())).toMatchObject({ absent: true, reprepare: true });
  });
});

describe('instagram verify', () => {
  it('live with permalink; missing on 404 or "does not exist"', async () => {
    const fp = new FakePlatform();
    fp.on('GET', `${V}/179`, { json: { id: '179', permalink: 'https://www.instagram.com/p/x/' } });
    expect(await fast.verify!(ctxFor(fp), '179')).toEqual({ status: 'live', permalink: 'https://www.instagram.com/p/x/' });
    fp.on('GET', `${V}/179`, graphError(400, 100, 33, "Unsupported get request. Object with ID '179' does not exist"));
    expect(await fast.verify!(ctxFor(fp), '179')).toMatchObject({ status: 'missing' });
    fp.on('GET', `${V}/179`, { status: 404, text: 'not found' });
    expect(await fast.verify!(ctxFor(fp), '179')).toMatchObject({ status: 'missing' });
  });
});

describe('instagram logs', () => {
  it('never write the access token', async () => {
    const cap = captureLogger();
    const fp = new FakePlatform();
    fp.on('GET', `${V}/me/assigned_instagram_accounts`, assigned({ id: IG, username: 'acme' }));
    fp.on('GET', `${V}/${IG}`, { json: { id: IG, username: 'acme' } });
    fp.on('POST', `${V}/${IG}/media`, { json: { id: 'ctr-1' } });
    fp.on('GET', `${V}/ctr-1`, { json: { status_code: 'FINISHED' } });
    fp.on('POST', `${V}/${IG}/media_publish`, { status: 500, text: `{"error":{"message":"bad access_token=${TOKEN}"}}` });
    await instagramConnector.connect(testConnectCtx({ fp, log: cap.log }), { kind: 'token', accessToken: TOKEN, expiresAt: IN_30_DAYS });
    const prepared = await fast.prepare(ctxFor(fp, { log: cap.log }), part('image', [media(IMG_ID, 'image')]), settings({ postType: 'image' }), null);
    if (prepared.status !== 'prepared') throw new Error('expected prepared');
    const out = await fast.commit(ctxFor(fp, { log: cap.log }), part('image', [media(IMG_ID, 'image')]), settings({ postType: 'image' }), prepared.preparedRef, 'cc:p');
    expect(out.outcome).toBe('unknown');
    if (out.outcome === 'unknown') expect(out.excerpt ?? '').not.toContain(TOKEN);
    await instagramConnector.refresh(testRefreshCtx({ fp, connectorId: 'instagram', log: cap.log }), { kind: 'token', secret: { accessToken: TOKEN }, expiresAt: null, refreshAfter: null });
    expect(cap.lines.length).toBeGreaterThan(3);
    expect(cap.text()).not.toContain(TOKEN);
  });
});

describe('instagram location (spec §4a)', () => {
  const PLACE = { id: '104023452966123', name: 'Gateway of India', address: 'Mumbai, India' };

  it('sends location_id on image, reel and the carousel parent, never on carousel items', async () => {
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${IG}/media`, [{ json: { id: 'ctr-i' } }, { json: { id: 'ctr-r' } }, { json: { id: 'ctr-c1' } }, { json: { id: 'ctr-c2' } }, { json: { id: 'ctr-p' } }]);
    fp.on('GET', /\/v27\.0\/ctr-/, { json: { status_code: 'FINISHED' } });
    await fast.prepare(ctxFor(fp), part('image', [media(IMG_ID, 'image')]), settings({ postType: 'image', location: PLACE }), null);
    await fast.prepare(ctxFor(fp), part('reel', [media(VID_ID, 'video')]), settings({ postType: 'reel', location: PLACE }), null);
    await fast.prepare(ctxFor(fp), part('carousel', [media(IMG_ID, 'image'), media(IMG2_ID, 'image')]), settings({ postType: 'carousel', location: PLACE }), null);
    const forms = fp.callsTo('POST', `${V}/${IG}/media`).map((c) => Object.fromEntries(formOf(c)));
    expect(forms[0]).toMatchObject({ location_id: PLACE.id });
    expect(forms[1]).toMatchObject({ media_type: 'REELS', location_id: PLACE.id });
    expect(forms[2]?.location_id).toBeUndefined();
    expect(forms[3]?.location_id).toBeUndefined();
    expect(forms[4]).toMatchObject({ media_type: 'CAROUSEL', location_id: PLACE.id });
  });

  it('sends nothing new for a post without a location; adding one prepares a new container', async () => {
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${IG}/media`, { json: { id: 'ctr-1' } });
    fp.on('GET', `${V}/ctr-1`, { json: { status_code: 'FINISHED' } });
    const p = part('image', [media(IMG_ID, 'image')]);
    const plain = await fast.prepare(ctxFor(fp), p, settings({ postType: 'image' }), null);
    expect(Object.keys(Object.fromEntries(formOf(fp.callsTo('POST', `${V}/${IG}/media`)[0]!)))).not.toContain('location_id');
    if (plain.status !== 'prepared') throw new Error('expected prepared');
    const posts = fp.callsTo('POST', `${V}/${IG}/media`).length;
    const tagged = await fast.prepare(ctxFor(fp), p, settings({ postType: 'image', location: PLACE }), plain.preparedRef);
    expect(tagged.status).toBe('prepared');
    expect(fp.callsTo('POST', `${V}/${IG}/media`).length).toBe(posts + 1);
  });

  it('turns INVALID_LOCATION_ID into a validation failure on the location, before the post is due', async () => {
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${IG}/media`, graphError(400, 100, undefined, 'INSTAGRAM_PLATFORM_API__INVALID_LOCATION_ID', 'IGApiException'));
    const out = await fast.prepare(ctxFor(fp), part('image', [media(IMG_ID, 'image')]), settings({ postType: 'image', location: PLACE }), null);
    expect(out).toMatchObject({ status: 'failed', kind: 'validation', message: 'Instagram refused this location. Choose another place.', rule: 'location' });
  });

  it('refuses a location id that is not a number, or a place without a name', () => {
    expect(instagramSettingsSchema.safeParse({ postType: 'image', location: { id: 'gateway', name: 'Gateway' } }).success).toBe(false);
    expect(instagramSettingsSchema.safeParse({ postType: 'image', location: { id: '123', name: '' } }).success).toBe(false);
  });

  it('reads what the place box holds: text, an ID, a facebook.com link or an instagram.com location link', () => {
    expect(parsePlaceInput('Gateway of India')).toEqual({ kind: 'search', value: 'Gateway of India' });
    expect(parsePlaceInput('Houston, Texas')).toEqual({ kind: 'search', value: 'Houston, Texas' });
    expect(parsePlaceInput(' 104023452966123 ')).toEqual({ kind: 'id', value: '104023452966123', nameHint: null });
    expect(parsePlaceInput('https://www.facebook.com/profile.php?id=104023452966123')).toEqual({ kind: 'id', value: '104023452966123', nameHint: null });
    expect(parsePlaceInput('facebook.com/pages/Gateway-of-India/104023452966123')).toEqual({ kind: 'id', value: '104023452966123', nameHint: 'Gateway of India' });
    expect(parsePlaceInput('https://m.facebook.com/Gateway-of-India-104023452966123/')).toEqual({ kind: 'id', value: '104023452966123', nameHint: 'Gateway of India' });
    expect(parsePlaceInput('https://www.facebook.com/p/Gateway-of-India-100064123456789/')).toEqual({ kind: 'id', value: '100064123456789', nameHint: 'Gateway of India' });
    expect(parsePlaceInput('https://www.facebook.com/places/Things-to-do-in-Houston-Texas/115963528414384/')).toEqual({ kind: 'id', value: '115963528414384', nameHint: 'Houston Texas' });
    expect(parsePlaceInput('https://www.facebook.com/GatewayOfIndia')).toEqual({ kind: 'name', value: 'GatewayOfIndia' });
    // A number further along a Page's link is a post, not the Page.
    expect(parsePlaceInput('https://www.facebook.com/GatewayOfIndia/posts/1234567890123')).toEqual({ kind: 'name', value: 'GatewayOfIndia' });
    expect(parsePlaceInput('https://example.com/GatewayOfIndia')).toEqual({ kind: 'search', value: 'https://example.com/GatewayOfIndia' });
    // Instagram's own page of a place: its number, and its words as a name for the user to check.
    expect(parsePlaceInput('https://www.instagram.com/explore/locations/115963528414384/houston-texas/')).toEqual({ kind: 'id', value: '115963528414384', nameHint: 'Houston Texas' });
    expect(parsePlaceInput('instagram.com/explore/locations/213385402/gateway-of-india?igsh=abc123')).toEqual({ kind: 'id', value: '213385402', nameHint: 'Gateway of India' });
    expect(parsePlaceInput('https://www.instagram.com/explore/locations/104023452966123/')).toEqual({ kind: 'id', value: '104023452966123', nameHint: null });
    expect(parsePlaceInput('https://www.instagram.com/explore/locations/108101929211416/s%C3%A3o-paulo-brazil/')).toEqual({ kind: 'id', value: '108101929211416', nameHint: 'São Paulo Brazil' });
    // Links that cannot lead to a place say what to paste instead.
    expect(parsePlaceInput('https://www.instagram.com/p/C0abcdEFG/')).toMatchObject({ kind: 'unusable', reason: expect.stringContaining('explore/locations') });
    expect(parsePlaceInput('https://www.facebook.com/share/1AbCdEf/')).toMatchObject({ kind: 'unusable', reason: expect.stringContaining('share link') });
    expect(parsePlaceInput('https://www.facebook.com/groups/123456789')).toMatchObject({ kind: 'unusable', reason: expect.stringContaining('could not find a Page') });
  });

  describe('picking a place', () => {
    const HOUSTON = { id: '115963528414384', name: 'Houston, Texas', address: 'Texas, United States', checked: true, source: 'preset', nameIsGuess: false };
    const GATEWAY_USED = { id: '213385402', name: 'Gateway of India', address: 'Mumbai, India' };
    const search = (fp: FakePlatform, query: string, known: { id: string; name: string; address: string | null }[] = []) => instagramConnector.searchPlaces!(ctxFor(fp), { query, known });

    it('offers the Houston preset, then the places used before, without asking Meta', async () => {
      const fp = new FakePlatform();
      const out = await search(fp, '', [GATEWAY_USED, { id: '115963528414384', name: 'Houston TX', address: null }]);
      expect(out).toEqual({ items: [HOUSTON, { ...GATEWAY_USED, checked: false, source: 'recent', nameIsGuess: false }], note: null });
      expect(fp.calls).toHaveLength(0);
    });

    it('finds the preset by name at once; when Meta refuses the search that is a note, never an error', async () => {
      const fp = new FakePlatform();
      fp.on('GET', `${V}/pages/search`, graphError(400, 10, undefined, 'This endpoint requires the Page Public Metadata Access feature'));
      for (const q of ['Houston', 'houston, texas', 'Hou TX', 'HTX', 'Houston, Texas']) {
        expect(await search(fp, q), q).toEqual({ items: [HOUSTON], note: null });
      }
      expect(await search(fp, 'Dallas')).toEqual({ items: [], note: expect.stringContaining('copy its link') });
    });

    it('text: presets and places used before first, then Pages from Meta that have location data', async () => {
      const fp = new FakePlatform();
      fp.on('GET', `${V}/pages/search`, {
        json: {
          data: [
            { id: '1', name: 'Gateway of India', location: { city: 'Mumbai', country: 'India', latitude: 18.92 } },
            { id: '2', name: 'Gateway Fan Club' },
            { id: '3', name: 'Gateway Cafe', location: { street: '1 Apollo Bunder', city: 'Mumbai' } },
            { id: '213385402', name: 'Gateway Of India Mumbai', location: { city: 'Mumbai' } },
          ],
        },
      });
      const out = await search(fp, 'Gateway', [GATEWAY_USED]);
      expect(out).toEqual({
        items: [
          { ...GATEWAY_USED, checked: false, source: 'recent', nameIsGuess: false },
          { id: '1', name: 'Gateway of India', address: 'Mumbai, India', checked: true, source: 'search', nameIsGuess: false },
          { id: '3', name: 'Gateway Cafe', address: '1 Apollo Bunder, Mumbai', checked: true, source: 'search', nameIsGuess: false },
        ],
        note: null,
      });
      const call = fp.callsTo('GET', `${V}/pages/search`)[0]!;
      expect(call.url.searchParams.get('q')).toBe('Gateway');
      expect(call.url.searchParams.get('fields')).toBe('id,name,location,link');
    });

    it('search notes: Meta busy, a revoked token, unreadable results', async () => {
      const busy = new FakePlatform();
      busy.on('GET', `${V}/pages/search`, () => {
        throw transportError('ECONNRESET');
      });
      expect(await search(busy, 'Dallas')).toEqual({ items: [], note: expect.stringContaining('Try again in a moment') });
      const revoked = new FakePlatform();
      revoked.on('GET', `${V}/pages/search`, graphError(400, 190, 463, 'Session has expired.'));
      expect(await search(revoked, 'Dallas')).toEqual({ items: [], note: 'Instagram access expired or was revoked. Paste a new token.' });
      expect(await search(revoked, 'Houston')).toEqual({ items: [HOUSTON], note: null });
      const odd = new FakePlatform();
      odd.on('GET', `${V}/pages/search`, { json: { data: 'nope' } });
      expect(await search(odd, 'Dallas')).toEqual({ items: [], note: expect.stringContaining('unreadable') });
    });

    it('a pasted ID or link of a preset or a place used before keeps its name, and Meta is not asked', async () => {
      const fp = new FakePlatform();
      for (const q of ['115963528414384', 'https://www.instagram.com/explore/locations/115963528414384/houston-texas/', 'https://www.facebook.com/places/Things-to-do-in-Houston-Texas/115963528414384/']) {
        expect(await search(fp, q), q).toEqual({ items: [HOUSTON], note: null });
      }
      expect(await search(fp, 'https://www.instagram.com/explore/locations/213385402/gateway-of-india/', [GATEWAY_USED])).toEqual({
        items: [{ ...GATEWAY_USED, checked: false, source: 'recent', nameIsGuess: false }],
        note: null,
      });
      expect(fp.calls).toHaveLength(0);
    });

    it('a pasted Page: used when it has a location, refused when it has none', async () => {
      const fp = new FakePlatform();
      fp.on('GET', `${V}/104023452966123`, { json: { id: '104023452966123', name: 'Gateway of India', location: { city: 'Mumbai', country: 'India' } } });
      fp.on('GET', `${V}/SomeBrand`, { json: { id: '555', name: 'Some Brand' } });
      expect(await search(fp, 'https://www.facebook.com/profile.php?id=104023452966123')).toEqual({
        items: [{ id: '104023452966123', name: 'Gateway of India', address: 'Mumbai, India', checked: true, source: 'link', nameIsGuess: false }],
        note: null,
      });
      await expect(search(fp, 'facebook.com/SomeBrand')).rejects.toMatchObject({ kind: 'validation', field: 'location', userMessage: expect.stringContaining('has no location') });
    });

    it('a pasted ID Meta will not show is kept unchecked for the user to name; a Page username is not', async () => {
      const fp = new FakePlatform();
      fp.on('GET', `${V}/213385402`, graphError(400, 10, undefined, 'Requires Page Public Metadata Access'));
      fp.on('GET', `${V}/104023452966123`, graphError(400, 100, 33, "Unsupported get request. Object with ID '104023452966123' does not exist"));
      fp.on('GET', `${V}/GatewayOfIndia`, graphError(400, 10, undefined, 'Requires Page Public Metadata Access'));
      expect(await search(fp, 'https://www.instagram.com/explore/locations/213385402/gateway-of-india/')).toEqual({
        items: [{ id: '213385402', name: 'Gateway of India', address: null, checked: false, source: 'link', nameIsGuess: true }],
        note: null,
      });
      expect(await search(fp, '104023452966123')).toEqual({ items: [{ id: '104023452966123', name: '', address: null, checked: false, source: 'link', nameIsGuess: true }], note: null });
      await expect(search(fp, 'https://www.facebook.com/GatewayOfIndia')).rejects.toMatchObject({ kind: 'validation', userMessage: expect.stringContaining('Instagram location link') });
      // Meta not answering does not stop an ID either.
      const down = new FakePlatform();
      down.on('GET', `${V}/104023452966123`, { status: 500, text: 'oops' });
      expect(await search(down, '104023452966123')).toMatchObject({ items: [{ id: '104023452966123', checked: false, nameIsGuess: true }] });
      // A revoked token is still a revoked token.
      const revoked = new FakePlatform();
      revoked.on('GET', `${V}/104023452966123`, graphError(400, 190, 463, 'Session has expired.'));
      await expect(search(revoked, '104023452966123')).rejects.toMatchObject({ kind: 'auth_revoked' });
    });

    it('a link that cannot be a place says what to paste instead', async () => {
      const fp = new FakePlatform();
      expect(await search(fp, 'https://www.instagram.com/reel/C0abcdEFG/')).toEqual({ items: [], note: expect.stringContaining('explore/locations') });
      expect(fp.calls).toHaveLength(0);
    });

    it('never logs the search text', async () => {
      const cap = captureLogger();
      const fp = new FakePlatform();
      fp.on('GET', `${V}/pages/search`, { json: { data: [] } });
      await instagramConnector.searchPlaces!(ctxFor(fp, { log: cap.log }), { query: 'Secret Garden Cafe', known: [] });
      expect(cap.text()).not.toContain('Secret Garden');
    });
  });
});

describe('instagram audio on reels (spec §4b)', () => {
  const SONG = { id: '587784541076604', type: 'music' as const, title: 'Sunny Days', artist: 'The Examples' };

  it('sends audio_configuration on the reel container only, with both volumes', async () => {
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${IG}/media`, [{ json: { id: 'ctr-r' } }, { json: { id: 'ctr-i' } }]);
    fp.on('GET', /\/v27\.0\/ctr-/, { json: { status_code: 'FINISHED' } });
    await fast.prepare(ctxFor(fp), part('reel', [media(VID_ID, 'video')]), settings({ postType: 'reel', audio: { ...SONG, audioVolume: 80, videoVolume: 30 } }), null);
    // Left on an image post (the editor hides the box there): ignored.
    await fast.prepare(ctxFor(fp), part('image', [media(IMG_ID, 'image')]), settings({ postType: 'image', audio: { ...SONG, audioVolume: 100, videoVolume: 100 } }), null);
    const forms = fp.callsTo('POST', `${V}/${IG}/media`).map((c) => Object.fromEntries(formOf(c)));
    expect(forms[0]).toMatchObject({ media_type: 'REELS' });
    expect(JSON.parse(forms[0]?.audio_configuration ?? 'null')).toEqual({ audio_id: SONG.id, audio_volume: 80, video_volume: 30 });
    expect(forms[1]?.audio_configuration).toBeUndefined();
    expect(forms[0]?.audio_name).toBeUndefined();
  });

  it('volumes default to 100; a reel without audio is prepared as before; adding a track prepares a new container', async () => {
    expect(instagramSettingsSchema.parse({ postType: 'reel', audio: SONG }).audio).toEqual({ ...SONG, audioVolume: 100, videoVolume: 100 });
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${IG}/media`, [{ json: { id: 'ctr-1' } }, { json: { id: 'ctr-2' } }]);
    fp.on('GET', /\/v27\.0\/ctr-/, { json: { status_code: 'FINISHED' } });
    const p = part('reel', [media(VID_ID, 'video')]);
    const plain = await fast.prepare(ctxFor(fp), p, settings({ postType: 'reel' }), null);
    expect(Object.keys(Object.fromEntries(formOf(fp.callsTo('POST', `${V}/${IG}/media`)[0]!)))).not.toContain('audio_configuration');
    if (plain.status !== 'prepared') throw new Error('expected prepared');
    // Same settings again: the container is reused, no new POST.
    const again = await fast.prepare(ctxFor(fp), p, settings({ postType: 'reel' }), plain.preparedRef);
    expect(again.status).toBe('prepared');
    expect(fp.callsTo('POST', `${V}/${IG}/media`).length).toBe(1);
    const withSong = await fast.prepare(ctxFor(fp), p, instagramSettingsSchema.parse({ postType: 'reel', audio: SONG }), plain.preparedRef);
    expect(withSong.status).toBe('prepared');
    expect(fp.callsTo('POST', `${V}/${IG}/media`).length).toBe(2);
  });

  it('refuses a bad audio id, an empty title, an unknown type or a volume outside 1 to 100', () => {
    const ok = { postType: 'reel', audio: SONG };
    expect(instagramSettingsSchema.safeParse(ok).success).toBe(true);
    expect(instagramSettingsSchema.safeParse({ ...ok, audio: { ...SONG, id: 'a b' } }).success).toBe(false);
    expect(instagramSettingsSchema.safeParse({ ...ok, audio: { ...SONG, title: ' ' } }).success).toBe(false);
    expect(instagramSettingsSchema.safeParse({ ...ok, audio: { ...SONG, audioVolume: 0 } }).success).toBe(false);
    expect(instagramSettingsSchema.safeParse({ ...ok, audio: { ...SONG, videoVolume: 101 } }).success).toBe(false);
    expect(instagramSettingsSchema.safeParse({ ...ok, audio: { ...SONG, videoVolume: 50.5 } }).success).toBe(false);
    expect(instagramSettingsSchema.safeParse({ ...ok, audio: { ...SONG, type: 'sfx' } }).success).toBe(false);
  });

  describe('searching tracks', () => {
    const search = (fp: FakePlatform, type: 'music' | 'original_sound', query: string, log?: ReturnType<typeof captureLogger>['log']) =>
      instagramConnector.searchAudio!(ctxFor(fp, log ? { log } : {}), { type, query });

    it('music: trending without a query, then a search; reads the fields Meta documents', async () => {
      const fp = new FakePlatform();
      // Meta's sample answer: the list is under "audio", not Graph's usual "data".
      fp.on('GET', `${V}/ig_audio`, {
        json: {
          audio: [
            {
              audio_id: '587784541076604',
              title: 'Sunny Days',
              display_artist: 'The Examples',
              duration_in_ms: 83_400,
              audio_type: 'music',
              cover_artwork_thumbnail_uri: 'https://scontent.example.fbcdn.net/cover.jpg',
              download_url: 'https://audio.example.fbcdn.net/preview.m4a',
              is_ads_eligible: true,
            },
            { audio_id: 1234, title: 'Night Drive', display_artist: null, duration_in_ms: null, cover_artwork_thumbnail_url: 'http://insecure.example/cover.jpg', download_url: null },
            { audio_id: '587784541076604', title: 'Sunny Days (again)' },
            { audio_id: '999', title: '' },
            { title: 'No id' },
          ],
        },
      });
      const trending = await search(fp, 'music', '');
      expect(trending).toEqual({
        items: [
          {
            id: '587784541076604',
            type: 'music',
            title: 'Sunny Days',
            artist: 'The Examples',
            username: null,
            durationMs: 83_400,
            coverUrl: 'https://scontent.example.fbcdn.net/cover.jpg',
            previewUrl: 'https://audio.example.fbcdn.net/preview.m4a',
          },
          { id: '1234', type: 'music', title: 'Night Drive', artist: null, username: null, durationMs: null, coverUrl: null, previewUrl: null },
        ],
        note: null,
      });
      await search(fp, 'music', '  sunny  ');
      const [first, second] = fp.callsTo('GET', `${V}/ig_audio`);
      expect(first?.url.searchParams.get('audio_type')).toBe('music');
      expect(first?.url.searchParams.get('user_id')).toBe(IG);
      expect(first?.url.searchParams.has('search_query')).toBe(false);
      expect(second?.url.searchParams.get('search_query')).toBe('sunny');
    });

    it('original sounds: the account instead of an artist, its picture as the cover', async () => {
      const fp = new FakePlatform();
      fp.on('GET', `${V}/ig_audio`, {
        json: { audio: [{ audio_id: '42', title: 'Original audio', audio_type: 'original_sound', ig_username: '@cloudy.demo', profile_picture_url: 'https://pic.example.cdninstagram.com/p.jpg', duration_in_ms: 15_000 }] },
      });
      expect(await search(fp, 'original_sound', 'demo')).toEqual({
        items: [{ id: '42', type: 'original_sound', title: 'Original audio', artist: null, username: 'cloudy.demo', durationMs: 15_000, coverUrl: 'https://pic.example.cdninstagram.com/p.jpg', previewUrl: null }],
        note: null,
      });
      expect(fp.callsTo('GET', `${V}/ig_audio`)[0]?.url.searchParams.get('audio_type')).toBe('original_sound');
    });

    it('notes, never errors: Meta busy, a revoked token, a refusal, an unreadable list', async () => {
      const busy = new FakePlatform();
      busy.on('GET', `${V}/ig_audio`, () => {
        throw transportError('ECONNRESET');
      });
      expect(await search(busy, 'music', '')).toEqual({ items: [], note: expect.stringContaining('Try again in a moment') });
      const revoked = new FakePlatform();
      revoked.on('GET', `${V}/ig_audio`, graphError(400, 190, 463, 'Session has expired.'));
      expect(await search(revoked, 'music', 'sunny')).toEqual({ items: [], note: 'Instagram access expired or was revoked. Paste a new token.' });
      const refused = new FakePlatform();
      refused.on('GET', `${V}/ig_audio`, graphError(400, 10, undefined, 'Application does not have permission for this action'));
      expect(await search(refused, 'music', 'sunny')).toEqual({ items: [], note: expect.stringContaining('Instagram did not allow an audio search for this account') });
      const odd = new FakePlatform();
      odd.on('GET', `${V}/ig_audio`, { json: { data: 'nope' } });
      expect(await search(odd, 'music', 'sunny')).toEqual({ items: [], note: expect.stringContaining('unreadable') });
    });

    it("reads Meta's documented answer and the other list shapes, whatever the content type", async () => {
      const track = { audio_id: '587784541076604', title: 'Sunny Days', display_artist: 'The Examples', duration_in_ms: 153_760, audio_type: 'music' };
      const want = { items: [expect.objectContaining({ id: '587784541076604', title: 'Sunny Days', artist: 'The Examples', durationMs: 153_760 })], note: null };
      for (const reply of [
        { json: { audio: [track] } },
        { json: { data: [track] } },
        { json: [track] },
        // Graph sometimes labels JSON as text/javascript: the body is still read as JSON.
        { text: JSON.stringify({ audio: [track] }), headers: { 'content-type': 'text/javascript; charset=UTF-8' } },
      ]) {
        const fp = new FakePlatform();
        fp.on('GET', `${V}/ig_audio`, reply);
        expect(await search(fp, 'music', 'sunny'), JSON.stringify(reply).slice(0, 60)).toEqual(want);
      }
      for (const empty of [{ audio: [] }, {}]) {
        const fp = new FakePlatform();
        fp.on('GET', `${V}/ig_audio`, { json: empty });
        expect(await search(fp, 'music', 'zzzz')).toEqual({ items: [], note: null });
      }
    });

    it('an unreadable answer logs only its outline: no titles, search text or token', async () => {
      const cap = captureLogger();
      const fp = new FakePlatform();
      fp.on('GET', `${V}/ig_audio`, { json: { tracks: [{ title: 'Secret Title' }], paging: { next: `https://graph.facebook.com/x?access_token=${TOKEN}` } } });
      expect(await search(fp, 'music', 'secret-song-name', cap.log)).toEqual({ items: [], note: expect.stringContaining('unreadable') });
      const text = cap.text();
      expect(text).toContain('instagram audio list unreadable');
      expect(text).toContain('{tracks:array,paging:object}');
      for (const secret of ['Secret Title', 'secret-song-name', TOKEN]) expect(text).not.toContain(secret);
      const garbled = new FakePlatform();
      garbled.on('GET', `${V}/ig_audio`, { text: 'not json', headers: { 'content-type': 'text/html' } });
      expect(await search(garbled, 'music', 'sunny', cap.log)).toEqual({ items: [], note: expect.stringContaining('unreadable') });
      expect(cap.text()).toContain('no JSON body');
    });

    it('never logs the search text or the token', async () => {
      const cap = captureLogger();
      const fp = new FakePlatform();
      fp.on('GET', `${V}/ig_audio`, { json: { audio: [] } });
      await search(fp, 'music', 'secret-song-name', cap.log);
      expect(fp.calls).toHaveLength(1);
      const text = cap.text();
      expect(text).not.toContain('secret-song-name');
      expect(text).not.toContain(TOKEN);
    });
  });
});
