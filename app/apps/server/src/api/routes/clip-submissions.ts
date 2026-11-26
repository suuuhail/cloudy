/**
 * Content Rewards submissions (ADR 0013, docs/spec/clip-submissions.md). **Users with Campaign
 * tools only**: for anyone else these routes do not exist (404, as for the Campaigns section).
 *
 * GET    /api/clip-submissions                -> listClipSubmissionsResponseSchema (key: read)
 * POST   /api/clip-submissions                body createClipSubmissionBodySchema -> 201 clipSubmissionResponseSchema
 *                                              ("Submit now"; 409 already_queued; 422 not_submittable, deadline_passed)
 * POST   /api/clip-submissions/:id/retry      -> clipSubmissionResponseSchema (key: submissions)
 * GET    /api/clip-submissions/:id/screenshot -> image/png (the signed-in browser)
 * PUT    /api/marketplace-session             body putMarketplaceSessionBodySchema -> marketplaceSessionResponseSchema
 *                                              (key: submissions; from `cloudy-push cr-session`)
 * DELETE /api/marketplace-session             -> 204
 *
 * The session is sealed by the vault and never returned: answers carry its dates only, and it is
 * never logged.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Hono } from 'hono';
import {
  clipSubmissionResponseSchema,
  createClipSubmissionBodySchema,
  listClipSubmissionsResponseSchema,
  marketplaceSessionResponseSchema,
  putMarketplaceSessionBodySchema,
} from '@cloudclipp/shared';
import { withWorkspaceOn } from '../../db/index';
import { deleteSession, getSessionView, saveSession } from '../../submissions/session';
import { getSubmission, listSubmissions, retrySubmission, screenshotOf, submitByHand, type SubmissionRefusal } from '../../submissions/store';
import { problems } from '../problem';
import type { AppDeps, AppEnv } from '../types';
import { parseJson, respond, uuidParam } from '../validate';
import { requireCampaignTools } from './campaign-details';

function refused(r: SubmissionRefusal): never {
  if (r.code === 'not_found') throw problems.notFound('Submission');
  if (r.code === 'already_queued') throw problems.conflict('This post already has a submission.', { code: 'already_queued' });
  throw problems.unprocessable(r.message, { code: r.code });
}

export function clipSubmissionRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();

  r.get('/api/clip-submissions', async (c) => {
    await requireCampaignTools(c, deps);
    const workspaceId = c.var.workspaceId;
    const data = await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
      const session = await getSessionView(trx, workspaceId);
      return { items: await listSubmissions(trx, workspaceId), session, lastRunAt: session?.lastUsedAt ?? null };
    });
    return respond(c, listClipSubmissionsResponseSchema, data);
  });

  r.post('/api/clip-submissions', async (c) => {
    await requireCampaignTools(c, deps);
    const body = await parseJson(c, createClipSubmissionBodySchema);
    const workspaceId = c.var.workspaceId;
    const res = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => submitByHand(trx, workspaceId, body.deliveryId, deps.now()));
    if (!res.ok) refused(res.refusal);
    c.var.log.info({ delivery_id: body.deliveryId, submission_id: res.submission.id }, 'submission queued by hand');
    return respond(c, clipSubmissionResponseSchema, { submission: res.submission }, 201);
  });

  r.post('/api/clip-submissions/:id/retry', async (c) => {
    await requireCampaignTools(c, deps);
    const id = uuidParam(c, 'id');
    const workspaceId = c.var.workspaceId;
    const res = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => retrySubmission(trx, workspaceId, id, deps.now()));
    if (!res.ok) refused(res.refusal);
    c.var.log.info({ submission_id: id }, 'submission tried again');
    return respond(c, clipSubmissionResponseSchema, { submission: res.submission });
  });

  r.get('/api/clip-submissions/:id/screenshot', async (c) => {
    await requireCampaignTools(c, deps);
    if (c.var.apiKey) throw problems.forbidden('An API key cannot use this endpoint. It needs the signed-in app.', { code: 'key_not_allowed' });
    const id = uuidParam(c, 'id');
    const workspaceId = c.var.workspaceId;
    const name = await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => ((await getSubmission(trx, workspaceId, id)) ? screenshotOf(trx, workspaceId, id) : null));
    if (!name || !/^[0-9a-f-]{36}\.png$/.test(name)) throw problems.notFound('Screenshot');
    let bytes: Buffer;
    try {
      bytes = await readFile(join(deps.config.dataDir, 'submissions', name));
    } catch {
      throw problems.notFound('Screenshot');
    }
    return c.body(new Uint8Array(bytes), 200, { 'content-type': 'image/png', 'cache-control': 'private, no-store' });
  });

  r.put('/api/marketplace-session', async (c) => {
    await requireCampaignTools(c, deps);
    const body = await parseJson(c, putMarketplaceSessionBodySchema);
    const workspaceId = c.var.workspaceId;
    const session = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => saveSession(trx, deps.vault, workspaceId, body.state, deps.now()));
    c.var.log.info({ site: body.site, cookies: body.state.cookies.length }, 'Content Rewards session saved');
    return respond(c, marketplaceSessionResponseSchema, { session });
  });

  r.delete('/api/marketplace-session', async (c) => {
    await requireCampaignTools(c, deps);
    const workspaceId = c.var.workspaceId;
    await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => deleteSession(trx, workspaceId));
    c.var.log.info('Content Rewards session removed');
    return c.body(null, 204);
  });

  return r;
}
