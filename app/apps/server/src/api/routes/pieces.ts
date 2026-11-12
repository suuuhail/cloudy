/**
 * Pieces, first-run.md §8.
 *
 * POST  /api/pieces       body createPieceBodySchema -> 201 createPieceResponseSchema
 *                         (piece + variants + deliveries + parts; server-side validation per target;
 *                         422 problem with `results` when a target is blocking and it is not a draft)
 * GET   /api/pieces/:id   -> pieceDetailResponseSchema
 * PATCH /api/pieces/:id   body patchPieceBodySchema -> pieceDetailResponseSchema
 *                         (engine.md §13.1; I7: 409 publishing_in_progress while in flight)
 *
 * The optional `campaignId` of both bodies is a label (docs/spec/campaigns.md). It is applied here,
 * in the same transaction, by campaigns.ts; the engine functions never see or act on it.
 */
import { Hono } from 'hono';
import { createPieceBodySchema, createPieceResponseSchema, patchPieceBodySchema, pieceDetailResponseSchema } from '@cloudclipp/shared';
import { assignCampaign } from '../../campaigns';
import { withWorkspaceOn } from '../../db/index';
import { createPiece, patchPiece } from '../../engine/pieces';
import { serviceCore, ServiceError } from '../../engine/service';
import { pieceDetail } from '../../engine/views';
import { ProblemError, problems } from '../problem';
import type { AppDeps, AppEnv } from '../types';
import { parseJson, respond, uuidParam } from '../validate';
import { campaignProblem } from './campaigns';

export function toServiceProblem(err: unknown): unknown {
  if (err instanceof ServiceError) {
    return new ProblemError(err.status, err.title, {
      detail: err.message,
      code: err.code,
      ...(err.fieldErrors ? { errors: err.fieldErrors } : {}),
      ...(err.extra ? { extra: err.extra } : {}),
    });
  }
  return err;
}

export function pieceRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();
  const core = serviceCore(deps);

  r.post('/api/pieces', async (c) => {
    const body = await parseJson(c, createPieceBodySchema);
    const workspaceId = c.var.workspaceId;
    try {
      const res = await withWorkspaceOn(
        deps.dbs.app,
        workspaceId,
        async (trx) => {
          const created = await createPiece(core, trx, { workspaceId, userId: c.var.user.id, source: 'web' }, body);
          if (!created.created || !body.campaignId) return created;
          const labelled = await assignCampaign(trx, workspaceId, created.piece.id, body.campaignId);
          if (!labelled.ok) throw campaignProblem(labelled.reason);
          return { ...created, piece: { ...created.piece, campaign: labelled.campaign } };
        },
        { userId: c.var.user.id },
      );
      if (!res.created) {
        throw new ProblemError(422, 'Pre-flight failed', {
          detail: 'Fix the blocking problems before scheduling (or save as a draft).',
          code: 'preflight_blocking',
          extra: { results: res.results },
        });
      }
      return respond(c, createPieceResponseSchema, { piece: res.piece, results: res.results }, 201);
    } catch (err) {
      throw toServiceProblem(err);
    }
  });

  r.get('/api/pieces/:id', async (c) => {
    const id = uuidParam(c, 'id');
    const workspaceId = c.var.workspaceId;
    const detail = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => pieceDetail(trx, workspaceId, id));
    if (!detail) throw problems.notFound('Piece');
    return respond(c, pieceDetailResponseSchema, detail);
  });

  r.patch('/api/pieces/:id', async (c) => {
    const id = uuidParam(c, 'id');
    const body = await parseJson(c, patchPieceBodySchema);
    const workspaceId = c.var.workspaceId;
    try {
      const detail = await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
        const res = await patchPiece(core, trx, { workspaceId }, id, body);
        if (!res.ok) {
          throw new ProblemError(422, 'Pre-flight failed', {
            detail: 'Fix the blocking problems before scheduling (or save as a draft).',
            code: 'preflight_blocking',
            extra: { results: res.results },
          });
        }
        if (body.campaignId !== undefined) {
          const labelled = await assignCampaign(trx, workspaceId, id, body.campaignId);
          if (!labelled.ok) throw campaignProblem(labelled.reason);
        }
        return pieceDetail(trx, workspaceId, id);
      });
      if (!detail) throw problems.notFound('Piece');
      return respond(c, pieceDetailResponseSchema, detail);
    } catch (err) {
      throw toServiceProblem(err);
    }
  });

  return r;
}
