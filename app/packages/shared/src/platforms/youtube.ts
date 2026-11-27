/**
 * YouTube platform data, transcribed from docs/spec/platforms/youtube.md (v1, 2026-11-11).
 * Items marked (verify) in the spec carry a `VERIFY:` comment here.
 */
import { z } from 'zod';
import { countCodePoints, countUtf8Bytes, hasAngleBrackets, youtubeTagsLength } from '../text';
import type { PlatformData } from './types';

const MB = 1024 * 1024;
const GB = 1024 * MB;

/** §5 limits. */
export const YOUTUBE_LIMITS = {
  titleMinChars: 1,
  titleMaxChars: 100,
  descriptionMaxBytes: 5000,
  tagsMaxLength: 500,
  defaultCategoryId: '22', // People & Blogs
  maxBytes: 256 * GB,
  maxDurationSec: 12 * 3600,
  unverifiedWarnDurationSec: 15 * 60, // VERIFY: unverified channels may be limited to 15 minutes
  shortsMaxDurationSec: 180,
  shortsWarnDurationSec: 175, // warn above 2:55
  recommendedMaxFps: 60,
  uploadsPerDay: 100, // per Google Cloud project, calendar day, resets at Pacific midnight (VERIFY)
  unitsPerDay: 10_000,
  resumableChunkBytes: 8 * MB, // multiple of 256 KiB except the last chunk
  accessTokenLifetimeSeconds: 3600,
  testingRefreshTokenLifetimeSeconds: 7 * 24 * 3600,
} as const;

/** Quota unit costs (§4). */
export const YOUTUBE_UNIT_COSTS = {
  'channels.list': 1,
  'playlistItems.list': 1,
  'videos.list': 1,
  'search.list': 100,
} as const;

export const YOUTUBE_PRIVACY = ['public', 'unlisted', 'private'] as const;
export type YoutubePrivacy = (typeof YOUTUBE_PRIVACY)[number];

export const YOUTUBE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
  // Only for taking back a video uploaded early for its publish time (platforms/youtube.md §3.1,
  // ADR 0014): the two above cannot delete a video.
  'https://www.googleapis.com/auth/youtube.force-ssl',
] as const;

/** The scope a take-back needs (videos.delete). A channel connected without it still uploads. */
export const YOUTUBE_MANAGE_SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';

const noAngleBrackets = (v: string) => !hasAngleBrackets(v);

export const youtubeTitleSchema = z
  .string()
  .trim()
  .refine((v) => countCodePoints(v) >= YOUTUBE_LIMITS.titleMinChars, 'Title is required')
  .refine((v) => countCodePoints(v) <= YOUTUBE_LIMITS.titleMaxChars, `Title must be at most ${YOUTUBE_LIMITS.titleMaxChars} characters`)
  .refine(noAngleBrackets, 'Title must not contain < or >');

export const youtubeDescriptionSchema = z
  .string()
  .refine((v) => countUtf8Bytes(v) <= YOUTUBE_LIMITS.descriptionMaxBytes, `Description must be at most ${YOUTUBE_LIMITS.descriptionMaxBytes} bytes`)
  .refine(noAngleBrackets, 'Description must not contain < or >');

export const youtubeTagsSchema = z
  .array(z.string().trim().min(1).refine(noAngleBrackets, 'Tags must not contain < or >'))
  .refine((tags) => youtubeTagsLength(tags) <= YOUTUBE_LIMITS.tagsMaxLength, `Tags must total at most ${YOUTUBE_LIMITS.tagsMaxLength} characters`);

/**
 * Per-variant post settings (ui.md §3.3). `madeForKids` is a required choice with no default
 * (COPPA, §5). `privacy` has no default either: the spec gives none, and an explicit choice is the
 * safe reading. Publish mode is derived from the piece schedule and privacy: see
 * `youtubeUsesNativeSchedule`.
 */
export const youtubeSettingsSchema = z.object({
  title: youtubeTitleSchema,
  /** Overrides the piece text as the description. */
  description: youtubeDescriptionSchema.optional(),
  tags: youtubeTagsSchema.default([]),
  categoryId: z.string().regex(/^\d+$/, 'Category must be a numeric id').default(YOUTUBE_LIMITS.defaultCategoryId),
  privacy: z.enum(YOUTUBE_PRIVACY),
  madeForKids: z.boolean({ error: 'Choose whether this video is made for kids' }),
});
export type YoutubeSettings = z.output<typeof youtubeSettingsSchema>;

/** Per-channel settings (connector-owned). */
export const youtubeChannelSettingsSchema = z.object({
  /** contentDetails.relatedPlaylists.uploads, used by reconcile lookups. */
  uploadsPlaylistId: z.string().optional(),
});

/** §3: scheduled + public uploads early with publishAt (native scheduling); everything else commits at due_at. */
export function youtubeUsesNativeSchedule(privacy: YoutubePrivacy, scheduleMode: 'now' | 'at' | 'draft'): boolean {
  return scheduleMode === 'at' && privacy === 'public';
}

/** §1: no API flag exists; a video of 3 minutes or less that is vertical or square becomes a Short. */
export function youtubeLikelyShort(video: { durationSec: number; width: number; height: number }): boolean {
  return video.durationSec <= YOUTUBE_LIMITS.shortsMaxDurationSec && video.height >= video.width;
}

/** Native-schedule prepare lead (§3): 60 min plus 1 min per (started) 100 MB. Otherwise the engine default (30 min). */
export function youtubePrepareLeadSeconds(totalBytes: number, nativeSchedule: boolean): number {
  if (!nativeSchedule) return 30 * 60;
  return 60 * 60 + 60 * Math.ceil(Math.max(0, totalBytes) / (100 * MB));
}

export const youtubePlatform = {
  id: 'youtube',
  name: 'YouTube',
  version: '1',
  connect: 'oauth2_pkce',
  appCredential: 'required',
  scopes: YOUTUBE_OAUTH_SCOPES,
  postTypes: [{ id: 'video', label: 'Video', media: { min: 1, max: 1, kinds: ['video'] } }],
  capabilities: {
    nativeSchedule: true,
    readBack: true,
    delete: false,
    metrics: false,
    altText: false,
    firstComment: false,
    threads: false,
  },
  text: {
    // The piece text (or its override) becomes the description.
    maxChars: YOUTUBE_LIMITS.descriptionMaxBytes,
    counting: 'bytes',
    fields: [
      {
        id: 'title',
        label: 'Title',
        min: YOUTUBE_LIMITS.titleMinChars,
        max: YOUTUBE_LIMITS.titleMaxChars,
        counting: 'chars',
        source: 'settings',
        settingsKey: 'title',
        required: true,
        forbidAngleBrackets: true,
      },
      {
        id: 'description',
        label: 'Description',
        max: YOUTUBE_LIMITS.descriptionMaxBytes,
        counting: 'bytes',
        source: 'piece_text',
        forbidAngleBrackets: true,
      },
      { id: 'tags', label: 'Tags', max: YOUTUBE_LIMITS.tagsMaxLength, counting: 'youtube_tags', source: 'settings', settingsKey: 'tags' },
    ],
  },
  mediaRules: {
    video: {
      video: {
        containers: ['mp4', 'mov', 'webm'],
        otherContainers: 'fixable', // e.g. AVI/MKV with unusual codecs -> transcode to MP4
        videoCodecs: ['h264', 'hevc', 'vp9', 'av1'],
        otherCodecs: 'fixable',
        maxBytes: YOUTUBE_LIMITS.maxBytes,
        maxDurationSec: YOUTUBE_LIMITS.maxDurationSec,
        warnDurationSec: YOUTUBE_LIMITS.unverifiedWarnDurationSec,
        hdr: 'pass', // YouTube accepts HDR and HEVC
        noAudio: 'pass',
        fixProfile: 'yt_mp4',
      },
    },
  },
  settingsSchema: youtubeSettingsSchema,
  channelSettingsSchema: youtubeChannelSettingsSchema,
  idempotency: 'container', // resumable-session status probe
  secondaryIdempotency: 'lookup', // uploads playlist, two absent reads
  prepareLeadSeconds: ({ media, nativeSchedule }) =>
    youtubePrepareLeadSeconds(
      media.reduce((sum, m) => sum + m.bytes, 0),
      nativeSchedule,
    ),
  rate: [
    { scope: 'app', op: 'upload', kind: 'calendar', capacity: YOUTUBE_LIMITS.uploadsPerDay, windowSeconds: 86_400, resetTz: 'America/Los_Angeles' },
    { scope: 'app', op: 'units', kind: 'calendar', capacity: YOUTUBE_LIMITS.unitsPerDay, windowSeconds: 86_400, resetTz: 'America/Los_Angeles' },
  ],
  token: {
    lifetimeSeconds: YOUTUBE_LIMITS.accessTokenLifetimeSeconds,
    refresh: 'oauth_refresh',
    skewSeconds: 300,
  },
  verifyDelays: [120, 86_400],
  apiVersion: { value: 'v3' },
  permalink: 'required', // https://youtu.be/{id}
} as const satisfies PlatformData<typeof youtubeSettingsSchema, typeof youtubeChannelSettingsSchema>;

export function youtubePermalink(videoId: string): string {
  return `https://youtu.be/${encodeURIComponent(videoId)}`;
}
