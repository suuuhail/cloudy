/**
 * Campaigns, docs/spec/campaigns.md. Labels only: nothing here reaches the publishing engine.
 *
 * GET    /api/campaigns             -> listCampaignsResponseSchema (selectable campaigns, by name)
 * POST   /api/campaigns             body createCampaignBodySchema -> 201 createCampaignResponseSchema
 *                                   (409 campaign_exists; 422 campaign_limit)
 * DELETE /api/campaigns/:id         -> 204 (leaves the selector; posts that carry it keep the label)
 * PUT    /api/pieces/:id/campaign   body setPieceCampaignBodySchema -> setPieceCampaignResponseSchema
 *                                   (allowed in every delivery state: it changes a label, not the post)
 */
import { Hono } from 'hono';
import {
  CAMPAIGN_LIMIT,
  createCampaignBodySchema,
  createCampaignResponseSchema,
  listCampaignsResponseSchema,
  setPieceCampaignBodySchema,
  setPieceCampaignResponseSchema,
} from '@cloudclipp/shared';
import { addCampaign, assignCampaign, listCampaigns, removeCampaign, type AssignCampaignResult } from '../../campaigns';
import { isUuid, retryOnDeadlock, withWorkspaceOn } from '../../db/index';
import { ProblemError, problems } from '../problem';
import type { AppDeps, AppEnv } from '../types';
import { parseJson, respond, uuidParam } from '../validate';

/** The problem for a campaign that cannot be put on a piece. Shared with the pieces routes. */
export function campaignProblem(reason: Exclude<AssignCampaignResult, { ok: true }>['reason']): ProblemError {
  if (reason === 'piece_not_found') return problems.notFound('Piece');
  if (reason === 'campaign_removed') {
    return problems.unprocessable('That campaign was removed from the list. Pick another, or None.', { code: 'campaign_removed', errors: [{ path: 'campaignId', message: 'This campaign was removed.' }] });
  }
  return problems.unprocessable('That campaign does not exist. Pick another, or None.', { code: 'campaign_not_found', errors: [{ path: 'campaignId', message: 'Unknown campaign.' }] });
}

export function campaignRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();

  r.get('/api/campaigns', async (c) => {
    const workspaceId = c.var.workspaceId;
    const items = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => listCampaigns(trx, workspaceId));
    return respond(c, listCampaignsResponseSchema, { items });
  });

  r.post('/api/campaigns', async (c) => {
    const body = await parseJson(c, createCampaignBodySchema);
    const workspaceId = c.var.workspaceId;
    if (!isUuid(workspaceId)) throw new Error('workspaceId must be a uuid');
    // Database work only: two requests adding the same name at once can meet as a deadlock
    // instead of a duplicate key; the second run then finds the name and answers "exists".
    const res = await retryOnDeadlock(deps.dbs.app, (trx) => addCampaign(trx, workspaceId, body.name));
    if (!res.ok) {
      if (res.reason === 'limit') throw problems.unprocessable(`You can keep up to ${CAMPAIGN_LIMIT} campaigns. Remove one you no longer use first.`, { code: 'campaign_limit' });
      throw problems.conflict('A campaign with that name is already in the list.', { code: 'campaign_exists', errors: [{ path: 'name', message: 'This name is already in the list.' }] });
    }
    return respond(c, createCampaignResponseSchema, { campaign: res.campaign }, 201);
  });

  r.delete('/api/campaigns/:id', async (c) => {
    const id = uuidParam(c, 'id');
    const workspaceId = c.var.workspaceId;
    const found = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => removeCampaign(trx, workspaceId, id, deps.now()));
    if (!found) throw problems.notFound('Campaign');
    return c.body(null, 204);
  });

  r.put('/api/pieces/:id/campaign', async (c) => {
    const id = uuidParam(c, 'id');
    const body = await parseJson(c, setPieceCampaignBodySchema);
    const workspaceId = c.var.workspaceId;
    const res = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => assignCampaign(trx, workspaceId, id, body.campaignId));
    if (!res.ok) throw campaignProblem(res.reason);
    return respond(c, setPieceCampaignResponseSchema, { campaign: res.campaign });
  });

  return r;
}
