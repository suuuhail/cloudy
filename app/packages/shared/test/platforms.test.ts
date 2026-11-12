import { describe, expect, it } from 'vitest';
import {
  CONNECTOR_IDS,
  INSTAGRAM_LIMITS,
  LINKEDIN_LIMITS,
  PLATFORMS,
  YOUTUBE_LIMITS,
  endpoints,
  getPlatform,
  isOAuthConnect,
  instagramSettingsSchema,
  settingsJsonSchema,
  youtubeLikelyShort,
  youtubePrepareLeadSeconds,
  youtubeSettingsSchema,
  youtubeUsesNativeSchedule,
} from '../src/index';

describe('platform data', () => {
  it('has data for every connector id', () => {
    for (const id of CONNECTOR_IDS) {
      const p = getPlatform(id);
      expect(p.id).toBe(id);
      expect(p.postTypes.length).toBeGreaterThan(0);
      for (const t of p.postTypes) expect(p.mediaRules[t.id]).toBeDefined();
      expect(typeof settingsJsonSchema(id)).toBe('object');
    }
  });

  it('matches the LinkedIn spec numbers', () => {
    const li = PLATFORMS.linkedin;
    expect(li.connect).toBe('oauth2');
    expect(isOAuthConnect(li.connect)).toBe(true);
    expect(isOAuthConnect(PLATFORMS.instagram.connect)).toBe(false);
    expect(li.idempotency).toBe('none');
    expect(li.text.maxChars).toBe(3000);
    expect(li.postTypes.find((t) => t.id === 'images')?.media).toEqual({ min: 2, max: 20, kinds: ['image'] });
    expect(li.mediaRules.video?.video).toMatchObject({ containers: ['mp4'], maxBytes: 500 * 1024 * 1024, minDurationSec: 3, maxDurationSec: 1800 });
    expect(li.mediaRules.image?.image?.formats).toEqual(['jpeg', 'png', 'gif']);
    expect(LINKEDIN_LIMITS.imageMaxPixels).toBe(36_152_320);
    expect(li.token).toMatchObject({ refresh: 'none', lifetimeSeconds: 5_184_000, warnBeforeExpirySeconds: [14 * 86_400, 3 * 86_400] });
    expect(li.rate[0]).toMatchObject({ kind: 'calendar', capacity: 30, resetTz: 'UTC' });
  });

  it('matches the Instagram spec numbers', () => {
    const ig = PLATFORMS.instagram;
    expect(ig.connect).toBe('token_paste');
    expect(ig.idempotency).toBe('container');
    expect(ig.text.maxChars).toBe(2200);
    expect(INSTAGRAM_LIMITS.maxHashtags).toBe(30);
    expect(INSTAGRAM_LIMITS.maxMentions).toBe(20);
    expect(ig.mediaRules.image?.image?.maxBytes).toBe(8 * 1024 * 1024);
    expect(ig.mediaRules.image?.image?.aspect).toEqual({ min: 0.8, max: 1.91 });
    expect(ig.mediaRules.reel?.video?.maxDurationSec).toBe(900);
    expect(ig.prepareLeadSeconds({ postTypeId: 'image', media: [], nativeSchedule: false })).toBe(300);
    expect(ig.prepareLeadSeconds({ postTypeId: 'carousel', media: [], nativeSchedule: false })).toBe(600);
    expect(ig.prepareLeadSeconds({ postTypeId: 'reel', media: [], nativeSchedule: false })).toBe(1200);
    expect(ig.rate[0]).toMatchObject({ scope: 'channel', kind: 'rolling', capacity: 50, windowSeconds: 86_400 });
    // Containers expire after 24 h: every lead must be far shorter (engine.md §5).
    for (const t of ig.postTypes) expect(ig.prepareLeadSeconds({ postTypeId: t.id, media: [], nativeSchedule: false })).toBeLessThan(24 * 3600);
  });

  it('matches the YouTube spec numbers', () => {
    const yt = PLATFORMS.youtube;
    expect(yt.connect).toBe('oauth2_pkce');
    expect(yt.appCredential).toBe('required');
    expect(YOUTUBE_LIMITS.titleMaxChars).toBe(100);
    expect(YOUTUBE_LIMITS.descriptionMaxBytes).toBe(5000);
    expect(YOUTUBE_LIMITS.tagsMaxLength).toBe(500);
    expect(yt.rate.find((r) => r.op === 'upload')).toMatchObject({ scope: 'app', kind: 'calendar', capacity: 100, resetTz: 'America/Los_Angeles' });
    expect(youtubePrepareLeadSeconds(0, true)).toBe(3600);
    expect(youtubePrepareLeadSeconds(150 * 1024 * 1024, true)).toBe(3600 + 120);
    expect(youtubeUsesNativeSchedule('public', 'at')).toBe(true);
    expect(youtubeUsesNativeSchedule('unlisted', 'at')).toBe(false);
    expect(youtubeUsesNativeSchedule('public', 'now')).toBe(false);
    expect(youtubeLikelyShort({ durationSec: 60, width: 1080, height: 1920 })).toBe(true);
    expect(youtubeLikelyShort({ durationSec: 60, width: 1920, height: 1080 })).toBe(false);
  });

  it('requires an explicit made-for-kids choice and validates YouTube text', () => {
    expect(youtubeSettingsSchema.safeParse({ title: 'Hi', privacy: 'public' }).success).toBe(false);
    const ok = youtubeSettingsSchema.parse({ title: 'Hi', privacy: 'public', madeForKids: false });
    expect(ok.categoryId).toBe('22');
    expect(ok.tags).toEqual([]);
    expect(youtubeSettingsSchema.safeParse({ title: 'a<b', privacy: 'public', madeForKids: false }).success).toBe(false);
    expect(youtubeSettingsSchema.safeParse({ title: 'x'.repeat(101), privacy: 'public', madeForKids: false }).success).toBe(false);
  });

  it('defaults Instagram share-to-feed on', () => {
    expect(instagramSettingsSchema.parse({ postType: 'reel' }).shareToFeed).toBe(true);
    expect(instagramSettingsSchema.safeParse({ postType: 'story' }).success).toBe(false);
  });

  it('lists every first-run.md §8 JSON endpoint once', () => {
    const keys = Object.values(endpoints).map((e) => `${e.method} ${e.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const required of [
      'GET /api/me',
      'PATCH /api/workspace',
      'GET /api/app-credentials',
      'PUT /api/app-credentials/:platform',
      'DELETE /api/app-credentials/:platform',
      'GET /api/connectors',
      'GET /api/channels',
      'DELETE /api/channels/:id',
      'POST /api/connect/instagram/token',
      'POST /api/connect/sandbox',
      'POST /api/channels/:id/refresh',
      'POST /api/channels/:id/check',
      'GET /api/media/:id',
      'DELETE /api/media/:id',
      'POST /api/media/:id/fix',
      'POST /api/pieces',
      'GET /api/pieces/:id',
      'PATCH /api/pieces/:id',
      'GET /api/deliveries',
      'GET /api/deliveries/:id',
      'POST /api/deliveries/:id/actions',
      'GET /api/notifications',
      'POST /api/notifications/read',
      'GET /api/health',
      'GET /api/healthz',
      'GET /api/doctor',
    ]) {
      expect(keys).toContain(required);
    }
  });
});
