/**
 * Campaign details (ADR 0012, docs/spec/campaigns.md "Campaign details"). **Users with Campaign
 * tools only**: for anyone else these routes do not exist (404, as for an unknown endpoint).
 *
 * GET /api/campaign-details              -> listCampaignDetailsResponseSchema (the selector's campaigns, by name)
 * GET /api/campaign-details/:id          -> campaignDetailResponseSchema
 * PUT /api/campaign-details/:id          body putCampaignDetailsBodySchema -> campaignDetailResponseSchema
 *                                          (422 channel_not_found, channel_not_routed, one_per_platform)
 * PUT /api/campaign-details/:id/active   body setCampaignActiveBodySchema -> campaignDetailResponseSchema
 * PUT /api/campaign-details/:id/auto-submit body setAutoSubmitBodySchema -> campaignDetailResponseSchema
 *                                          (ADR 0013; 422 not_submittable when the details do not allow it)
 *
 * Adding and removing a campaign stay POST and DELETE /api/campaigns. API keys may read (scope
 * `read`); only the signed-in browser changes details or the Active switch.
 */
import { Hono, type Context } from 'hono';
import { campaignDetailResponseSchema, listCampaignDetailsResponseSchema, putCampaignDetailsBodySchema, setAutoSubmitBodySchema, setCampaignActiveBodySchema } from '@cloudclipp/shared';
import { hasCampaignTools } from '../../auth/campaign-tools';
import { getCampaignDetails, listCampaignDetails, saveCampaignDetails, setCampaignActive, setCampaignAutoSubmit } from '../../campaign-details';
import { withWorkspaceOn } from '../../db/index';
import { problems } from '../problem';
import { parseJson, respond, uuidParam } from '../validate';
import type { AppDeps, AppEnv } from '../types';

/** 404 unless the caller may use the Campaigns section (ADR 0012 §1). */
export async function requireCampaignTools(c: Context<AppEnv>, deps: Pick<AppDeps, 'dbs'>): Promise<void> {
  if (!(await hasCampaignTools(deps.dbs.app, c.var.user.id))) throw problems.notFound('Endpoint');
}

export function campaignDetailRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();

  r.get('/api/campaign-details', async (c) => {
    await requireCampaignTools(c, deps);
    const workspaceId = c.var.workspaceId;
    const items = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => listCampaignDetails(trx, workspaceId));
    return respond(c, listCampaignDetailsResponseSchema, { items });
  });

  r.get('/api/campaign-details/:id', async (c) => {
    await requireCampaignTools(c, deps);
    const id = uuidParam(c, 'id');
    const workspaceId = c.var.workspaceId;
    const campaign = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => getCampaignDetails(trx, workspaceId, id));
    if (!campaign) throw problems.notFound('Campaign');
    return respond(c, campaignDetailResponseSchema, { campaign });
  });

  r.put('/api/campaign-details/:id', async (c) => {
    await requireCampaignTools(c, deps);
    const id = uuidParam(c, 'id');
    const body = await parseJson(c, putCampaignDetailsBodySchema);
    const workspaceId = c.var.workspaceId;
    const res = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => saveCampaignDetails(trx, workspaceId, id, body.details, deps.now()));
    if (!res.ok) {
      if (res.refusal.code === 'campaign_not_found') throw problems.notFound('Campaign');
      throw problems.unprocessable(res.refusal.message, { code: res.refusal.code, errors: [{ path: res.refusal.path, message: res.refusal.message }] });
    }
    c.var.log.info({ campaign_id: id }, 'campaign details saved');
    return respond(c, campaignDetailResponseSchema, { campaign: res.campaign });
  });

  r.put('/api/campaign-details/:id/active', async (c) => {
    await requireCampaignTools(c, deps);
    const id = uuidParam(c, 'id');
    const body = await parseJson(c, setCampaignActiveBodySchema);
    const workspaceId = c.var.workspaceId;
    const campaign = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => setCampaignActive(trx, workspaceId, id, body.active, deps.now()));
    if (!campaign) throw problems.notFound('Campaign');
    c.var.log.info({ campaign_id: id, active: body.active }, 'campaign active switch set');
    return respond(c, campaignDetailResponseSchema, { campaign });
  });

  r.put('/api/campaign-details/:id/auto-submit', async (c) => {
    await requireCampaignTools(c, deps);
    const id = uuidParam(c, 'id');
    const body = await parseJson(c, setAutoSubmitBodySchema);
    const workspaceId = c.var.workspaceId;
    const res = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => setCampaignAutoSubmit(trx, workspaceId, id, body, deps.now()));
    if (res === null) throw problems.notFound('Campaign');
    if (res === 'not_submittable') {
      throw problems.unprocessable('Its details must say marketplace "Content Rewards", give its Content Rewards campaign link and the gate "link submitted after posting", and list Instagram, YouTube or Facebook as "Cloudy posts it".', {
        code: 'not_submittable',
      });
    }
    c.var.log.info({ campaign_id: id, on: body.on, dry_run: body.dryRun }, 'campaign submit automatically set');
    return respond(c, campaignDetailResponseSchema, { campaign: res });
  });

  return r;
}
