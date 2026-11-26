import { z } from 'zod';
import { ATTEMPT_OUTCOMES, ERROR_KINDS, PART_KINDS, PART_STATES, PIECE_SOURCES, VERIFICATION_STATES } from '../ledger';
import { CONNECTOR_IDS } from '../platforms/types';
import { DELIVERY_ACTIONS, DELIVERY_STATES, TRANSITION_ACTORS } from '../states';
import { isoDateTimeSchema, jsonObjectSchema, nullableIsoDateTime, uuidSchema, validationResultSchema } from './common';
import { assetSchema } from './media';
import { campaignRefSchema } from './campaigns';
import { deliverySubmissionSchema } from './clip-submissions';
import { channelSchema } from './channels';

export const deliveryStateSchema = z.enum(DELIVERY_STATES);
export const deliveryActionSchema = z.enum(DELIVERY_ACTIONS);

// ---------------------------------------------------------------- pieces

/** Composer schedule bar: post now, at a time, or save as draft. */
export const scheduleSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('now') }),
  z.object({ mode: z.literal('at'), at: isoDateTimeSchema }),
  z.object({ mode: z.literal('draft'), at: isoDateTimeSchema.optional() }),
]);
export type Schedule = z.infer<typeof scheduleSchema>;

export const pieceAssetInputSchema = z.object({
  assetId: uuidSchema,
  altText: z.string().max(1000).nullable().optional(),
  coverMs: z.number().int().min(0).nullable().optional(),
});
export type PieceAssetInput = z.infer<typeof pieceAssetInputSchema>;

export const variantOverridesSchema = z.object({
  /** Replaces the piece text for this channel. */
  text: z.string().max(100_000).optional(),
});
export type VariantOverrides = z.infer<typeof variantOverridesSchema>;

export const targetInputSchema = z.object({
  channelId: uuidSchema,
  overrides: variantOverridesSchema.default({}),
  /** Validated server-side against the connector's settings schema. */
  settings: jsonObjectSchema.default({}),
});
export type TargetInput = z.input<typeof targetInputSchema>;

/** POST /api/pieces */
export const createPieceBodySchema = z.object({
  title: z.string().trim().max(120).optional(),
  /** TipTap editor JSON. */
  doc: jsonObjectSchema,
  /** Plain text derived from the doc. */
  text: z.string().max(100_000),
  assets: z.array(pieceAssetInputSchema).max(20).default([]),
  targets: z.array(targetInputSchema).min(1).max(20),
  schedule: scheduleSchema,
  /** A label only (docs/spec/campaigns.md). Omitted or null means "None". */
  campaignId: uuidSchema.nullable().optional(),
});
export type CreatePieceBody = z.input<typeof createPieceBodySchema>;

/**
 * A program's own name for a post (ADR 0011), for example `thecube-sc26/01/yt-main`: letters,
 * digits and `. _ : / @ -`, starting with a letter or digit.
 */
export const clientRefSchema = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/, 'Use letters, digits and . _ : / @ - only, starting with a letter or digit');

/**
 * The body POST /api/pieces accepts: the piece itself, plus two things for programs (ADR 0011).
 * The server turns it into a `createPieceBodySchema` body before the engine sees it.
 *
 * - `doc` may be left out: the server then builds the editor document from `text`
 *   (`textToDoc`, one paragraph per line), so a program never needs the editor's format.
 * - `clientRef`: the same `clientRef` twice in one workspace gives back the post made the first
 *   time (200, header `x-cloudy-replayed: true`), never a second post. Sent again with a
 *   different body, it is refused (409 `client_ref_conflict`).
 */
export const createPieceRequestSchema = createPieceBodySchema.extend({
  doc: jsonObjectSchema.optional(),
  clientRef: clientRefSchema.optional(),
});
export type CreatePieceRequest = z.input<typeof createPieceRequestSchema>;

/** Set on a POST /api/pieces answer that gives back the post an earlier request with the same `clientRef` made. */
export const REPLAYED_HEADER = 'x-cloudy-replayed';

/**
 * An editor document holding `text`, one paragraph per line (a blank line is an empty
 * paragraph). The composer reads such a document back as the same text.
 */
export function textToDoc(text: string): { type: 'doc'; content: ({ type: 'paragraph' } | { type: 'paragraph'; content: { type: 'text'; text: string }[] })[] } {
  return {
    type: 'doc',
    content: text.split(/\r?\n/).map((line) => (line.length ? { type: 'paragraph' as const, content: [{ type: 'text' as const, text: line }] } : { type: 'paragraph' as const })),
  };
}

export const pieceSchema = z.object({
  id: uuidSchema,
  title: z.string().nullable(),
  doc: jsonObjectSchema,
  text: z.string(),
  contentVersion: z.number().int(),
  source: z.enum(PIECE_SOURCES),
  authorId: z.string().nullable(),
  /** A label only; never sent to a platform. */
  campaign: campaignRefSchema.nullable(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type Piece = z.infer<typeof pieceSchema>;

export const targetResultSchema = z.object({
  channelId: uuidSchema,
  ok: z.boolean(),
  deliveryId: uuidSchema.nullable(),
  variantId: uuidSchema.nullable(),
  validation: z.array(validationResultSchema),
});
export type TargetResult = z.infer<typeof targetResultSchema>;

/** 201 when created; 422 problem (with this body under `results`) when any target is blocking. */
export const createPieceResponseSchema = z.object({
  piece: pieceSchema,
  results: z.array(targetResultSchema),
});
export type CreatePieceResponse = z.infer<typeof createPieceResponseSchema>;

export const variantSchema = z.object({
  id: uuidSchema,
  channelId: uuidSchema,
  overrides: variantOverridesSchema,
  settings: jsonObjectSchema,
  settingsSchemaVersion: z.number().int(),
  validation: z.array(validationResultSchema),
});
export type Variant = z.infer<typeof variantSchema>;

export const pieceAssetSchema = z.object({
  asset: assetSchema,
  position: z.number().int(),
  altText: z.string().nullable(),
  coverMs: z.number().int().nullable(),
});

// ---------------------------------------------------------------- deliveries

export const deliveryChannelSummarySchema = z.object({
  id: uuidSchema,
  connectorId: z.enum(CONNECTOR_IDS),
  displayName: z.string(),
  handle: z.string().nullable(),
  avatarUrl: z.string().nullable(),
});

export const deliverySummarySchema = z.object({
  id: uuidSchema,
  pieceId: uuidSchema,
  channel: deliveryChannelSummarySchema,
  state: deliveryStateSchema,
  stateReason: z.string().nullable(),
  occurrenceAt: isoDateTimeSchema,
  prepareAt: isoDateTimeSchema,
  dueAt: isoDateTimeSchema,
  retryAt: nullableIsoDateTime,
  maxLatenessMinutes: z.number().int(),
  platformScheduled: z.boolean(),
  verification: z.enum(VERIFICATION_STATES),
  contentVersion: z.number().int(),
  /** Optimistic-lock version. */
  version: z.number().int(),
  publishedAt: nullableIsoDateTime,
  /** First characters of the effective text. */
  captionSnippet: z.string(),
  thumbnailAssetId: uuidSchema.nullable(),
  /** Root part permalink once live. */
  permalink: z.string().nullable(),
  anyPartLive: z.boolean(),
  /** A part is being committed or has an unknown attempt (I7). */
  inFlight: z.boolean(),
  /** From `allowedActions()` in this package. */
  allowedActions: z.array(deliveryActionSchema),
  /** The piece's campaign label, if any. */
  campaign: campaignRefSchema.nullable(),
  /** Its Content Rewards submission (ADR 0013), if any. Absent from older servers and from the engine's own summaries. */
  submission: deliverySubmissionSchema.nullish(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type DeliverySummary = z.infer<typeof deliverySummarySchema>;

/** GET /api/pieces/:id and PATCH /api/pieces/:id */
export const pieceDetailResponseSchema = z.object({
  piece: pieceSchema,
  assets: z.array(pieceAssetSchema),
  variants: z.array(variantSchema),
  deliveries: z.array(deliverySummarySchema),
});
export type PieceDetailResponse = z.infer<typeof pieceDetailResponseSchema>;

/** PATCH /api/pieces/:id (engine.md §13.1 and I7: refused with 409 `publishing_in_progress` while in flight). */
export const patchPieceBodySchema = z.object({
  /** Optimistic lock on the piece's content_version. */
  expectedContentVersion: z.number().int(),
  title: z.string().trim().max(120).nullable().optional(),
  doc: jsonObjectSchema.optional(),
  text: z.string().max(100_000).optional(),
  assets: z.array(pieceAssetInputSchema).max(20).optional(),
  targets: z.array(targetInputSchema).min(1).max(20).optional(),
  schedule: scheduleSchema.optional(),
  /** Omitted leaves the campaign as it is; null clears it. */
  campaignId: uuidSchema.nullable().optional(),
});
export type PatchPieceBody = z.input<typeof patchPieceBodySchema>;

/** Comma-separated or repeated `state` values. */
const stateListSchema = z
  .union([z.string(), z.array(z.string())])
  .transform((v) => (Array.isArray(v) ? v : v.split(',')).map((s) => s.trim()).filter(Boolean))
  .pipe(z.array(deliveryStateSchema));

/** GET /api/deliveries?from&to&state&channelId */
export const listDeliveriesQuerySchema = z.object({
  from: isoDateTimeSchema.optional(),
  to: isoDateTimeSchema.optional(),
  state: stateListSchema.optional(),
  channelId: uuidSchema.optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
});
export type ListDeliveriesQuery = z.input<typeof listDeliveriesQuerySchema>;

export const listDeliveriesResponseSchema = z.object({ items: z.array(deliverySummarySchema) });
export type ListDeliveriesResponse = z.infer<typeof listDeliveriesResponseSchema>;

export const partSchema = z.object({
  id: uuidSchema,
  seq: z.number().int(),
  kind: z.enum(PART_KINDS),
  state: z.enum(PART_STATES),
  delayAfterPrevSeconds: z.number().int(),
  platformId: z.string().nullable(),
  permalink: z.string().nullable(),
  acceptedAt: nullableIsoDateTime,
  preparedExpiresAt: nullableIsoDateTime,
});
export type Part = z.infer<typeof partSchema>;

/** Attempt rows as shown in the timeline (already redacted; never secrets). */
export const attemptSchema = z.object({
  id: uuidSchema,
  partId: uuidSchema,
  attemptNo: z.number().int(),
  outcome: z.enum(ATTEMPT_OUTCOMES),
  errorKind: z.enum(ERROR_KINDS).nullable(),
  platformCode: z.string().nullable(),
  message: z.string().nullable(),
  responseExcerpt: z.string().nullable(),
  dispatchedAt: isoDateTimeSchema,
  deadlineAt: isoDateTimeSchema,
  resolvedAt: nullableIsoDateTime,
  platformId: z.string().nullable(),
  permalink: z.string().nullable(),
});
export type Attempt = z.infer<typeof attemptSchema>;

export const stateChangeSchema = z.object({
  id: uuidSchema,
  fromState: deliveryStateSchema.nullable(),
  toState: deliveryStateSchema,
  reason: z.string().nullable(),
  actor: z.enum(TRANSITION_ACTORS),
  at: isoDateTimeSchema,
});
export type StateChange = z.infer<typeof stateChangeSchema>;

/** GET /api/deliveries/:id */
export const deliveryDetailResponseSchema = z.object({
  delivery: deliverySummarySchema,
  piece: z.object({ id: uuidSchema, title: z.string().nullable(), text: z.string() }),
  channel: channelSchema,
  parts: z.array(partSchema),
  attempts: z.array(attemptSchema),
  stateChanges: z.array(stateChangeSchema),
  validation: z.array(validationResultSchema),
});
export type DeliveryDetailResponse = z.infer<typeof deliveryDetailResponseSchema>;

/**
 * A permalink a person or a platform gives us: http(s) only. `z.url()` alone accepts any scheme
 * (javascript:, data:, file:), and permalinks are rendered as links in the delivery timeline.
 */
export const permalinkSchema = z.url({ protocol: /^https?$/ }).max(2048);

/** True when `v` is an http(s) URL we may store and render as a link. */
export function isSafePermalink(v: unknown): v is string {
  return typeof v === 'string' && permalinkSchema.safeParse(v).success;
}

/** POST /api/deliveries/:id/actions. Every action goes through the transition guard. */
export const deliveryActionBodySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('publish_now') }),
  z.object({ action: z.literal('reschedule'), at: isoDateTimeSchema }),
  z.object({ action: z.literal('cancel') }),
  z.object({ action: z.literal('unschedule') }),
  z.object({ action: z.literal('resolve_live'), permalink: permalinkSchema.optional() }),
  z.object({ action: z.literal('resolve_not_posted') }),
  z.object({ action: z.literal('resume') }),
  z.object({ action: z.literal('skip_remaining') }),
]);
export type DeliveryActionBody = z.infer<typeof deliveryActionBodySchema>;

export const deliveryActionResponseSchema = z.object({ delivery: deliverySummarySchema });
export type DeliveryActionResponse = z.infer<typeof deliveryActionResponseSchema>;
