/**
 * Facebook connector contract tests (connectors.md §6, platforms/facebook.md v1) against a fake
 * Graph API behind the shared HTTP client's injectable fetch. Error fixtures follow the Graph error
 * shape `{ error: { message, type, code, error_subcode, fbtrace_id } }` from Meta's guide.
 */
import { describe, expect, it } from 'vitest';
import { FACEBOOK_LIMITS, facebookSettingsSchema, type FacebookSettings, type MediaProbe } from '@cloudclipp/shared';
import { evaluateAssetForPostType } from '@cloudclipp/shared/media-extra/rules';
import { captureLogger, FakeMedia, FakePlatform, formOf, testConnectCtx, testCtx, testRefreshCtx, transportError, type FakeReply, type RecordedCall } from '../../../test/connectors/fake-platform';
import { matchErrorTable } from '../error-table';
import { AccountChoiceNeeded, validateManifest, type AttemptInput, type PartInput, type PartMedia, type PreparedRef } from '../sdk';
import { classifyFacebookError, errorTable, isMissingObject } from './errors';
import { createFacebookConnector, facebookConnector, FACEBOOK_TEXT, fullPermalink } from './index';

const PAGE = '102030405060708';
const PAGE2 = '908070605040302';
const USER_TOKEN = 'EAAG-long-lived-user-token-0123456789';
const PAGE_TOKEN = 'EAAG-page-token-for-the-page-0123456789';
const PAGE2_TOKEN = 'EAAG-page-token-for-page-two-0123456789';
const V = '/v27.0';
const NOW = new Date('2026-11-27T12:00:00.000Z');
const IMG_ID = '11111111-1111-4111-8111-111111111111';
const VID_ID = '33333333-3333-4333-8333-333333333333';
const VIDEO = '1234567890123';

const fast = createFacebookConnector({ sleep: async () => undefined, pollIntervalMs: 15_000, maxUploadWaitMs: 60_000 });

function graphError(status: number, code: number | undefined, subcode?: number, message = 'An error occurred', type = 'OAuthException'): FakeReply {
  return { status, json: { error: { message, type, ...(code !== undefined ? { code } : {}), ...(subcode !== undefined ? { error_subcode: subcode } : {}), fbtrace_id: 'AbCdEf123' } } };
}

const imageProbe: MediaProbe = { kind: 'image', format: 'jpeg', width: 1080, height: 1350, orientation: 1, bytes: 400_000 };
const videoProbe: MediaProbe = {
  kind: 'video', container: 'mp4', formatName: 'mov,mp4', durationSec: 45, bytes: 30_000_000, bitrate: 5_000_000, width: 1080, height: 1920, rotation: 0, fps: 30,
  videoCodec: 'h264', videoCodecName: 'h264', videoProfile: 'High', pixFmt: 'yuv420p', colorTransfer: null, colorPrimaries: null, hdr: false, videoBitrate: 4_800_000,
  audio: { codec: 'aac', codecName: 'aac', sampleRate: 48_000, channels: 2, bitrate: 128_000 },
};

function media(assetId: string, kind: 'image' | 'video', extra: Partial<PartMedia> = {}): PartMedia {
  return { assetId, renditionId: null, kind, mime: kind === 'image' ? 'image/jpeg' : 'video/mp4', bytes: kind === 'image' ? 400_000 : 30_000_000, probe: kind === 'image' ? imageProbe : videoProbe, altText: null, coverMs: null, ...extra };
}

function part(postTypeId: string, items: PartMedia[], text = 'this clip is unreal 💀 #gaming'): PartInput {
  return { id: '44444444-4444-4444-8444-444444444444', deliveryId: '55555555-5555-4555-8555-555555555555', seq: 1, kind: 'root', text, postTypeId, media: items, parentPlatformId: null, dueAt: new Date(NOW.getTime() + 3600_000) };
}

function settings(s: Partial<FacebookSettings> & { postType: FacebookSettings['postType'] }): FacebookSettings {
  return facebookSettingsSchema.parse(s);
}

function attempt(dispatchedAt: Date, claimed: string[] = []): AttemptInput {
  return { id: '66666666-6666-4666-8666-666666666666', attemptNo: 1, idemKey: 'cc:part', outcome: 'unknown', dispatchedAt, deadlineAt: new Date(dispatchedAt.getTime() + 30_000), platformId: null, claimedPlatformIds: claimed };
}

function ctxFor(fp: FakePlatform, o: { now?: Date; log?: ReturnType<typeof captureLogger>['log']; mediaPublicUrl?: string | undefined } = {}) {
  const now = o.now ?? NOW;
  return testCtx({
    fp,
    connectorId: 'facebook',
    externalId: PAGE,
    token: PAGE_TOKEN,
    now: () => now,
    media: new FakeMedia(),
    ...(o.log ? { log: o.log } : {}),
    config: { mediaPublicUrl: 'mediaPublicUrl' in o ? o.mediaPublicUrl : 'https://media.example.test' },
  });
}

function accounts(...pages: { id: string; name: string; access_token?: string; tasks?: string[] }[]): FakeReply {
  return { json: { data: pages, paging: { cursors: { before: 'a', after: 'b' } } } };
}

function status(s: Record<string, unknown>): FakeReply {
  return { json: { id: VIDEO, status: s } };
}

const UPLOADED = { video_status: 'upload_complete', uploading_phase: { status: 'completed' }, processing_phase: { status: 'not_started' }, publishing_phase: { status: 'not_started' } };

function reelRef(over: Partial<Record<string, string>> = {}): PreparedRef {
  return { v: 1, kind: 'facebook_reel', pageId: PAGE, videoId: VIDEO, createdAt: new Date(NOW.getTime() - 60_000).toISOString(), fingerprint: 'x', ...over };
}

function phase(call: RecordedCall | undefined): string | null {
  return call ? formOf(call).get('upload_phase') : null;
}

describe('facebook manifest', () => {
  it('validates and matches platforms/facebook.md §4-5', () => {
    const m = facebookConnector.manifest;
    expect(validateManifest(m)).toEqual({ ok: true });
    expect(m.id).toBe('facebook');
    expect(m.connect).toBe('token_paste');
    expect(m.appCredential).toBe('none');
    expect(m.idempotency).toBe('container');
    expect(m.secondaryIdempotency).toBe('lookup');
    expect(m.postTypes.map((t) => t.id)).toEqual(['text', 'image', 'reel']);
    expect(m.text.maxChars).toBe(2200);
    expect(m.mediaRules.image?.image).toMatchObject({ formats: ['jpeg', 'png', 'gif'], maxBytes: 10 * 1024 * 1024 });
    expect(m.mediaRules.reel?.video).toMatchObject({ minDurationSec: 3, maxDurationSec: 90, maxFps: 60, videoCodecs: ['h264', 'hevc'] });
    expect(m.prepareLeadSeconds({ postTypeId: 'reel', media: [], nativeSchedule: false })).toBe(1200);
    expect(m.prepareLeadSeconds({ postTypeId: 'text', media: [], nativeSchedule: false })).toBe(0);
    expect(m.rate[0]).toMatchObject({ scope: 'channel', op: 'publish', kind: 'rolling', capacity: 30, windowSeconds: 86_400 });
    expect(m.scopes).toEqual(['pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'pages_read_user_content']);
    expect(m.capabilities.nativeSchedule).toBe(false);
    expect(m.token.refresh).toBe('none');
    expect(facebookConnector.needsPublicMediaUrl('reel')).toBe(true);
    expect(facebookConnector.needsPublicMediaUrl('image')).toBe(true);
    expect(facebookConnector.needsPublicMediaUrl('text')).toBe(false);
  });

  it('pre-flight: a 1080 × 1920 clip of 45 s passes; too long, too slow, too small or too wide is blocking', () => {
    const ok = evaluateAssetForPostType('facebook', 'reel', { kind: 'video', bytes: 30_000_000, probe: videoProbe });
    expect(ok.filter((r) => r.status !== 'pass')).toEqual([]);
    const statusOf = (probe: MediaProbe) => evaluateAssetForPostType('facebook', 'reel', { kind: 'video', bytes: 30_000_000, probe }).filter((r) => r.status === 'blocking').map((r) => r.rule);
    expect(statusOf({ ...videoProbe, durationSec: 100 })).toContain('video.duration.max');
    expect(statusOf({ ...videoProbe, fps: 15 })).toContain('video.fps.min');
    expect(statusOf({ ...videoProbe, width: 360, height: 640 })).toContain('video.resolution.min');
    expect(statusOf({ ...videoProbe, width: 1920, height: 480 })).toContain('video.aspect.range');
    // A rotated landscape-coded file that displays vertically is fine.
    expect(statusOf({ ...videoProbe, width: 1920, height: 1080, rotation: 90 })).toEqual([]);
  });
});

describe('facebook error table', () => {
  const fixtures: { name: string; reply: FakeReply; kind: string; field?: string; rule?: string }[] = [
    { name: 'lost page role 190/492', reply: graphError(400, 190, 492, 'User does not have an appropriate role on the Page'), kind: 'auth_revoked' },
    { name: 'password changed 190/460', reply: graphError(400, 190, 460, 'The session has been invalidated'), kind: 'auth_revoked' },
    { name: '401 OAuthException', reply: graphError(401, 102, undefined, 'Session key invalid.'), kind: 'auth_revoked' },
    { name: 'policy block 368', reply: graphError(400, 368, undefined, 'Temporarily blocked'), kind: 'policy_blocked' },
    { name: 'duplicate 506', reply: graphError(400, 506, undefined, 'Duplicate status message'), kind: 'validation', field: 'text' },
    { name: 'app rate limit 4', reply: graphError(400, 4, undefined, 'Application request limit reached'), kind: 'rate_limited' },
    { name: 'page rate limit 80001', reply: graphError(400, 80001, undefined, 'There have been too many calls to this Page account.'), kind: 'rate_limited' },
    { name: '429 without code', reply: { status: 429, json: { error: { message: 'Too many requests', type: 'OAuthException' } } }, kind: 'rate_limited' },
    { name: 'permission 10', reply: graphError(403, 10, undefined, 'Application does not have permission for this action'), kind: 'permission_missing' },
    { name: 'permission 200', reply: graphError(403, 200, undefined, 'Requires pages_manage_posts permission'), kind: 'permission_missing' },
    { name: 'reel aspect 1363040', reply: graphError(400, 1363040, undefined, 'Aspect ratio unsupported'), kind: 'media_rejected', rule: 'video.aspect.range' },
    { name: 'reel resolution 1363127', reply: graphError(400, 1363127), kind: 'media_rejected', rule: 'video.resolution.min' },
    { name: 'reel duration 1363128', reply: graphError(400, 1363128), kind: 'media_rejected', rule: 'video.duration' },
    { name: 'reel fps 1363129', reply: graphError(400, 1363129), kind: 'media_rejected', rule: 'video.fps' },
    { name: 'reel aspect as sub-code', reply: graphError(400, 100, 1363040), kind: 'media_rejected', rule: 'video.aspect.range' },
    { name: 'reel resolution as sub-code', reply: graphError(400, 100, 1363127), kind: 'media_rejected', rule: 'video.resolution.min' },
    { name: 'reel duration as sub-code', reply: graphError(400, 100, 1363128), kind: 'media_rejected', rule: 'video.duration' },
    { name: 'reel fps as sub-code', reply: graphError(400, 100, 1363129), kind: 'media_rejected', rule: 'video.fps' },
    { name: 'upload problem 6000', reply: graphError(400, 6000, undefined, 'There was a problem uploading your video file.'), kind: 'media_rejected', rule: 'video.upload' },
    { name: 'invalid parameter 100', reply: graphError(400, 100, undefined, '(#100) Missing parameter'), kind: 'validation' },
    { name: 'unknown error 1', reply: graphError(500, 1, undefined, 'An unknown error occurred'), kind: 'transient' },
    { name: '503 without body', reply: { status: 503, text: 'Service Unavailable' }, kind: 'transient' },
  ];

  it('maps every documented error shape and exercises every row', () => {
    const hit = new Set<object>();
    for (const f of fixtures) {
      const c = classifyFacebookError({ status: f.reply.status ?? 200, json: f.reply.json, retryAfter: null }, NOW);
      expect(c.row.kind, f.name).toBe(f.kind);
      if (f.field) expect(c.row.field, f.name).toBe(f.field);
      if (f.rule) expect(c.row.rule, f.name).toBe(f.rule);
      const row = matchErrorTable(errorTable, c.facts);
      if (row) hit.add(row);
    }
    expect(errorTable.filter((r) => !hit.has(r)).map((r) => JSON.stringify(r.match))).toEqual([]);
  });

  it('says why: the Page role, the retry time, and an unmapped 4xx with its raw code', () => {
    const role = classifyFacebookError({ status: 400, json: graphError(400, 190, 492).json, retryAfter: null }, NOW);
    expect(role.row.userMessage).toMatch(/no longer has a role on this Page/);
    expect(role.platformCode).toBe('190/492');
    const later = new Date(NOW.getTime() + 120_000);
    expect(classifyFacebookError({ status: 400, json: graphError(400, 4).json, retryAfter: later }, NOW).retryAt).toEqual(later);
    expect(classifyFacebookError({ status: 400, json: graphError(400, 32).json, retryAfter: null }, NOW).retryAt).toEqual(new Date(NOW.getTime() + 15 * 60_000));
    const c = classifyFacebookError({ status: 400, json: graphError(400, 12345, 999).json, retryAfter: null }, NOW);
    expect(c.mapped).toBe(false);
    expect(c.row.userMessage).toMatch(/400\/12345\/999/);
  });

  it('recognises a missing object', () => {
    expect(isMissingObject({ status: 404, json: undefined })).toBe(true);
    expect(isMissingObject({ status: 400, json: graphError(400, 100, 33, "Unsupported get request. Object with ID '1' does not exist").json })).toBe(true);
    expect(isMissingObject({ status: 400, json: graphError(400, 190).json })).toBe(false);
  });
});

describe('facebook connect (platforms/facebook.md §2)', () => {
  function connectFp(o: { accounts?: FakeReply; debug?: FakeReply; picture?: FakeReply } = {}): FakePlatform {
    const fp = new FakePlatform();
    fp.on('GET', `${V}/me/accounts`, o.accounts ?? accounts({ id: PAGE, name: 'Gigaholics', access_token: PAGE_TOKEN, tasks: ['ANALYZE', 'ADVERTISE', 'MODERATE', 'CREATE_CONTENT', 'MANAGE'] }));
    fp.on('GET', `${V}/debug_token`, o.debug ?? { json: { data: { is_valid: true, expires_at: 0, type: 'PAGE' } } });
    fp.on('GET', new RegExp(`^${V}/\\d+/picture$`), o.picture ?? { json: { data: { url: 'https://scontent.example/p.jpg', is_silhouette: false } } });
    return fp;
  }

  it('lists the Pages, keeps only the Page token, and reads that it never expires', async () => {
    const fp = connectFp();
    const { log, lines } = captureLogger();
    const r = await facebookConnector.connect(testConnectCtx({ fp, now: () => NOW, log }), { kind: 'token', accessToken: `  ${USER_TOKEN} ` });
    expect(r).toMatchObject({ externalId: PAGE, displayName: 'Gigaholics', handle: null, avatarUrl: 'https://scontent.example/p.jpg', settings: { pageName: 'Gigaholics' }, info: { pageName: 'Gigaholics', expiryKnown: true } });
    expect(r.credential?.secret.accessToken).toBe(PAGE_TOKEN);
    expect(r.credential?.expiresAt).toBeNull();
    const list = fp.callsTo('GET', `${V}/me/accounts`)[0];
    expect(list?.url.origin).toBe('https://graph.facebook.com');
    expect(list?.url.searchParams.get('fields')).toBe('id,name,access_token,tasks');
    expect(list?.url.searchParams.get('access_token')).toBe(USER_TOKEN);
    const debug = fp.callsTo('GET', `${V}/debug_token`)[0];
    expect(debug?.url.searchParams.get('input_token')).toBe(PAGE_TOKEN);
    expect(fp.callsTo('GET', `${V}/${PAGE}/picture`)[0]?.url.searchParams.get('access_token')).toBe(PAGE_TOKEN);
    // Neither token is ever logged.
    expect(lines.join('\n')).not.toContain(USER_TOKEN);
    expect(lines.join('\n')).not.toContain(PAGE_TOKEN);
  });

  it('asks which Page when the token covers several, and connects the one picked', async () => {
    const two = accounts({ id: PAGE, name: 'Gigaholics', access_token: PAGE_TOKEN, tasks: ['CREATE_CONTENT'] }, { id: PAGE2, name: 'Clips HQ', access_token: PAGE2_TOKEN, tasks: ['CREATE_CONTENT'] });
    const fp = connectFp({ accounts: two });
    const err = await facebookConnector.connect(testConnectCtx({ fp, now: () => NOW }), { kind: 'token', accessToken: USER_TOKEN }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AccountChoiceNeeded);
    expect((err as AccountChoiceNeeded).accounts).toEqual([
      { id: PAGE, name: 'Gigaholics' },
      { id: PAGE2, name: 'Clips HQ' },
    ]);
    expect(JSON.stringify((err as AccountChoiceNeeded).accounts)).not.toContain('EAAG');
    const r = await facebookConnector.connect(testConnectCtx({ fp, now: () => NOW }), { kind: 'token', accessToken: USER_TOKEN, accountId: PAGE2 });
    expect(r).toMatchObject({ externalId: PAGE2, displayName: 'Clips HQ' });
    expect(r.credential?.secret.accessToken).toBe(PAGE2_TOKEN);
    await expect(facebookConnector.connect(testConnectCtx({ fp, now: () => NOW }), { kind: 'token', accessToken: USER_TOKEN, accountId: '1111' })).rejects.toMatchObject({ kind: 'validation', userMessage: FACEBOOK_TEXT.notThatPage });
  });

  it('refuses a token with no Page, or only Pages it cannot post to', async () => {
    await expect(facebookConnector.connect(testConnectCtx({ fp: connectFp({ accounts: accounts() }) }), { kind: 'token', accessToken: USER_TOKEN })).rejects.toMatchObject({ kind: 'validation', userMessage: FACEBOOK_TEXT.noPage });
    const analyst = accounts({ id: PAGE, name: 'Gigaholics', access_token: PAGE_TOKEN, tasks: ['ANALYZE'] });
    await expect(facebookConnector.connect(testConnectCtx({ fp: connectFp({ accounts: analyst }) }), { kind: 'token', accessToken: USER_TOKEN })).rejects.toMatchObject({ kind: 'validation', userMessage: FACEBOOK_TEXT.cannotPost });
    const noToken = accounts({ id: PAGE, name: 'Gigaholics', tasks: ['CREATE_CONTENT'] });
    await expect(facebookConnector.connect(testConnectCtx({ fp: connectFp({ accounts: noToken }) }), { kind: 'token', accessToken: USER_TOKEN })).rejects.toMatchObject({ kind: 'validation', userMessage: FACEBOOK_TEXT.noPageToken });
  });

  it('refuses a short-lived token, and records an unknown expiry when Meta does not say', async () => {
    const soon = { json: { data: { is_valid: true, expires_at: Math.floor(NOW.getTime() / 1000) + 3600 } } };
    await expect(facebookConnector.connect(testConnectCtx({ fp: connectFp({ debug: soon }), now: () => NOW }), { kind: 'token', accessToken: USER_TOKEN })).rejects.toMatchObject({ kind: 'validation', userMessage: FACEBOOK_TEXT.shortLived });
    const inSixtyDays = Math.floor(NOW.getTime() / 1000) + 60 * 86_400;
    const dated = await facebookConnector.connect(testConnectCtx({ fp: connectFp({ debug: { json: { data: { expires_at: inSixtyDays } } } }), now: () => NOW }), { kind: 'token', accessToken: USER_TOKEN });
    expect(dated.credential?.expiresAt).toEqual(new Date(inSixtyDays * 1000));
    const unknown = await facebookConnector.connect(testConnectCtx({ fp: connectFp({ debug: graphError(400, 100, undefined, 'Invalid OAuth access token'), picture: graphError(400, 100) }), now: () => NOW }), { kind: 'token', accessToken: USER_TOKEN });
    expect(unknown.credential?.expiresAt).toBeNull();
    expect(unknown.info).toMatchObject({ expiryKnown: false });
    expect(unknown.avatarUrl).toBeNull();
  });

  it('takes a pasted Page token: /me/accounts is refused, /me is the Page', async () => {
    const fp = connectFp({ accounts: graphError(400, 100, undefined, '(#100) Tried accessing nonexisting field (accounts) on node type (Page)') });
    fp.on('GET', `${V}/me`, { json: { id: PAGE, name: 'Gigaholics', category: 'Gaming Video Creator' } });
    const r = await facebookConnector.connect(testConnectCtx({ fp, now: () => NOW }), { kind: 'token', accessToken: PAGE_TOKEN });
    expect(r).toMatchObject({ externalId: PAGE, displayName: 'Gigaholics' });
    expect(r.credential?.secret.accessToken).toBe(PAGE_TOKEN);
    expect(fp.callsTo('GET', `${V}/me`)[0]?.url.searchParams.get('fields')).toBe('id,name,category');
  });

  it('reports revoked tokens and missing permissions', async () => {
    await expect(facebookConnector.connect(testConnectCtx({ fp: connectFp({ accounts: graphError(400, 190, 463, 'Session has expired') }) }), { kind: 'token', accessToken: USER_TOKEN })).rejects.toMatchObject({ kind: 'auth_revoked' });
    await expect(facebookConnector.connect(testConnectCtx({ fp: connectFp({ accounts: graphError(403, 200, undefined, 'Requires pages_show_list') }) }), { kind: 'token', accessToken: USER_TOKEN })).rejects.toMatchObject({ kind: 'permission_missing' });
  });

  it('refresh renews nothing: a valid token comes back, an expired one needs a new paste', async () => {
    const fp = new FakePlatform();
    const valid = { kind: 'token' as const, secret: { accessToken: PAGE_TOKEN }, expiresAt: null, refreshAfter: new Date(NOW.getTime() - 1) };
    expect((await facebookConnector.refresh(testRefreshCtx({ fp, connectorId: 'facebook', now: () => NOW }), valid)).credential).toEqual({ ...valid, refreshAfter: null });
    await expect(facebookConnector.refresh(testRefreshCtx({ fp, connectorId: 'facebook', now: () => NOW }), { ...valid, expiresAt: new Date(NOW.getTime() - 1) })).rejects.toMatchObject({ kind: 'auth_revoked' });
    expect(fp.calls).toHaveLength(0);
  });
});

describe('facebook probe and validate', () => {
  it('probes the Page', async () => {
    const fp = new FakePlatform();
    fp.on('GET', `${V}/${PAGE}`, { json: { id: PAGE, name: 'Gigaholics' } });
    expect(await facebookConnector.probe(ctxFor(fp))).toEqual({ health: 'healthy' });
    fp.on('GET', `${V}/${PAGE}`, graphError(400, 190, 460));
    expect(await facebookConnector.probe(ctxFor(fp))).toMatchObject({ health: 'needs_reconnect' });
    fp.on('GET', `${V}/${PAGE}`, { status: 500, json: { error: { code: 2, message: 'Service temporarily unavailable' } } });
    expect(await facebookConnector.probe(ctxFor(fp))).toMatchObject({ health: 'degraded' });
  });

  it('checks the post type, media and text', () => {
    const asset = (kind: 'image' | 'video') => ({ assetId: kind === 'image' ? IMG_ID : VID_ID, kind, mime: '', bytes: 1, probe: kind === 'image' ? imageProbe : videoProbe });
    expect(facebookConnector.validate(part('reel', [media(VID_ID, 'video')]), settings({ postType: 'reel' }), [asset('video')])).toEqual([]);
    expect(facebookConnector.validate(part('text', []), settings({ postType: 'text' }), [])).toEqual([]);
    const rules = (p: PartInput, s: FacebookSettings, a: ReturnType<typeof asset>[]) => facebookConnector.validate(p, s, a).map((r) => r.rule);
    expect(rules(part('text', [], '   '), settings({ postType: 'text' }), [])).toEqual(['text.required']);
    expect(rules(part('image', []), settings({ postType: 'image' }), [])).toEqual(['media.count']);
    expect(rules(part('image', [media(VID_ID, 'video')]), settings({ postType: 'image' }), [asset('video')])).toEqual(['media.kind']);
    expect(rules(part('reel', [media(VID_ID, 'video')]), settings({ postType: 'text' }), [asset('video')])).toContain('post_type.mismatch');
    expect(rules(part('text', [], 'x'.repeat(FACEBOOK_LIMITS.textMaxChars + 1)), settings({ postType: 'text' }), [])).toEqual(['text.max']);
    expect(rules(part('story', []), settings({ postType: 'text' }), [])).toEqual(['post_type']);
  });
});

describe('facebook text and photo posts', () => {
  it('prepares nothing and posts text at commit time with a documented permalink', async () => {
    const fp = new FakePlatform();
    const prep = await facebookConnector.prepare(ctxFor(fp), part('text', []), settings({ postType: 'text' }), null);
    expect(prep).toMatchObject({ status: 'prepared', preparedRef: { kind: 'facebook_post', pageId: PAGE, postType: 'text' } });
    expect(fp.calls).toHaveLength(0);
    fp.on('POST', `${V}/${PAGE}/feed`, { json: { id: `${PAGE}_987654321` } });
    const out = await facebookConnector.commit(ctxFor(fp), part('text', []), settings({ postType: 'text' }), prep.status === 'prepared' ? prep.preparedRef : null, 'cc:x');
    expect(out).toEqual({ outcome: 'accepted', platformId: `${PAGE}_987654321`, permalink: `https://www.facebook.com/${PAGE}_987654321` });
    const form = formOf(fp.callsTo('POST', `${V}/${PAGE}/feed`)[0] as RecordedCall);
    expect(form.get('message')).toBe('this clip is unreal 💀 #gaming');
    expect(form.get('access_token')).toBe(PAGE_TOKEN);
  });

  it('posts a photo from the signed link with its caption and alt text; the post id is the platform id', async () => {
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${PAGE}/photos`, { json: { id: '555000111', post_id: `${PAGE}_222333444` } });
    const out = await facebookConnector.commit(ctxFor(fp), part('image', [media(IMG_ID, 'image', { altText: 'a car jumping' })]), settings({ postType: 'image' }), null, 'cc:x');
    expect(out).toEqual({ outcome: 'accepted', platformId: `${PAGE}_222333444`, permalink: `https://www.facebook.com/${PAGE}_222333444` });
    const form = formOf(fp.callsTo('POST', `${V}/${PAGE}/photos`)[0] as RecordedCall);
    expect(form.get('url')).toBe(`https://media.example.test/m/tok-${IMG_ID}`);
    expect(form.get('caption')).toBe('this clip is unreal 💀 #gaming');
    expect(form.get('alt_text_custom')).toBe('a car jumping');
    expect(form.get('published')).toBe('true');
    expect(form.has('message')).toBe(false);
  });

  it('never re-sends after an unclear answer: 5xx, ambiguous codes, timeouts are unknown; a refused connection is not sent', async () => {
    const p = part('text', []);
    const s = settings({ postType: 'text' });
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${PAGE}/feed`, { status: 502, text: 'Bad Gateway' });
    expect(await facebookConnector.commit(ctxFor(fp), p, s, null, 'cc:x')).toMatchObject({ outcome: 'unknown' });
    fp.on('POST', `${V}/${PAGE}/feed`, graphError(400, 2, undefined, 'Service temporarily unavailable'));
    expect(await facebookConnector.commit(ctxFor(fp), p, s, null, 'cc:x')).toMatchObject({ outcome: 'unknown' });
    fp.on('POST', `${V}/${PAGE}/feed`, () => {
      throw transportError('ECONNRESET');
    });
    expect(await facebookConnector.commit(ctxFor(fp), p, s, null, 'cc:x')).toMatchObject({ outcome: 'unknown' });
    fp.on('POST', `${V}/${PAGE}/feed`, () => {
      throw transportError('ECONNREFUSED');
    });
    expect(await facebookConnector.commit(ctxFor(fp), p, s, null, 'cc:x')).toMatchObject({ outcome: 'not_sent', kind: 'transient' });
    fp.on('POST', `${V}/${PAGE}/feed`, graphError(400, 506, undefined, 'Duplicate status message'));
    expect(await facebookConnector.commit(ctxFor(fp), p, s, null, 'cc:x')).toMatchObject({ outcome: 'rejected', kind: 'validation', field: 'text' });
    fp.on('POST', `${V}/${PAGE}/feed`, graphError(400, 368, undefined, 'Temporarily blocked'));
    expect(await facebookConnector.commit(ctxFor(fp), p, s, null, 'cc:x')).toMatchObject({ outcome: 'rejected', kind: 'policy_blocked' });
    expect(fp.callsTo('POST', `${V}/${PAGE}/feed`)).toHaveLength(6);
  });

  it('refuses to post a photo without a public media link', async () => {
    const fp = new FakePlatform();
    const out = await facebookConnector.commit(ctxFor(fp, { mediaPublicUrl: undefined }), part('image', [media(IMG_ID, 'image')]), settings({ postType: 'image' }), null, 'cc:x');
    expect(out).toMatchObject({ outcome: 'not_sent', kind: 'validation' });
    expect(fp.calls).toHaveLength(0);
  });

  it('reconciles by lookup: waits until +60 s, may only find before +5 min, then concludes absent', async () => {
    const dispatched = new Date(NOW.getTime() - 30_000);
    const p = part('text', []);
    const fp = new FakePlatform();
    await expect(facebookConnector.reconcile(ctxFor(fp), attempt(dispatched), p, null)).rejects.toMatchObject({ kind: 'transient', retryAt: new Date(dispatched.getTime() + 60_000) });
    expect(fp.calls).toHaveLength(0);
    const at90s = new Date(dispatched.getTime() + 90_000);
    fp.on('GET', `${V}/${PAGE}/feed`, { json: { data: [{ id: `${PAGE}_1`, message: 'something else', created_time: '2026-11-27T11:59:40+0000' }] } });
    await expect(facebookConnector.reconcile(ctxFor(fp, { now: at90s }), attempt(dispatched), p, null)).rejects.toMatchObject({ kind: 'transient', retryAt: new Date(dispatched.getTime() + 300_000) });
    const at6m = new Date(dispatched.getTime() + 360_000);
    expect(await facebookConnector.reconcile(ctxFor(fp, { now: at6m }), attempt(dispatched), p, null)).toMatchObject({ absent: true, evidence: { lookup: expect.any(String) } });
    fp.on('GET', `${V}/${PAGE}/feed`, {
      json: {
        data: [
          { id: `${PAGE}_old`, message: p.text, created_time: '2026-11-27T10:00:00+0000' },
          { id: `${PAGE}_claimed`, message: p.text, created_time: '2026-11-27T11:59:35+0000' },
          { id: `${PAGE}_2`, message: `  ${p.text}\n`, created_time: '2026-11-27T11:59:31+0000', permalink_url: 'https://www.facebook.com/gigaholics/posts/2' },
        ],
      },
    });
    expect(await facebookConnector.reconcile(ctxFor(fp, { now: at90s }), attempt(dispatched, [`${PAGE}_claimed`]), p, null)).toEqual({ found: { platformId: `${PAGE}_2`, permalink: 'https://www.facebook.com/gigaholics/posts/2' } });
    expect(fp.callsTo('GET', `${V}/${PAGE}/feed`).at(-1)?.url.searchParams.get('fields')).toBe('id,message,created_time,permalink_url');
  });

  it('verifies a post, and says when it is gone', async () => {
    const fp = new FakePlatform();
    fp.on('GET', `${V}/${PAGE}_9`, { json: { id: `${PAGE}_9`, permalink_url: 'https://www.facebook.com/gigaholics/posts/9' } });
    expect(await facebookConnector.verify?.(ctxFor(fp), `${PAGE}_9`)).toEqual({ status: 'live', permalink: 'https://www.facebook.com/gigaholics/posts/9' });
    fp.on('GET', `${V}/${PAGE}_9`, graphError(400, 100, 33, 'Object does not exist'));
    expect(await facebookConnector.verify?.(ctxFor(fp), `${PAGE}_9`)).toMatchObject({ status: 'missing' });
  });
});

describe('facebook reels', () => {
  function reelFp(statusReplies: FakeReply[] = [status(UPLOADED)]): FakePlatform {
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${PAGE}/video_reels`, (call) => (phase(call) === 'start' ? { json: { video_id: VIDEO, upload_url: `https://rupload.facebook.com/video-upload/${VIDEO}` } } : { json: { success: true } }));
    fp.on('POST', `/video-upload/v27.0/${VIDEO}`, { json: { success: true } });
    fp.on('GET', `${V}/${VIDEO}`, statusReplies);
    return fp;
  }

  it('prepares: starts the upload, Meta fetches the signed link, waits until the upload is complete', async () => {
    const fp = reelFp([status({ video_status: 'uploading', uploading_phase: { status: 'in_progress' } }), status({ ...UPLOADED, uploading_phase: { status: 'complete' } })]);
    const prep = await fast.prepare(ctxFor(fp), part('reel', [media(VID_ID, 'video')]), settings({ postType: 'reel', title: 'GTA 6 leak' }), null);
    expect(prep).toMatchObject({ status: 'prepared', preparedRef: { kind: 'facebook_reel', pageId: PAGE, videoId: VIDEO }, expiresAt: new Date(NOW.getTime() + 24 * 3600_000) });
    const start = fp.callsTo('POST', `${V}/${PAGE}/video_reels`)[0];
    expect(phase(start)).toBe('start');
    const upload = fp.callsTo('POST', `/video-upload/v27.0/${VIDEO}`)[0];
    expect(upload?.url.origin).toBe('https://rupload.facebook.com');
    expect(upload?.headers.authorization).toBe(`OAuth ${PAGE_TOKEN}`);
    expect(upload?.headers.file_url).toBe(`https://media.example.test/m/tok-${VID_ID}`);
    expect(fp.callsTo('GET', `${V}/${VIDEO}`)).toHaveLength(2);
    // Nothing is published while preparing.
    expect(fp.callsTo('POST', `${V}/${PAGE}/video_reels`).map(phase)).toEqual(['start']);
  });

  it('reuses a prepared reel with the same content, and uploads again when it expired', async () => {
    const p = part('reel', [media(VID_ID, 'video')]);
    const s = settings({ postType: 'reel' });
    const fp = reelFp();
    const first = await fast.prepare(ctxFor(fp), p, s, null);
    const ref = first.status === 'prepared' ? first.preparedRef : null;
    const again = await fast.prepare(ctxFor(fp), p, s, ref);
    expect(again).toMatchObject({ status: 'prepared', preparedRef: ref });
    expect(fp.callsTo('POST', `${V}/${PAGE}/video_reels`)).toHaveLength(1);
    fp.on('GET', `${V}/${VIDEO}`, [status({ video_status: 'expired' }), status(UPLOADED)]);
    await fast.prepare(ctxFor(fp), p, s, ref);
    expect(fp.callsTo('POST', `${V}/${PAGE}/video_reels`)).toHaveLength(2);
    // Different text: a fresh upload.
    fp.on('GET', `${V}/${VIDEO}`, status(UPLOADED));
    await fast.prepare(ctxFor(fp), part('reel', [media(VID_ID, 'video')], 'new caption'), s, ref);
    expect(fp.callsTo('POST', `${V}/${PAGE}/video_reels`)).toHaveLength(3);
  });

  it('reports a failed download, and retries later while Meta is still receiving the file', async () => {
    const failed = reelFp([status({ video_status: 'upload_failed', uploading_phase: { status: 'error', errors: [{ code: 1, message: 'x' }] } })]);
    expect(await fast.prepare(ctxFor(failed), part('reel', [media(VID_ID, 'video')]), settings({ postType: 'reel' }), null)).toMatchObject({ status: 'failed', kind: 'media_rejected', rule: 'video.upload' });
    const slow = reelFp([status({ video_status: 'uploading', uploading_phase: { status: 'in_progress' } })]);
    expect(await fast.prepare(ctxFor(slow), part('reel', [media(VID_ID, 'video')]), settings({ postType: 'reel' }), null)).toMatchObject({ status: 'failed', kind: 'transient' });
    const refused = new FakePlatform();
    refused.on('POST', `${V}/${PAGE}/video_reels`, graphError(403, 200, undefined, 'Requires pages_manage_posts'));
    expect(await fast.prepare(ctxFor(refused), part('reel', [media(VID_ID, 'video')]), settings({ postType: 'reel' }), null)).toMatchObject({ status: 'failed', kind: 'permission_missing' });
  });

  it('commits: finish with video_state=PUBLISHED; the video id is the platform id', async () => {
    const fp = reelFp();
    const out = await fast.commit(ctxFor(fp), part('reel', [media(VID_ID, 'video')]), settings({ postType: 'reel', title: 'GTA 6 leak' }), reelRef(), 'cc:x');
    expect(out).toEqual({ outcome: 'accepted', platformId: VIDEO });
    const form = formOf(fp.callsTo('POST', `${V}/${PAGE}/video_reels`)[0] as RecordedCall);
    expect(Object.fromEntries(form)).toEqual({ upload_phase: 'finish', video_id: VIDEO, video_state: 'PUBLISHED', description: 'this clip is unreal 💀 #gaming', title: 'GTA 6 leak', access_token: PAGE_TOKEN });
  });

  it('commit sends nothing without an upload, or with one that is too old', async () => {
    const fp = reelFp();
    expect(await fast.commit(ctxFor(fp), part('reel', [media(VID_ID, 'video')]), settings({ postType: 'reel' }), null, 'cc:x')).toMatchObject({ outcome: 'not_sent' });
    const old = reelRef({ createdAt: new Date(NOW.getTime() - 25 * 3600_000).toISOString() });
    expect(await fast.commit(ctxFor(fp), part('reel', [media(VID_ID, 'video')]), settings({ postType: 'reel' }), old, 'cc:x')).toMatchObject({ outcome: 'not_sent' });
    expect(fp.calls).toHaveLength(0);
  });

  it('an unclear finish is unknown; success:false is unknown too', async () => {
    const p = part('reel', [media(VID_ID, 'video')]);
    const s = settings({ postType: 'reel' });
    const fp = new FakePlatform();
    fp.on('POST', `${V}/${PAGE}/video_reels`, { status: 500, json: { error: { code: 1, message: 'An unknown error occurred' } } });
    expect(await fast.commit(ctxFor(fp), p, s, reelRef(), 'cc:x')).toMatchObject({ outcome: 'unknown' });
    fp.on('POST', `${V}/${PAGE}/video_reels`, { json: { success: false } });
    expect(await fast.commit(ctxFor(fp), p, s, reelRef(), 'cc:x')).toMatchObject({ outcome: 'unknown' });
    fp.on('POST', `${V}/${PAGE}/video_reels`, graphError(400, 1363128, undefined, 'Reels duration must be between 3 and 90 seconds.'));
    expect(await fast.commit(ctxFor(fp), p, s, reelRef(), 'cc:x')).toMatchObject({ outcome: 'rejected', kind: 'media_rejected', rule: 'video.duration' });
  });

  it('reconciles by the video status', async () => {
    const dispatched = new Date(NOW.getTime() - 30_000);
    const p = part('reel', [media(VID_ID, 'video')]);
    const at = (ms: number) => ctxFor(fpWith, { now: new Date(dispatched.getTime() + ms) });
    const fpWith = new FakePlatform();
    const read = (s: Record<string, unknown>) => {
      fpWith.on('GET', `${V}/${VIDEO}`, status(s));
    };
    read({ video_status: 'processing', publishing_phase: { status: 'in_progress' } });
    expect(await fast.reconcile(at(10_000), attempt(dispatched), p, reelRef())).toEqual({ found: { platformId: VIDEO } });
    read({ video_status: 'ready', publishing_phase: { status: 'complete', publish_status: 'published' } });
    expect(await fast.reconcile(at(10_000), attempt(dispatched), p, reelRef())).toEqual({ found: { platformId: VIDEO } });
    read({ video_status: 'error', publishing_phase: { status: 'error', error: { message: 'Audio copyright' } } });
    expect(await fast.reconcile(at(10_000), attempt(dispatched), p, reelRef())).toEqual({ rejected: { kind: 'media_rejected', message: 'Facebook could not publish the reel: Audio copyright' } });
    read({ video_status: 'expired' });
    expect(await fast.reconcile(at(10_000), attempt(dispatched), p, reelRef())).toMatchObject({ absent: true, reprepare: true });
    read(UPLOADED);
    await expect(fast.reconcile(at(10_000), attempt(dispatched), p, reelRef())).rejects.toMatchObject({ kind: 'transient', retryAt: new Date(dispatched.getTime() + 60_000) });
    await expect(fast.reconcile(at(90_000), attempt(dispatched), p, reelRef())).rejects.toMatchObject({ kind: 'transient', retryAt: new Date(dispatched.getTime() + 300_000) });
    expect(await fast.reconcile(at(310_000), attempt(dispatched), p, reelRef())).toMatchObject({ absent: true });
    read({ video_status: 'ready', publishing_phase: { status: 'not_started', publish_status: 'scheduled' } });
    expect(await fast.reconcile(at(310_000), attempt(dispatched), p, reelRef())).toMatchObject({ unknowable: true });
    fpWith.on('GET', `${V}/${VIDEO}`, graphError(400, 100, 33, 'Object does not exist'));
    expect(await fast.reconcile(at(310_000), attempt(dispatched), p, reelRef())).toMatchObject({ unknowable: true });
    expect(await fast.reconcile(at(310_000), attempt(dispatched), p, null)).toMatchObject({ unknowable: true });
  });

  it('verifies a reel: live with its permalink, processing, or missing with the reason', async () => {
    const fp = new FakePlatform();
    fp.on('GET', `${V}/${VIDEO}`, { json: { id: VIDEO, permalink_url: '/reel/1234567890123/', status: { video_status: 'ready', publishing_phase: { status: 'complete', publish_status: 'published' } } } });
    expect(await fast.verify?.(ctxFor(fp), VIDEO)).toEqual({ status: 'live', permalink: 'https://www.facebook.com/reel/1234567890123/' });
    fp.on('GET', `${V}/${VIDEO}`, status({ video_status: 'processing', processing_phase: { status: 'in_progress' }, publishing_phase: { status: 'not_started' } }));
    expect(await fast.verify?.(ctxFor(fp), VIDEO)).toMatchObject({ status: 'processing' });
    fp.on('GET', `${V}/${VIDEO}`, status({ video_status: 'error', processing_phase: { status: 'error', error: { message: 'Bad file' } } }));
    expect(await fast.verify?.(ctxFor(fp), VIDEO)).toEqual({ status: 'missing', reason: 'Facebook could not publish the reel: Bad file' });
    fp.on('GET', `${V}/${VIDEO}`, { status: 404, json: { error: { code: 100, error_subcode: 33, message: 'does not exist' } } });
    expect(await fast.verify?.(ctxFor(fp), VIDEO)).toMatchObject({ status: 'missing' });
    // A photo recorded by its photo id has no status field: it is read as a post.
    fp.on('GET', `${V}/${VIDEO}`, [graphError(400, 100, undefined, '(#100) Tried accessing nonexisting field (status) on node type (Photo)'), { json: { id: VIDEO, permalink_url: 'https://www.facebook.com/photo/?fbid=1' } }]);
    expect(await fast.verify?.(ctxFor(fp), VIDEO)).toEqual({ status: 'live', permalink: 'https://www.facebook.com/photo/?fbid=1' });
  });

  it('makes permalinks full links', () => {
    expect(fullPermalink('/reel/1/')).toBe('https://www.facebook.com/reel/1/');
    expect(fullPermalink('https://www.facebook.com/x')).toBe('https://www.facebook.com/x');
    expect(fullPermalink('javascript:alert(1)')).toBeUndefined();
    expect(fullPermalink(undefined)).toBeUndefined();
  });
});
