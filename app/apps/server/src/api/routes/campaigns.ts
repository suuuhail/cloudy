/**
 * Campaigns, docs/spec/campaigns.md. Labels only: nothing here reaches the publishing engine.
 *
 * GET    /api/campaigns             -> listCampaignsResponseSchema (selectable campaigns, by name)
 * POST   /api/campaigns             body createCampaignBodySchema -> 201 createCampaignResponseSchema
 *                                   (409 campaign_exists; 422 campaign_limit)
 * DELETE /api/campaigns/:id         -> 204 (leaves the selector; posts that carry it keep the label)
 * PUT    /api/pieces/:id/campaign   body setPieceCampaignBodySchema -> setPieceCampaignResponseSchema
 *                                   (allowed in every delivery state: it changes a label, not the post)
 *
 * Cleaning a campaign up (ADR 0019 §1, §2), session only, removed campaigns included:
 * GET    /api/campaigns/:id/clean-up     -> campaignCleanUpPreviewSchema (counts for the confirm dialogs)
 * POST   /api/campaigns/:id/cancel-posts -> cancelPostsResultSchema (the person's Cancel for every
 *                                         post of the campaign not yet posted)
 * POST   /api/campaigns/:id/remove-files -> removeCampaignFilesResultSchema (the same, then its files freed)
 */
import { Hono } from 'hono';
import {
  CAMPAIGN_LIMIT,
  campaignCleanUpPreviewSchema,
  cancelPostsResultSchema,
  createCampaignBodySchema,
  createCampaignResponseSchema,
  listCampaignsResponseSchema,
  removeCampaignFilesResultSchema,
  setPieceCampaignBodySchema,
  setPieceCampaignResponseSchema,
} from '@cloudclipp/shared';
import { campaignCleanUpPreview, CampaignNotFoundError, cancelCampaignPosts, removeCampaignFiles } from '../../campaign-clean-up';
import { addCampaign, assignCampaign, listCampaigns, removeCampaign, type AssignCampaignResult } from '../../campaigns';
import { serviceCore } from '../../engine/service';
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

/** A campaign the clean-up cannot find: 404, like every route here. */
async function orNotFound<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof CampaignNotFoundError) throw problems.notFound('Campaign');
    throw err;
  }
}

export function campaignRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();
  const core = serviceCore(deps);
  const log = deps.log.child({ component: 'campaign-clean-up' });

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

  r.get('/api/campaigns/:id/clean-up', async (c) => {
    const id = uuidParam(c, 'id');
    const workspaceId = c.var.workspaceId;
    const body = await orNotFound(() => withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => campaignCleanUpPreview(trx, workspaceId, id)));
    return respond(c, campaignCleanUpPreviewSchema, body);
  });

  r.post('/api/campaigns/:id/cancel-posts', async (c) => {
    const id = uuidParam(c, 'id');
    const body = await orNotFound(() => cancelCampaignPosts(core, deps.dbs.app, c.var.workspaceId, id, log));
    return respond(c, cancelPostsResultSchema, body);
  });

  r.post('/api/campaigns/:id/remove-files', async (c) => {
    const id = uuidParam(c, 'id');
    const body = await orNotFound(() => removeCampaignFiles(core, deps.dbs.app, deps.media, c.var.workspaceId, id, log, deps.now));
    return respond(c, removeCampaignFilesResultSchema, body);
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
