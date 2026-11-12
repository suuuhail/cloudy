/**
 * LinkedIn platform data, transcribed from docs/spec/platforms/linkedin.md (v1, 2026-11-12).
 * Items marked (verify) in the spec carry a `VERIFY:` comment here.
 */
import { z } from 'zod';
import { countCodePoints } from '../text';
import type { PlatformData } from './types';

const KB = 1024;
const MB = 1024 * KB;
const DAY = 24 * 3600;

/** §6 limits. */
export const LINKEDIN_LIMITS = {
  textMinChars: 1,
  textMaxChars: 3000,
  multiImageMin: 2,
  multiImageMax: 20,
  imageMaxPixels: 36_152_320, // "fewer than"
  altTextMaxChars: 4086,
  altTextRecommendedChars: 120,
  videoMinBytes: 75 * KB,
  videoMaxBytes: 500 * MB,
  videoMinDurationSec: 3,
  videoMaxDurationSec: 30 * 60,
  videoWarnDurationSec: 15 * 60, // LinkedIn Help gives 15 minutes for member uploads
  videoMaxFps: 60,
  videoTitleMaxChars: 200, // our own cap; LinkedIn states none
  accessTokenLifetimeSeconds: 60 * DAY,
  publishBudgetPerDay: 30, // §7: keeps a day of posts inside the 150-calls-per-member allowance
  preparedMediaLifetimeSeconds: DAY, // VERIFY: LinkedIn does not say how long unused uploads stay valid
} as const;

export const LINKEDIN_POST_TYPES = ['text', 'image', 'images', 'video'] as const;
export type LinkedinPostType = (typeof LINKEDIN_POST_TYPES)[number];

export const LINKEDIN_VISIBILITY = ['PUBLIC', 'CONNECTIONS'] as const;
export type LinkedinVisibility = (typeof LINKEDIN_VISIBILITY)[number];

/** §2: `email` is not requested. */
export const LINKEDIN_OAUTH_SCOPES = ['openid', 'profile', 'w_member_social'] as const;
/** The permission that allows posting. */
export const LINKEDIN_POST_SCOPE = 'w_member_social';

/** §3 prepare leads: 0 for text, 2 minutes with images, 15 minutes for video. */
export const LINKEDIN_PREPARE_LEAD_SECONDS: Readonly<Record<LinkedinPostType, number>> = {
  text: 0,
  image: 2 * 60,
  images: 2 * 60,
  video: 15 * 60,
};

const altText = z.string().refine((v) => countCodePoints(v) <= LINKEDIN_LIMITS.altTextMaxChars, `at most ${LINKEDIN_LIMITS.altTextMaxChars} characters`);

/** Per-variant post settings. */
export const linkedinSettingsSchema = z.object({
  postType: z.enum(LINKEDIN_POST_TYPES),
  visibility: z.enum(LINKEDIN_VISIBILITY).default('PUBLIC'),
  /** Alt text per image asset id (overrides piece_asset.alt_text for this channel). */
  altTexts: z.record(z.uuid(), altText).optional(),
  /** Video posts: the title shown with the video. */
  videoTitle: z
    .string()
    .trim()
    .refine((v) => countCodePoints(v) <= LINKEDIN_LIMITS.videoTitleMaxChars, `at most ${LINKEDIN_LIMITS.videoTitleMaxChars} characters`)
    .optional(),
});
export type LinkedinSettings = z.output<typeof linkedinSettingsSchema>;

/** Per-channel settings (connector-owned). */
export const linkedinChannelSettingsSchema = z.object({
  /** `urn:li:person:{sub}`: the author of posts and the owner of uploads. */
  authorUrn: z.string().optional(),
});

// ------------------------------------------------------------------ text (§5)

/** Reserved characters of LinkedIn's "little text format": each is escaped with a backslash. */
const RESERVED = /[|{}@[\]()<>#\\*_~]/g;
/** `#word` at the start of the text or after a character that cannot be part of a word. */
const HASHTAG = /(^|[^\p{L}\p{N}_#])#([\p{L}\p{N}_]*\p{L}[\p{L}\p{N}_]*)/gu;

export function linkedinEscape(text: string): string {
  return text.replace(RESERVED, (c) => `\\${c}`);
}

/**
 * The `commentary` value for a post: reserved characters escaped, and each `#word` written as the
 * documented template `{hashtag|\#|word}` so it stays a hashtag. Mentions are not supported, so an
 * `@name` goes out as plain text.
 */
export function linkedinCommentary(text: string): string {
  let out = '';
  let last = 0;
  for (const m of text.matchAll(HASHTAG)) {
    const before = m[1] ?? '';
    const tag = m[2] ?? '';
    const hashAt = m.index + before.length;
    out += linkedinEscape(text.slice(last, hashAt));
    out += `{hashtag|\\#|${linkedinEscape(tag)}}`;
    last = hashAt + 1 + tag.length;
  }
  return out + linkedinEscape(text.slice(last));
}

/** §4: documented for `urn:li:ugcPost:` URNs. VERIFY: the same form for `urn:li:share:`. */
export function linkedinPermalink(postUrn: string): string {
  return `https://www.linkedin.com/feed/update/${postUrn}/`;
}

/** The author / owner URN for a member id (the OpenID Connect `sub`). VERIFY with a real account. */
export function linkedinPersonUrn(sub: string): string {
  return `urn:li:person:${sub}`;
}

// ------------------------------------------------------------------ media rules (§6)

const LI_IMAGE_RULES = {
  formats: ['jpeg', 'png', 'gif'],
  convertible: ['webp', 'heic'],
  fixProfile: 'li_image_jpeg',
} as const;

const LI_VIDEO_RULES = {
  containers: ['mp4'],
  otherContainers: 'fixable',
  // LinkedIn names the MP4 container only; H.264 is the safe reading, anything else is converted.
  videoCodecs: ['h264'],
  otherCodecs: 'fixable',
  maxFps: LINKEDIN_LIMITS.videoMaxFps,
  overMaxFps: 'fixable',
  minDurationSec: LINKEDIN_LIMITS.videoMinDurationSec,
  maxDurationSec: LINKEDIN_LIMITS.videoMaxDurationSec,
  warnDurationSec: LINKEDIN_LIMITS.videoWarnDurationSec,
  maxBytes: LINKEDIN_LIMITS.videoMaxBytes,
  hdr: 'pass',
  noAudio: 'pass',
  fixProfile: 'li_video_mp4',
} as const;

export const linkedinPlatform = {
  id: 'linkedin',
  name: 'LinkedIn',
  version: '1',
  connect: 'oauth2',
  appCredential: 'required',
  scopes: LINKEDIN_OAUTH_SCOPES,
  postTypes: [
    { id: 'text', label: 'Text', media: { min: 0, max: 0, kinds: [] } },
    { id: 'image', label: 'Image', media: { min: 1, max: 1, kinds: ['image'] } },
    { id: 'images', label: 'Images', media: { min: LINKEDIN_LIMITS.multiImageMin, max: LINKEDIN_LIMITS.multiImageMax, kinds: ['image'] } },
    { id: 'video', label: 'Video', media: { min: 1, max: 1, kinds: ['video'] } },
  ],
  capabilities: {
    nativeSchedule: false,
    readBack: false, // reading posts needs r_member_social, which is restricted
    delete: false,
    metrics: false,
    altText: true,
    firstComment: false,
    threads: false,
  },
  text: {
    maxChars: LINKEDIN_LIMITS.textMaxChars,
    // VERIFY: LinkedIn says "characters"; code points are counted.
    counting: 'chars',
    fields: [
      { id: 'text', label: 'Post text', min: LINKEDIN_LIMITS.textMinChars, max: LINKEDIN_LIMITS.textMaxChars, counting: 'chars', source: 'piece_text', required: true },
      { id: 'alt_text', label: 'Alt text', max: LINKEDIN_LIMITS.altTextMaxChars, counting: 'chars', source: 'settings', settingsKey: 'altTexts' },
      { id: 'title', label: 'Video title', max: LINKEDIN_LIMITS.videoTitleMaxChars, counting: 'chars', source: 'settings', settingsKey: 'videoTitle' },
    ],
  },
  mediaRules: {
    text: {},
    image: { image: LI_IMAGE_RULES },
    images: { image: LI_IMAGE_RULES },
    video: { video: LI_VIDEO_RULES },
  },
  settingsSchema: linkedinSettingsSchema,
  channelSettingsSchema: linkedinChannelSettingsSchema,
  // No idempotency key and no read-back: an unknown outcome goes to needs_review (engine.md §10).
  idempotency: 'none',
  prepareLeadSeconds: ({ postTypeId }) => LINKEDIN_PREPARE_LEAD_SECONDS[postTypeId as LinkedinPostType] ?? LINKEDIN_PREPARE_LEAD_SECONDS.video,
  rate: [{ scope: 'channel', op: 'publish', kind: 'calendar', capacity: LINKEDIN_LIMITS.publishBudgetPerDay, windowSeconds: 86_400, resetTz: 'UTC' }],
  token: {
    lifetimeSeconds: LINKEDIN_LIMITS.accessTokenLifetimeSeconds,
    refresh: 'none', // refresh tokens are for approved partners only
    warnBeforeExpirySeconds: [14 * DAY, 3 * DAY],
    skewSeconds: 300,
  },
  verifyDelays: [],
  apiVersion: { value: '202610' }, // runtime value: LINKEDIN_API_VERSION
  permalink: 'required', // https://www.linkedin.com/feed/update/{urn}/
  preview: { truncateAtChars: 210 }, // UI cosmetic only
} as const satisfies PlatformData<typeof linkedinSettingsSchema, typeof linkedinChannelSettingsSchema>;
