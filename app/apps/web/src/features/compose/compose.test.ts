import { createPieceBodySchema, patchPieceBodySchema, type Channel, type ChannelMediaValidation, type PieceDetailResponse } from '@cloudclipp/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { textToDoc } from '../../lib/doc';
import { safeNext } from '../auth/AuthScreen';
import {
  clearStoredDraft,
  clearStoredDrafts,
  draftFromPiece,
  draftStorageKey,
  emptyDraft,
  isMeaningful,
  loadStoredDraft,
  mediaFitProblems,
  newTarget,
  postTypeOf,
  saveStoredDraft,
  scheduleFor,
  suggestPostType,
  toCreateBody,
  toPatchBody,
  type ComposeDraft,
} from './draft';
import { collectIssues, EDITOR_ID, hasBlocking, PICKER_ID, SCHEDULE_ID, type MediaInfo } from './issues';
import { cleanSettings, defaultSettings, settingsFieldId, settingsFields, validateSettings } from './schema-form';

const TZ = 'Europe/London';
const NOW = Date.parse('2026-11-12T10:00:00Z');

function channel(id: string, connectorId: Channel['connectorId'], extra: Partial<Channel> = {}): Channel {
  return {
    id,
    connectorId,
    externalId: `ext-${id}`,
    displayName: `${connectorId} channel`,
    handle: connectorId,
    avatarUrl: null,
    health: 'healthy',
    healthReason: null,
    tokenExpiresAt: null,
    quota: null,
    settings: {},
    capabilities: {},
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...extra,
  };
}

const IG = channel('11111111-1111-4111-8111-111111111111', 'instagram');
const YT = channel('22222222-2222-4222-8222-222222222222', 'youtube');
const SB = channel('33333333-3333-4333-8333-333333333333', 'sandbox');
const IMG = '44444444-4444-4444-8444-444444444444';
const VID = '55555555-5555-4555-8555-555555555555';

function media(id: string, kind: 'image' | 'video', validation: ChannelMediaValidation[] = []): MediaInfo {
  return { id, kind, bytes: 1000, name: `${kind}.file`, validation, video: null };
}

function draftWith(channels: Channel[], patch: Partial<ComposeDraft> = {}): ComposeDraft {
  const base = emptyDraft(TZ);
  const targets = Object.fromEntries(channels.map((c) => [c.id, newTarget(c, [])]));
  return { ...base, text: 'Hello world', doc: textToDoc('Hello world'), channelIds: channels.map((c) => c.id), targets, schedule: { mode: 'at', date: '2026-11-12', time: '12:00' }, ...patch };
}

describe('settings forms from the shared schemas', () => {
  it('builds the YouTube form with a required made-for-kids choice and no default', () => {
    const fields = settingsFields('youtube');
    const keys = fields.map((f) => f.key);
    expect(keys).toEqual(expect.arrayContaining(['title', 'tags', 'categoryId', 'privacy', 'madeForKids']));
    expect(keys).not.toContain('description'); // the text override is the description
    const kids = fields.find((f) => f.key === 'madeForKids');
    expect(kids?.widget).toBe('yes-no');
    expect(kids?.required).toBe(true);
    expect(kids?.defaultValue).toBeUndefined();
    const defaults = defaultSettings('youtube');
    expect(defaults).not.toHaveProperty('madeForKids');
    expect(defaults).not.toHaveProperty('privacy');
    expect(defaults).toMatchObject({ tags: [], categoryId: '22' });
  });

  it('validates with the shared schema and friendly messages', () => {
    const errs = validateSettings('youtube', { ...defaultSettings('youtube'), title: 'A video' });
    expect(errs.madeForKids).toBe('Choose whether this video is made for kids');
    expect(errs.privacy).toBe('Choose who can watch');
    expect(validateSettings('youtube', { title: 'A video', privacy: 'public', madeForKids: false })).toEqual({});
    expect(validateSettings('youtube', { title: 'x <b>', privacy: 'public', madeForKids: false }).title).toMatch(/< or >/);
  });

  it('builds the Instagram form from post types, hiding nothing required', () => {
    const fields = settingsFields('instagram');
    expect(fields.find((f) => f.key === 'postType')?.options.map((o) => o.value)).toEqual(['image', 'carousel', 'reel']);
    expect(fields.find((f) => f.key === 'altTexts')?.widget).toBe('per-image-text');
    expect(settingsFields('sandbox').map((f) => f.key)).toEqual(['faults']);
  });

  it('cleans empty optional values', () => {
    expect(cleanSettings({ a: '', b: undefined, c: { x: '', y: 'ok' }, d: { z: '' }, e: [], f: false })).toEqual({ c: { y: 'ok' }, e: [], f: false });
  });
});

describe('post types from media', () => {
  const img = { id: IMG, kind: 'image' as const, bytes: 1 };
  const vid = { id: VID, kind: 'video' as const, bytes: 1 };
  it('suggests image / reel / carousel', () => {
    expect(suggestPostType('instagram', [img])).toBe('image');
    expect(suggestPostType('instagram', [vid])).toBe('reel');
    expect(suggestPostType('instagram', [img, vid])).toBe('carousel');
    expect(suggestPostType('instagram', [])).toBeUndefined();
  });
  it('suggests the LinkedIn post type, including a text-only post', () => {
    expect(suggestPostType('linkedin', [])).toBe('text');
    expect(suggestPostType('linkedin', [img])).toBe('image');
    expect(suggestPostType('linkedin', [img, img])).toBe('images');
    expect(suggestPostType('linkedin', [vid])).toBe('video');
    expect(suggestPostType('linkedin', [img, vid])).toBeUndefined();
    expect(mediaFitProblems(postTypeOf('linkedin', { postType: 'text' }), [], 'LinkedIn')).toEqual([]);
    expect(mediaFitProblems(postTypeOf('linkedin', { postType: 'text' }), [img], 'LinkedIn')[0]).toMatch(/at most 0/);
    expect(settingsFields('linkedin').map((f) => f.key)).toEqual(expect.arrayContaining(['postType', 'visibility', 'altTexts', 'videoTitle']));
    expect(defaultSettings('linkedin')).toMatchObject({ visibility: 'PUBLIC' });
  });
  it('reports count and kind problems', () => {
    const reel = postTypeOf('instagram', { postType: 'reel' });
    expect(mediaFitProblems(reel, [img], 'Instagram')).toEqual(['Instagram Reel takes video only.']);
    expect(mediaFitProblems(reel, [], 'Instagram')[0]).toMatch(/needs 1 media item/);
    expect(mediaFitProblems(postTypeOf('youtube', {}), [vid], 'YouTube')).toEqual([]);
  });
});

describe('request bodies', () => {
  it('builds a valid POST /api/pieces body', () => {
    const d = draftWith([IG, SB], { assetIds: [IMG] });
    const ig = d.targets[IG.id];
    if (ig) {
      ig.overrideOn = true;
      ig.overrideText = 'Only on IG';
      ig.settings = { postType: 'image', altTexts: { [IMG]: 'A cat' }, shareToFeed: true };
    }
    const schedule = scheduleFor(d, TZ, 'launch');
    expect(schedule).toEqual({ mode: 'at', at: '2026-11-12T12:00:00.000Z' });
    if (!schedule) throw new Error('schedule');
    const body = toCreateBody(d, schedule);
    expect(() => createPieceBodySchema.parse(body)).not.toThrow();
    expect(body.targets[0]).toMatchObject({ channelId: IG.id, overrides: { text: 'Only on IG' } });
    expect(body.targets[1]).toMatchObject({ channelId: SB.id, overrides: {} });
    expect(scheduleFor({ ...d, schedule: { ...d.schedule, mode: 'now' } }, TZ, 'launch')).toEqual({ mode: 'now' });
    expect(scheduleFor(d, TZ, 'draft')).toEqual({ mode: 'draft', at: '2026-11-12T12:00:00.000Z' });
  });

  it('autosaves to and restores from local storage', () => {
    const key = draftStorageKey(undefined);
    const d = draftWith([SB]);
    expect(saveStoredDraft(key, d, 123)).toBe(true);
    expect(loadStoredDraft(key)).toEqual({ savedAt: 123, draft: d });
    expect(isMeaningful(d)).toBe(true);
    expect(isMeaningful(emptyDraft(TZ))).toBe(false);
    window.localStorage.setItem(key, '{"broken":true}');
    expect(loadStoredDraft(key)).toBeNull();
    clearStoredDraft(key);
    expect(loadStoredDraft(key)).toBeNull();
  });

  it('sign-out removes every saved draft from this browser and nothing else', () => {
    const fresh = draftStorageKey(undefined);
    const editing = draftStorageKey('11111111-1111-4111-8111-111111111111');
    saveStoredDraft(fresh, draftWith([SB]), 1);
    saveStoredDraft(editing, draftWith([SB]), 2);
    window.localStorage.setItem('cc.rail', 'collapsed');
    clearStoredDrafts();
    expect(loadStoredDraft(fresh)).toBeNull();
    expect(loadStoredDraft(editing)).toBeNull();
    expect(window.localStorage.getItem('cc.rail')).toBe('collapsed');
  });

  it('after sign-in only a path inside the app is followed', () => {
    expect(safeNext('/deliveries?state=failed')).toBe('/deliveries?state=failed');
    for (const bad of [undefined, '', 'https://evil.example', '//evil.example', '/\\evil.example', '/ok\\..\\x', '/signin']) expect(safeNext(bad), String(bad)).toBe('/');
  });

  it('sends the campaign as a label: none by default, the id when chosen, null to clear', () => {
    const CAMPAIGN = '5f0c2a1e-8f1b-4c9d-9e53-2f6f0c1a7b11';
    const d = draftWith([SB]);
    expect(emptyDraft(TZ).campaignId).toBeNull();
    const schedule = scheduleFor(d, TZ, 'launch');
    if (!schedule) throw new Error('schedule');
    expect('campaignId' in toCreateBody(d, schedule)).toBe(false);
    const withCampaign = toCreateBody({ ...d, campaignId: CAMPAIGN }, schedule);
    expect(withCampaign.campaignId).toBe(CAMPAIGN);
    expect(() => createPieceBodySchema.parse(withCampaign)).not.toThrow();
    const patch = toPatchBody(d, schedule, 3);
    expect(patch.campaignId).toBeNull();
    expect(() => patchPieceBodySchema.parse(patch)).not.toThrow();
    expect(toPatchBody({ ...d, campaignId: CAMPAIGN }, schedule, 3).campaignId).toBe(CAMPAIGN);
  });

  it('reads the campaign of an existing post, and treats older stored drafts as having none', () => {
    const CAMPAIGN = '5f0c2a1e-8f1b-4c9d-9e53-2f6f0c1a7b11';
    const piece = { id: 'p', title: null, doc: {}, text: 'hi', contentVersion: 1, source: 'web', authorId: null, campaign: { id: CAMPAIGN, name: 'Spring', removed: false }, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z' } as const;
    const detail: PieceDetailResponse = { piece, assets: [], variants: [], deliveries: [] };
    expect(draftFromPiece(detail, TZ, NOW).campaignId).toBe(CAMPAIGN);
    expect(draftFromPiece({ ...detail, piece: { ...piece, campaign: null } }, TZ, NOW).campaignId).toBeNull();

    const key = draftStorageKey('older');
    const { campaignId: _dropped, ...older } = draftWith([SB]);
    window.localStorage.setItem(key, JSON.stringify({ savedAt: 5, draft: older }));
    expect(loadStoredDraft(key)?.draft.campaignId).toBeNull();
    clearStoredDraft(key);
  });
});

describe('issues panel', () => {
  afterEach(() => window.localStorage.clear());
  const base = { media: [] as MediaInfo[], uploading: 0, now: NOW };

  it('blocks launch without channels or content', () => {
    const d = { ...emptyDraft(TZ), schedule: { mode: 'now' as const, date: '', time: '' } };
    const issues = collectIssues({ ...base, draft: d, channels: [IG], scheduledAt: null });
    expect(issues.map((i) => i.focusId)).toEqual(expect.arrayContaining([PICKER_ID, EDITOR_ID]));
    expect(hasBlocking(issues)).toBe(true);
  });

  it('flags the YouTube made-for-kids choice and jumps to it', () => {
    const d = draftWith([YT], { assetIds: [VID] });
    const yt = d.targets[YT.id];
    if (yt) yt.settings = { ...yt.settings, title: 'Launch day', privacy: 'unlisted' };
    const issues = collectIssues({ ...base, draft: d, channels: [YT], media: [media(VID, 'video')], scheduledAt: new Date('2026-11-12T12:00:00Z') });
    const kids = issues.find((i) => i.id === `set-${YT.id}-madeForKids`);
    expect(kids?.severity).toBe('blocking');
    expect(kids?.focusId).toBe(settingsFieldId(YT.id, 'madeForKids'));
    if (yt) yt.settings.madeForKids = false;
    expect(hasBlocking(collectIssues({ ...base, draft: d, channels: [YT], media: [media(VID, 'video')], scheduledAt: new Date('2026-11-12T12:00:00Z') }))).toBe(false);
  });

  it('counts captions with the shared helpers and blocks over the limit', () => {
    const d = draftWith([IG], { assetIds: [IMG], text: 'x'.repeat(2201) });
    const issues = collectIssues({ ...base, draft: d, channels: [IG], media: [media(IMG, 'image')], scheduledAt: new Date('2026-11-12T12:00:00Z') });
    expect(issues.find((i) => i.id === `count-${IG.id}-caption`)?.message).toMatch(/2,201\/2,200/);
  });

  it('surfaces pre-flight results: blocking blocks, fixable offers a fix', () => {
    const validation: ChannelMediaValidation[] = [
      {
        channelId: IG.id,
        connectorId: 'instagram',
        postTypeId: 'image',
        status: 'fixable',
        results: [{ status: 'fixable', rule: 'image.format', message: 'PNG must be converted to JPEG', fix: { kind: 'image_convert', profile: 'ig_image_jpeg', label: 'Convert to JPEG' } }],
      },
    ];
    const d = draftWith([IG], { assetIds: [IMG] });
    const ig = d.targets[IG.id];
    if (ig) ig.settings.postType = 'image';
    const issues = collectIssues({ ...base, draft: d, channels: [IG], media: [media(IMG, 'image', validation)], scheduledAt: new Date('2026-11-12T12:00:00Z') });
    const fix = issues.find((i) => i.fix);
    expect(fix?.severity).toBe('warning');
    expect(fix?.fix).toEqual({ assetId: IMG, channelId: IG.id, label: 'Convert to JPEG' });
    expect(hasBlocking(issues)).toBe(false);
  });

  it('refuses a time in the past', () => {
    const d = draftWith([SB]);
    const issues = collectIssues({ ...base, draft: d, channels: [SB], scheduledAt: new Date('2026-11-12T09:00:00Z') });
    expect(issues.find((i) => i.id === 'past')?.focusId).toBe(SCHEDULE_ID);
  });
});
