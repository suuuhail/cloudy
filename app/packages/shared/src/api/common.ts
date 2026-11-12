import { z } from 'zod';
import { CHANNEL_HEALTH } from '../ledger';

export const uuidSchema = z.uuid();
/** ISO 8601 instant with an offset (the server always sends UTC `Z`). */
export const isoDateTimeSchema = z.iso.datetime({ offset: true });
export const nullableIsoDateTime = isoDateTimeSchema.nullable();

/** Arbitrary JSON object (editor docs, probe data, settings). */
export const jsonObjectSchema = z.record(z.string(), z.unknown());

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const timeZoneSchema = z.string().min(1).max(64).refine(isValidTimeZone, 'Unknown IANA time zone');

/** RFC 9457 problem details (first-run.md §8). */
export const problemFieldErrorSchema = z.object({
  path: z.string(),
  message: z.string(),
  code: z.string().optional(),
});
export type ProblemFieldError = z.infer<typeof problemFieldErrorSchema>;

export const problemDetailsSchema = z.looseObject({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string().optional(),
  instance: z.string().optional(),
  /** Stable machine code, e.g. `publishing_in_progress`, `owner_exists`. */
  code: z.string().optional(),
  errors: z.array(problemFieldErrorSchema).optional(),
});
export type ProblemDetails = z.infer<typeof problemDetailsSchema>;

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** Pre-flight result for one rule (first-run.md §10). */
export const VALIDATION_STATUSES = ['pass', 'fixable', 'blocking'] as const;
export type ValidationStatus = (typeof VALIDATION_STATUSES)[number];

export const FIX_KINDS = ['image_convert', 'image_downscale', 'image_pad', 'video_transcode', 'video_remux'] as const;
export type FixKind = (typeof FIX_KINDS)[number];

export const validationFixSchema = z.object({
  kind: z.enum(FIX_KINDS),
  /** Rendition profile, e.g. `ig_image_jpeg`, `ig_reel_h264`, `yt_mp4`. */
  profile: z.string(),
  label: z.string(),
});

export const validationResultSchema = z.object({
  status: z.enum(VALIDATION_STATUSES),
  /** Rule id, e.g. `image.format`, `video.duration`, `text.caption.max`. */
  rule: z.string(),
  message: z.string(),
  fix: validationFixSchema.optional(),
  /** Asset the result is about, when it is about one. */
  assetId: uuidSchema.optional(),
  /** Field the result is about (for jumping to it in the composer). */
  field: z.string().optional(),
  /** Warnings that never block (e.g. "Will appear as a Short"). */
  severity: z.enum(['info', 'warning']).optional(),
});
export type ValidationResult = z.infer<typeof validationResultSchema>;

/** Worst status of a list (blocking > fixable > pass). */
export function worstValidationStatus(results: readonly { status: ValidationStatus }[]): ValidationStatus {
  if (results.some((r) => r.status === 'blocking')) return 'blocking';
  if (results.some((r) => r.status === 'fixable')) return 'fixable';
  return 'pass';
}

export const channelHealthSchema = z.enum(CHANNEL_HEALTH);

export const quotaSchema = z.object({
  used: z.number(),
  total: z.number(),
  resetAt: nullableIsoDateTime,
  /** e.g. "publishes in 24 h", "uploads today". */
  label: z.string(),
});
export type Quota = z.infer<typeof quotaSchema>;

/** Empty 204 responses. */
export const noContentSchema = z.undefined();
