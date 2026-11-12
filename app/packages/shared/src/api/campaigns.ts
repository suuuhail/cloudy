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
