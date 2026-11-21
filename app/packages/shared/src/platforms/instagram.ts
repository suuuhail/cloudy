/**
 * Instagram platform data, transcribed from docs/spec/platforms/instagram.md (v2, 2026-11-14:
 * Instagram API with Unified login, ADR 0006). Items marked (verify) in the spec carry a `VERIFY:`
 * comment here; the connector owner confirms them against Meta's current docs and updates both the
 * spec and this file.
 */
import { z } from 'zod';
import { countCodePoints } from '../text';
import type { PlatformData } from './types';

const MB = 1024 * 1024;

export const INSTAGRAM_POST_TYPES = ['image', 'carousel', 'reel'] as const;
export type InstagramPostType = (typeof INSTAGRAM_POST_TYPES)[number];

/** §5 limits. */
export const INSTAGRAM_LIMITS = {
  captionMaxChars: 2200,
  maxHashtags: 30,
  maxMentions: 20,
  altTextMaxChars: 1000, // VERIFY: alt_text availability on the pinned Graph version
  carouselMinItems: 2,
  carouselMaxItems: 10, // VERIFY: Meta's newer docs list up to 20 items; use the number the docs state
  imageMaxBytes: 8 * MB,
  imageMinWidth: 320,
  imageMaxWidth: 1440,
  imageAspectMin: 0.8, // 4:5
  imageAspectMax: 1.91, // 1.91:1
  reelMinDurationSec: 3,
  reelMaxDurationSec: 15 * 60,
  reelMaxBytes: 300 * MB, // VERIFY: current maximum
  reelMaxWidth: 1920,
  reelMaxFps: 60,
  reelMaxAudioSampleRate: 48_000,
  reelMaxVideoBitrate: 25_000_000, // VBR <= 25 Mbps
  // Default when content_publishing_limit is unknown. VERIFY: Meta's page states 100 and 50 in two places.
  publishBudgetPer24h: 50,
  containerLifetimeSeconds: 24 * 3600,
  /** Longest token lifetime the connect wizard accepts, in days (spec §3: the owner enters it). */
  tokenLifetimeMaxDays: 3650,
} as const;

/** Prepare leads (§4): image 5 min, carousel 10 min, reel 20 min. */
export const INSTAGRAM_PREPARE_LEAD_SECONDS: Readonly<Record<InstagramPostType, number>> = {
  image: 5 * 60,
  carousel: 10 * 60,
  reel: 20 * 60,
};

/** Spec §4b: the two kinds of track Meta's Audio API searches (`audio_type`). */
export const INSTAGRAM_AUDIO_TYPES = ['music', 'original_sound'] as const;
export type InstagramAudioType = (typeof INSTAGRAM_AUDIO_TYPES)[number];

/** An `audio_id` from Meta's Audio API (spec §4b). Meta's samples are numbers; letters, `_` and `-` are allowed to be safe. */
export const INSTAGRAM_AUDIO_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Spec §4b: `audio_volume` and `video_volume` are whole numbers 1 to 100, default 100. */
export const INSTAGRAM_AUDIO_VOLUME = { min: 1, max: 100, default: 100 } as const;

/** A Facebook Page ID (spec §4a): the value of `location_id`. */
export const INSTAGRAM_LOCATION_ID_PATTERN = /^\d{1,30}$/;

/** A place the location box offers without a search (spec §4a "Presets"). */
export interface InstagramPlacePreset {
  readonly id: string;
  readonly name: string;
  readonly address: string;
  /** More ways of writing it that find it by name ("Houston TX"). */
  readonly alsoMatches: readonly string[];
}

/**
 * Spec §4a presets. Houston, Texas is 115963528414384: Facebook's place page "Things to do in
 * Houston, Texas" and Instagram's "Houston, Texas" location page carry that number (both seen
 * 2026-11-16).
 */
export const INSTAGRAM_PLACE_PRESETS: readonly InstagramPlacePreset[] = [
  { id: '115963528414384', name: 'Houston, Texas', address: 'Texas, United States', alsoMatches: ['Houston TX', 'HTX'] },
];

const altText = z
  .string()
  .refine((v) => countCodePoints(v) <= INSTAGRAM_LIMITS.altTextMaxChars, `at most ${INSTAGRAM_LIMITS.altTextMaxChars} characters`);

/** Per-variant post settings (ui.md §3.3: post type, alt text per image, share-to-feed and cover for reels). */
export const instagramSettingsSchema = z.object({
  postType: z.enum(INSTAGRAM_POST_TYPES),
  /** Alt text per image asset id (overrides piece_asset.alt_text for this channel). */
  altTexts: z.record(z.uuid(), altText).optional(),
  /** Reels: also show in the main feed. */
  shareToFeed: z.boolean().default(true),
  /** Reels: cover frame offset in milliseconds (`thumb_offset`). */
  thumbOffsetMs: z.number().int().min(0).optional(),
  /** Reels: an image asset used as cover (`cover_url`). Takes precedence over thumbOffsetMs. */
  coverAssetId: z.uuid().optional(),
  /** Image, reel and carousel: the place to tag (`location_id`, spec §4a). Name and address are for display only. */
  location: z
    .object({
      id: z.string().regex(INSTAGRAM_LOCATION_ID_PATTERN, 'not a Facebook Page ID'),
      name: z.string().trim().min(1).max(200),
      address: z.string().max(300).optional(),
    })
    .optional(),
  /**
   * Reels: a track from Instagram's audio library (`audio_configuration`, spec §4b). Title and
   * artist are for display only. Ignored on image and carousel posts.
   */
  audio: z
    .object({
      id: z.string().regex(INSTAGRAM_AUDIO_ID_PATTERN, 'not an Instagram audio id'),
      type: z.enum(INSTAGRAM_AUDIO_TYPES),
      title: z.string().trim().min(1).max(300),
      artist: z.string().max(300).optional(),
      /** The track's volume (`audio_volume`). */
      audioVolume: z.number().int().min(INSTAGRAM_AUDIO_VOLUME.min).max(INSTAGRAM_AUDIO_VOLUME.max).default(INSTAGRAM_AUDIO_VOLUME.default),
      /** The reel's own sound (`video_volume`). */
      videoVolume: z.number().int().min(INSTAGRAM_AUDIO_VOLUME.min).max(INSTAGRAM_AUDIO_VOLUME.max).default(INSTAGRAM_AUDIO_VOLUME.default),
    })
    .optional(),
});
export type InstagramSettings = z.output<typeof instagramSettingsSchema>;

/** Per-channel settings (connector-owned; nothing user-editable in M1). */
export const instagramChannelSettingsSchema = z.object({
  accountType: z.enum(['BUSINESS', 'MEDIA_CREATOR']).optional(),
  username: z.string().optional(),
});

const IG_IMAGE_RULES = {
  formats: ['jpeg'],
  convertible: ['png', 'webp', 'heic', 'gif'],
  maxBytes: INSTAGRAM_LIMITS.imageMaxBytes,
  minWidth: INSTAGRAM_LIMITS.imageMinWidth,
  maxWidth: INSTAGRAM_LIMITS.imageMaxWidth,
  overMaxWidth: 'fixable',
  // Not stated in the spec; blocking is the safe reading (pre-flight must not promise a fix that is not specified).
  underMinWidth: 'blocking',
  aspect: { min: INSTAGRAM_LIMITS.imageAspectMin, max: INSTAGRAM_LIMITS.imageAspectMax },
  outsideAspect: 'fixable',
  fixProfile: 'ig_image_jpeg',
} as const;

const IG_VIDEO_RULES = {
  containers: ['mp4', 'mov'],
  otherContainers: 'fixable',
  // The platform accepts H.264 and HEVC; M1 fix policy treats HEVC (and HDR) as fixable -> H.264 SDR.
  videoCodecs: ['h264'],
  otherCodecs: 'fixable',
  audioCodecs: ['aac'],
  maxAudioSampleRate: INSTAGRAM_LIMITS.reelMaxAudioSampleRate,
  maxFps: INSTAGRAM_LIMITS.reelMaxFps,
  overMaxFps: 'fixable',
  maxWidth: INSTAGRAM_LIMITS.reelMaxWidth,
  overMaxWidth: 'fixable',
  minDurationSec: INSTAGRAM_LIMITS.reelMinDurationSec,
  maxDurationSec: INSTAGRAM_LIMITS.reelMaxDurationSec, // longer than 15 min -> blocking
  maxBytes: INSTAGRAM_LIMITS.reelMaxBytes,
  maxVideoBitrate: INSTAGRAM_LIMITS.reelMaxVideoBitrate,
  recommendedAspect: 9 / 16,
  hdr: 'fixable',
  noAudio: 'pass',
  fixProfile: 'ig_reel_h264',
} as const;

export const instagramPlatform = {
  id: 'instagram',
  name: 'Instagram',
  version: '2',
  connect: 'token_paste',
  appCredential: 'none',
  scopes: ['instagram_basic', 'instagram_content_publish'],
  postTypes: [
    { id: 'image', label: 'Image', media: { min: 1, max: 1, kinds: ['image'] } },
    {
      id: 'carousel',
      label: 'Carousel',
      media: { min: INSTAGRAM_LIMITS.carouselMinItems, max: INSTAGRAM_LIMITS.carouselMaxItems, kinds: ['image', 'video'] },
    },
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
    maxChars: INSTAGRAM_LIMITS.captionMaxChars,
    // VERIFY: the spec says "characters"; code points are the stricter of chars/graphemes.
    counting: 'chars',
    fields: [
      {
        id: 'caption',
        label: 'Caption',
        max: INSTAGRAM_LIMITS.captionMaxChars,
        counting: 'chars',
        source: 'piece_text',
        maxHashtags: INSTAGRAM_LIMITS.maxHashtags,
        maxMentions: INSTAGRAM_LIMITS.maxMentions,
      },
      { id: 'alt_text', label: 'Alt text', max: INSTAGRAM_LIMITS.altTextMaxChars, counting: 'chars', source: 'settings', settingsKey: 'altTexts' },
    ],
  },
  mediaRules: {
    image: { image: IG_IMAGE_RULES },
    // Each carousel item follows the image or the video rules (§5).
    carousel: { image: IG_IMAGE_RULES, video: IG_VIDEO_RULES },
    reel: { video: IG_VIDEO_RULES },
  },
  settingsSchema: instagramSettingsSchema,
  channelSettingsSchema: instagramChannelSettingsSchema,
  idempotency: 'container',
  secondaryIdempotency: 'lookup',
  prepareLeadSeconds: ({ postTypeId }) =>
    INSTAGRAM_PREPARE_LEAD_SECONDS[postTypeId as InstagramPostType] ?? INSTAGRAM_PREPARE_LEAD_SECONDS.carousel,
  rate: [
    // Rolling 24 h publishing quota; live values from content_publishing_limit override the capacity.
    { scope: 'channel', op: 'publish', kind: 'rolling', capacity: INSTAGRAM_LIMITS.publishBudgetPer24h, windowSeconds: 86_400 },
  ],
  token: {
    // Spec §3: the lifetime is set in the owner's Meta login configuration (the owner enters it when
    // connecting; it may never expire). No automatic renewal in M1: a new token is pasted instead.
    refresh: 'none',
    warnBeforeExpirySeconds: [14 * 24 * 3600, 3 * 24 * 3600],
    skewSeconds: 300,
  },
  verifyDelays: [120, 86_400],
  apiVersion: { value: 'v27.0' }, // runtime value: INSTAGRAM_GRAPH_VERSION
  permalink: 'deferred', // §4: if the permalink read fails, still accepted with the id; verify fills it later
  preview: { truncateAtChars: 125 }, // UI cosmetic only
} as const satisfies PlatformData<typeof instagramSettingsSchema, typeof instagramChannelSettingsSchema>;

/**
 * Professional account types. Under Unified login a personal account is refused by Meta itself
 * (error #10, spec §2); the type is kept when Meta reports it.
 */
export const INSTAGRAM_PROFESSIONAL_ACCOUNT_TYPES = ['BUSINESS', 'MEDIA_CREATOR'] as const;
