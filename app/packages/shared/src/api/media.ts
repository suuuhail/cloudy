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
