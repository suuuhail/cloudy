/**
 * Campaigns (docs/spec/campaigns.md): a name the owner puts on a post so reports and tools can
 * tell which campaign it belonged to. A campaign never changes what is published or when.
 */
import { z } from 'zod';
import { isoDateTimeSchema, uuidSchema } from './common';

export const CAMPAIGN_NAME_MAX = 80;
/** Most campaigns a workspace may keep in the selector. */
export const CAMPAIGN_LIMIT = 200;

/** A name as stored: trimmed, with runs of white space collapsed to one space. */
export function cleanCampaignName(name: string): string {
  return name.replace(/\s+/g, ' ').trim();
}

/** Two names are the same campaign when their keys match: letter case is ignored. */
export function campaignNameKey(name: string): string {
  return cleanCampaignName(name).toLowerCase();
}

export const campaignNameSchema = z
  .string()
  .transform(cleanCampaignName)
  .pipe(z.string().min(1, 'Give the campaign a name.').max(CAMPAIGN_NAME_MAX, `Keep the name to ${CAMPAIGN_NAME_MAX} characters.`));

/** A campaign that can be chosen in the selector. */
export const campaignSchema = z.object({
  id: uuidSchema,
  name: z.string(),
  createdAt: isoDateTimeSchema,
});
export type Campaign = z.infer<typeof campaignSchema>;

/**
 * The campaign carried by a piece or delivery. `removed` is true once the owner took it out of
 * the selector: the label stays on the posts that already had it.
 */
export const campaignRefSchema = z.object({
  id: uuidSchema,
  name: z.string(),
  removed: z.boolean(),
});
export type CampaignRef = z.infer<typeof campaignRefSchema>;

/** GET /api/campaigns */
export const listCampaignsResponseSchema = z.object({ items: z.array(campaignSchema) });
export type ListCampaignsResponse = z.infer<typeof listCampaignsResponseSchema>;

/** POST /api/campaigns */
export const createCampaignBodySchema = z.object({ name: campaignNameSchema });
export type CreateCampaignBody = z.input<typeof createCampaignBodySchema>;
export const createCampaignResponseSchema = z.object({ campaign: campaignSchema });
export type CreateCampaignResponse = z.infer<typeof createCampaignResponseSchema>;

/** PUT /api/pieces/:id/campaign. `null` means "None". */
export const setPieceCampaignBodySchema = z.object({ campaignId: uuidSchema.nullable() });
export type SetPieceCampaignBody = z.input<typeof setPieceCampaignBodySchema>;
export const setPieceCampaignResponseSchema = z.object({ campaign: campaignRefSchema.nullable() });
export type SetPieceCampaignResponse = z.infer<typeof setPieceCampaignResponseSchema>;

// ------------------------------------------------------------------------------------------------
// Cleaning a campaign up (ADR 0019 §1, §2): the person's own Cancel for every post of the campaign
// that has not gone out, and removing the campaign's files. Session only.
// ------------------------------------------------------------------------------------------------

/** GET /api/campaigns/:id/clean-up: what the two buttons would touch, for their confirm dialogs. */
export const campaignCleanUpPreviewSchema = z.object({
  campaign: z.object({ id: uuidSchema, name: z.string(), removed: z.boolean() }),
  posts: z.object({
    /** Posts not finished (every state but published, failed, missed and cancelled). */
    waiting: z.number().int(),
    /** Of them, with a time (scheduled and later states). */
    scheduled: z.number().int(),
    /** Of them, drafts (draft, changes requested). */
    drafts: z.number().int(),
    /** Already live (published or partly published): they stay live. */
    live: z.number().int(),
  }),
  files: z.object({
    /** Files of the campaign's posts that are still on the server. */
    count: z.number().int(),
    /** What the files that would go take, with their fixed copies (shared ones left out). */
    bytes: z.number().int(),
    /** Of them, files a post of another campaign (or of none) still waits on: they stay. */
    shared: z.number().int(),
  }),
});
export type CampaignCleanUpPreview = z.infer<typeof campaignCleanUpPreviewSchema>;

export const cancelPostsResultSchema = z.object({
  /** Cancelled at once. */
  cancelled: z.number().int(),
  /** Held by the platform for their time: being taken back first, then cancelled (ADR 0014). */
  takingBack: z.number().int(),
  /** Publishing right now: they stop after the current part. */
  stopping: z.number().int(),
  /** Not cancelled, with the reason; the person decides on the post's page. */
  refused: z.array(z.object({ deliveryId: uuidSchema, title: z.string().nullable(), reason: z.string() })),
});
export type CancelPostsResult = z.infer<typeof cancelPostsResultSchema>;

export const removeCampaignFilesResultSchema = cancelPostsResultSchema.extend({
  /** Files removed now. */
  freed: z.number().int(),
  freedBytes: z.number().int(),
  /** Files removed as soon as their posts finish (a take-back or a stop still running). */
  waiting: z.number().int(),
  /** Files a post of another campaign (or of none) still waits on: they stay. */
  shared: z.number().int(),
});
export type RemoveCampaignFilesResult = z.infer<typeof removeCampaignFilesResultSchema>;
