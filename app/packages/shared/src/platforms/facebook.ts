/**
 * Facebook Pages platform data, transcribed from docs/spec/platforms/facebook.md (v1, 2026-11-27,
 * ADR 0015). Items marked (verify) in the spec carry a `VERIFY:` comment here.
 */
import { z } from 'zod';
import { countCodePoints } from '../text';
import type { VideoProbe } from '../media';
import type { PlatformData } from './types';

const MB = 1024 * 1024;

export const FACEBOOK_POST_TYPES = ['text', 'image', 'reel'] as const;
export type FacebookPostType = (typeof FACEBOOK_POST_TYPES)[number];

/** §5 limits. Cloudy's own caps where Meta states none are marked as such. */
export const FACEBOOK_LIMITS = {
  /** Cloudy's own cap (Meta states none): the same as Instagram, so one caption fits both. VERIFY. */
  textMaxChars: 2200,
  /** Cloudy's own cap for the optional reel title. */
  reelTitleMaxChars: 255,
  /** Cloudy's own cap for `alt_text_custom` (Meta states none). */
  altTextMaxChars: 1000,
  imageMaxBytes: 10 * MB,
  reelMinDurationSec: 3,
  reelMaxDurationSec: 90,
  reelMinFps: 24,
  reelMaxFps: 60,
  /** "Minimum is 540 x 960 pixels": short side and long side. */
  reelMinShortSide: 540,
  reelMinLongSide: 960,
  /** Refused outside 16x9 to 9x16 (error 1363040). */
  reelAspectMin: 9 / 16,
  reelAspectMax: 16 / 9,
  reelMaxAudioSampleRate: 48_000,
  /** "Reels API is limited to 30 API-published posts within a 24-hour moving period." Cloudy applies it to every post type. */
  publishBudgetPer24h: 30,
  /** Meta states no lifetime for an unfinished reel upload; Cloudy re-prepares after a day. VERIFY. */
  preparedReelLifetimeSeconds: 24 * 3600,
  /** A token that runs out sooner than this is refused at connect (spec §2): it is a short-lived one. */
  minTokenLifetimeSeconds: 24 * 3600,
} as const;

/** Prepare leads (§4): nothing is prepared for text and photos; a reel uploads 20 minutes ahead. */
export const FACEBOOK_PREPARE_LEAD_SECONDS: Readonly<Record<FacebookPostType, number>> = {
  text: 0,
  image: 0,
  reel: 20 * 60,
};

/** The permissions the owner's Meta app asks for (spec §2). */
export const FACEBOOK_PERMISSIONS = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'pages_read_user_content'] as const;

/** A Facebook Page ID: digits only. */
export const FACEBOOK_PAGE_ID_PATTERN = /^\d{1,30}$/;

const altText = z.string().refine((v) => countCodePoints(v) <= FACEBOOK_LIMITS.altTextMaxChars, `at most ${FACEBOOK_LIMITS.altTextMaxChars} characters`);

/** Per-variant post settings. */
export const facebookSettingsSchema = z.object({
  postType: z.enum(FACEBOOK_POST_TYPES),
  /** Image posts: alt text per image asset id (`alt_text_custom`; overrides piece_asset.alt_text for this channel). */
  altTexts: z.record(z.uuid(), altText).optional(),
  /** Reels: an optional title shown with the reel (`title`). */
  title: z
    .string()
    .trim()
    .refine((v) => countCodePoints(v) <= FACEBOOK_LIMITS.reelTitleMaxChars, `at most ${FACEBOOK_LIMITS.reelTitleMaxChars} characters`)
    .optional(),
});
export type FacebookSettings = z.output<typeof facebookSettingsSchema>;

/** Per-channel settings (connector-owned; nothing user-editable in v1). */
export const facebookChannelSettingsSchema = z.object({
  pageName: z.string().optional(),
});

/**
 * Reel rules the shared media rules cannot express (spec §5): frame rate at least 24, at least
 * 540 × 960, aspect ratio between 9:16 and 16:9. Each problem is blocking: Cloudy specifies no fix
 * for them, and Meta refuses the reel otherwise (errors 1363129, 1363127, 1363040).
 */
export function facebookReelProblems(probe: Pick<VideoProbe, 'width' | 'height' | 'rotation' | 'fps'>): { rule: string; message: string }[] {
  const out: { rule: string; message: string }[] = [];
  const turned = Math.abs(probe.rotation) % 180 === 90;
  const width = turned ? probe.height : probe.width;
  const height = turned ? probe.width : probe.height;
  if (probe.fps !== null && probe.fps > 0 && probe.fps < FACEBOOK_LIMITS.reelMinFps) {
    out.push({ rule: 'video.fps.min', message: `Facebook reels need at least ${FACEBOOK_LIMITS.reelMinFps} frames per second; this video has ${Math.round(probe.fps * 100) / 100}.` });
  }
  if (width > 0 && height > 0) {
    if (Math.min(width, height) < FACEBOOK_LIMITS.reelMinShortSide || Math.max(width, height) < FACEBOOK_LIMITS.reelMinLongSide) {
      out.push({ rule: 'video.resolution.min', message: `Facebook reels need at least ${FACEBOOK_LIMITS.reelMinShortSide} × ${FACEBOOK_LIMITS.reelMinLongSide} pixels; this video is ${width} × ${height}.` });
    }
    const ratio = width / height;
    if (ratio < FACEBOOK_LIMITS.reelAspectMin - 0.005 || ratio > FACEBOOK_LIMITS.reelAspectMax + 0.005) {
      out.push({ rule: 'video.aspect.range', message: `Facebook reels must be between 9:16 and 16:9; this video is ${width} × ${height}.` });
    }
  }
  return out;
}

const FB_IMAGE_RULES = {
  formats: ['jpeg', 'png', 'gif'],
  convertible: ['webp', 'heic'],
  maxBytes: FACEBOOK_LIMITS.imageMaxBytes,
  fixProfile: 'fb_image_jpeg',
} as const;

const FB_REEL_RULES = {
  containers: ['mp4'],
  otherContainers: 'fixable',
  // Meta: "H.264, H.265 (VP9, AV1 are also supported)". H.264 and H.265 go as they are; anything else is converted to H.264.
  videoCodecs: ['h264', 'hevc'],
  otherCodecs: 'fixable',
  audioCodecs: ['aac'],
  maxAudioSampleRate: FACEBOOK_LIMITS.reelMaxAudioSampleRate,
  maxFps: FACEBOOK_LIMITS.reelMaxFps,
  overMaxFps: 'fixable',
  minDurationSec: FACEBOOK_LIMITS.reelMinDurationSec,
  maxDurationSec: FACEBOOK_LIMITS.reelMaxDurationSec,
  recommendedAspect: 9 / 16,
  hdr: 'fixable',
  noAudio: 'pass',
  fixProfile: 'fb_reel_h264',
} as const;

export const facebookPlatform = {
  id: 'facebook',
  name: 'Facebook',
  version: '1',
  connect: 'token_paste',
  appCredential: 'none',
  scopes: FACEBOOK_PERMISSIONS,
  postTypes: [
    { id: 'text', label: 'Text', media: { min: 0, max: 0, kinds: [] } },
    { id: 'image', label: 'Photo', media: { min: 1, max: 1, kinds: ['image'] } },
    { id: 'reel', label: 'Reel', media: { min: 1, max: 1, kinds: ['video'] } },
  ],
  capabilities: {
    nativeSchedule: false,
    readBack: true,
    delete: false,
    metrics: false,
    altText: true,
    firstComment: false,
    threads: false,
  },
  text: {
    maxChars: FACEBOOK_LIMITS.textMaxChars,
    counting: 'chars',
    fields: [
      { id: 'text', label: 'Post text', max: FACEBOOK_LIMITS.textMaxChars, counting: 'chars', source: 'piece_text' },
      { id: 'title', label: 'Reel title', max: FACEBOOK_LIMITS.reelTitleMaxChars, counting: 'chars', source: 'settings', settingsKey: 'title' },
      { id: 'alt_text', label: 'Alt text', max: FACEBOOK_LIMITS.altTextMaxChars, counting: 'chars', source: 'settings', settingsKey: 'altTexts' },
    ],
  },
  mediaRules: {
    text: {},
    image: { image: FB_IMAGE_RULES },
    reel: { video: FB_REEL_RULES },
  },
  settingsSchema: facebookSettingsSchema,
  channelSettingsSchema: facebookChannelSettingsSchema,
  // Reels: the video ID exists before the publishing call and its status tells (spec §4). Text and
  // photo posts: the Page's newest posts are read (lookup).
  idempotency: 'container',
  secondaryIdempotency: 'lookup',
  prepareLeadSeconds: ({ postTypeId }) => FACEBOOK_PREPARE_LEAD_SECONDS[postTypeId as FacebookPostType] ?? FACEBOOK_PREPARE_LEAD_SECONDS.reel,
  rate: [{ scope: 'channel', op: 'publish', kind: 'rolling', capacity: FACEBOOK_LIMITS.publishBudgetPer24h, windowSeconds: 86_400 }],
  token: {
    // A Page token from a long-lived user token has no expiry (spec §2). Nothing is renewed; a
    // known expiry is warned about two weeks and three days ahead.
    refresh: 'none',
    warnBeforeExpirySeconds: [14 * 24 * 3600, 3 * 24 * 3600],
    skewSeconds: 300,
  },
  verifyDelays: [120, 86_400],
  apiVersion: { value: 'v27.0' }, // runtime value: INSTAGRAM_GRAPH_VERSION (one Meta Graph pin, ADR 0015 §4)
  permalink: 'deferred', // text and photo posts have one at once; a reel's comes from verify
  preview: { truncateAtChars: 125 }, // UI cosmetic only
} as const satisfies PlatformData<typeof facebookSettingsSchema, typeof facebookChannelSettingsSchema>;
