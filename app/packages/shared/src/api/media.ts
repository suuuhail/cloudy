import { z } from 'zod';
import { ASSET_KINDS, ASSET_STATUSES, RENDITION_STATUSES } from '../ledger';
import { CONNECTOR_IDS } from '../platforms/types';
import { isoDateTimeSchema, jsonObjectSchema, uuidSchema, validationResultSchema, VALIDATION_STATUSES } from './common';

const MB = 1024 * 1024;

/** Upload size caps (first-run.md §8). */
export const MEDIA_UPLOAD_LIMITS = {
  imageMaxBytes: 30 * MB,
  videoMaxBytes: 2 * 1024 * MB,
} as const;

/** Detected from magic bytes (first-run.md §10). */
export const ACCEPTED_IMAGE_MIME = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'] as const;
export const ACCEPTED_VIDEO_MIME = ['video/mp4', 'video/quicktime', 'video/webm'] as const;

/** Multipart field name of the file in POST /api/media. */
export const MEDIA_UPLOAD_FIELD = 'file';

export const assetSchema = z.object({
  id: uuidSchema,
  kind: z.enum(ASSET_KINDS),
  mime: z.string(),
  bytes: z.number().int(),
  originalName: z.string().nullable(),
  sha256: z.string(),
  status: z.enum(ASSET_STATUSES),
  /** Probe summary (sharp / ffprobe), see media/probe. */
  probe: jsonObjectSchema.nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  durationMs: z.number().int().nullable(),
  /** Authenticated bytes for in-app previews: GET /api/media/:id/content. */
  contentUrl: z.string(),
  createdAt: isoDateTimeSchema,
});
export type Asset = z.infer<typeof assetSchema>;

export const renditionSchema = z.object({
  id: uuidSchema,
  assetId: uuidSchema,
  profile: z.string(),
  status: z.enum(RENDITION_STATUSES),
  mime: z.string().nullable(),
  bytes: z.number().int().nullable(),
  probe: jsonObjectSchema.nullable(),
  error: z.string().nullable(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type Rendition = z.infer<typeof renditionSchema>;

/** One row of the pre-flight matrix (ui.md §3.3): an asset checked against one channel. */
export const channelMediaValidationSchema = z.object({
  channelId: uuidSchema,
  connectorId: z.enum(CONNECTOR_IDS),
  /** Post type the asset was checked for (e.g. `image`/`reel` for Instagram). */
  postTypeId: z.string(),
  status: z.enum(VALIDATION_STATUSES),
  results: z.array(validationResultSchema),
});
export type ChannelMediaValidation = z.infer<typeof channelMediaValidationSchema>;

/** POST /api/media (multipart, field `file`) and GET /api/media/:id */
export const mediaAssetResponseSchema = z.object({
  asset: assetSchema,
  renditions: z.array(renditionSchema),
  validation: z.array(channelMediaValidationSchema),
});
export type MediaAssetResponse = z.infer<typeof mediaAssetResponseSchema>;

/** POST /api/media/:id/fix */
export const mediaFixBodySchema = z.object({
  channelIds: z.array(uuidSchema).min(1).max(20),
});
export type MediaFixBody = z.infer<typeof mediaFixBodySchema>;

/** Renditions are produced by `cc.media` jobs; poll GET /api/media/:id until they are `ready`. */
export const mediaFixResponseSchema = z.object({
  renditions: z.array(renditionSchema),
});
export type MediaFixResponse = z.infer<typeof mediaFixResponseSchema>;

/**
 * How an upload is used, which decides whether DELETE /api/media/:id accepts it (the rules of
 * media/index.ts deleteAsset):
 * - `unused`: no post has it; it may be deleted;
 * - `in_use`: a post that is not finished has it (409 `asset_in_use`);
 * - `kept`: only finished posts have it; it is kept for their history (409 `asset_in_history`).
 */
export const MEDIA_USES = ['unused', 'in_use', 'kept', 'freed'] as const;
export type MediaUse = (typeof MEDIA_USES)[number];

/** Most uploads GET /api/media lists (the newest first). */
export const MEDIA_LIST_LIMIT = 2000;

/** One upload on the Media page, with what it takes in storage. */
export const mediaListItemSchema = z.object({
  id: uuidSchema,
  kind: z.enum(ASSET_KINDS),
  mime: z.string(),
  originalName: z.string().nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  durationMs: z.number().int().nullable(),
  /** The upload itself. */
  bytes: z.number().int(),
  /** Its fixed copies (renditions) and what they take. */
  copies: z.number().int(),
  copiesBytes: z.number().int(),
  /** Posts it is attached to. */
  posts: z.number().int(),
  use: z.enum(MEDIA_USES),
  /** When its bytes were removed (ADR 0018); null while it is kept. */
  freedAt: isoDateTimeSchema.nullable(),
  /** "Remove this campaign's files" marked it: it is removed once its posts are finished (ADR 0019 §2). */
  freeRequested: z.boolean(),
  /** The campaigns of the posts it is in (ids from `campaigns` of the list). */
  campaignIds: z.array(uuidSchema),
  contentUrl: z.string(),
  createdAt: isoDateTimeSchema,
});
export type MediaListItem = z.infer<typeof mediaListItemSchema>;

/** GET /api/media */
export const listMediaResponseSchema = z.object({
  items: z.array(mediaListItemSchema),
  /** Every upload of the workspace, including any past the list's limit. */
  total: z.object({ count: z.number().int(), bytes: z.number().int() }),
  /** True when older uploads were left out: only the newest MEDIA_LIST_LIMIT are listed. */
  more: z.boolean(),
  /** The storage meter (ADR 0009 §3): uploads plus fixed copies, against the cap (null: none). */
  storage: z.object({ usedBytes: z.number().int(), limitMb: z.number().int().nullable() }),
  /** Every campaign a listed upload's posts carry, removed ones included (for the filter). */
  campaigns: z.array(z.object({ id: uuidSchema, name: z.string(), removed: z.boolean() })),
  /** How long files stay (ADR 0019 §3). */
  retention: z.object({ keepDays: z.number().int() }),
});
export type ListMediaResponse = z.infer<typeof listMediaResponseSchema>;

/**
 * How many days files stay after their last post finished, and unused uploads after they were
 * uploaded, before Cloudy removes them by itself (ADR 0019 §3). 0: never.
 */
export const MEDIA_KEEP_DAYS_DEFAULT = 30;
export const MEDIA_KEEP_DAYS_MAX = 365;

export const mediaSettingsSchema = z.object({
  keepDays: z.number().int().min(0).max(MEDIA_KEEP_DAYS_MAX),
});
export type MediaSettings = z.infer<typeof mediaSettingsSchema>;
