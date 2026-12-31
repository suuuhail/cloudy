/**
 * Pieces, first-run.md §8.
 *
 * POST  /api/pieces       body createPieceRequestSchema -> 201 createPieceResponseSchema
 *                         (piece + variants + deliveries + parts; server-side validation per target;
 *                         422 problem with `results` when a target is blocking and it is not a draft).
 *                         With a `clientRef` already used in this workspace: 200 and the post made
 *                         the first time (header x-cloudy-replayed: true), or 409
 *                         `client_ref_conflict` when the body differs (ADR 0011)
 * GET   /api/pieces/:id   -> pieceDetailResponseSchema
 * PATCH /api/pieces/:id   body patchPieceBodySchema -> pieceDetailResponseSchema
 *                         (engine.md §13.1; I7: 409 publishing_in_progress while in flight)
 * DELETE /api/pieces/:id  -> 204. Guests of the demo only (ADR 0023 §5); 404 for everyone else
 *
 * A guest's posts are text only and counted: see ../guest-rules.ts and auth/guest-posts.ts.
 *
 * The optional `campaignId` of both bodies is a label (docs/spec/campaigns.md). It is applied here,
 * in the same transaction, by campaigns.ts; the engine functions never see or act on it.
 *
 * API keys (ADR 0011). Both routes need the `drafts` scope (endpoints.ts). Giving a post a time
 * needs `schedule` as well, and so does any change to a post that is no longer a draft: a key
 * without `schedule` can prepare posts but never change what goes out or when. The `clientRef`
 * guard lives here, outside the engine, in the same transaction as the post it names.
 */
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import {
  createPieceRequestSchema,
  createPieceResponseSchema,
  patchPieceBodySchema,
  pieceDetailResponseSchema,
  REPLAYED_HEADER,
  textToDoc,
  type CreatePieceResponse,
  type PieceDetailResponse,
} from '@cloudclipp/shared';
import { deleteGuestPost, guestPostPlace } from '../../auth/guest-posts';
import { assignCampaign } from '../../campaigns';
import { withWorkspaceOn, type Trx } from '../../db/index';
import { isDuplicateKey } from '../../db/errors';
import { createPiece, patchPiece } from '../../engine/pieces';
import { serviceCore, ServiceError } from '../../engine/service';
import { pieceDetail } from '../../engine/views';
import { withSubmissions } from '../../submissions/store';
import { checkGuestPost, guestDemoEnded, guestPostLimit, tooManyAtOnce } from '../guest-rules';
import { requireKeyScope } from '../middleware';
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

/** The answer to a repeated `clientRef`: the post as it is now, in the shape POST /api/pieces gives. */
function replayResponse(detail: PieceDetailResponse): CreatePieceResponse {
  return {
    piece: detail.piece,
    results: detail.variants.map((v) => ({
      channelId: v.channelId,
      ok: true,
      deliveryId: detail.deliveries.find((d) => d.channel.id === v.channelId)?.id ?? null,
      variantId: v.id,
      validation: v.validation,
    })),
  };
}

type ClientRefLookup = { kind: 'none' } | { kind: 'same'; pieceId: string } | { kind: 'other'; pieceId: string };

async function findClientRef(trx: Trx, workspaceId: string, clientRef: string, bodyHash: string): Promise<ClientRefLookup> {
  const row = await trx
    .selectFrom('piece_client_ref')
    .select(['piece_id', 'body_hash'])
    .where('workspace_id', '=', workspaceId)
    .where('client_ref', '=', clientRef)
    .executeTakeFirst();
  if (!row) return { kind: 'none' };
  return row.body_hash === bodyHash ? { kind: 'same', pieceId: row.piece_id } : { kind: 'other', pieceId: row.piece_id };
}

function clientRefConflict(pieceId: string): ProblemError {
  return problems.conflict('This clientRef already names another post. Use a new clientRef, or change that post instead.', {
    code: 'client_ref_conflict',
    extra: { pieceId },
  });
}

export function pieceRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();
  const core = serviceCore(deps);

  r.post('/api/pieces', async (c) => {
    const { clientRef, doc, ...rest } = await parseJson(c, createPieceRequestSchema);
    const guest = c.var.guest;
    if (guest) checkGuestPost(guest, rest);
    // A program may send the text alone; the editor document is then built from it. A guest's
    // always is, so nothing can be stored in it that is not in the text.
    const body = { ...rest, doc: guest ? textToDoc(rest.text) : (doc ?? textToDoc(rest.text)) };
    if (body.schedule.mode !== 'draft') requireKeyScope(c, 'schedule', 'give a post a time');
    const workspaceId = c.var.workspaceId;
    // What the post was made from, to tell a repeat of the same request from another post.
    const bodyHash = clientRef === undefined ? null : createHash('sha256').update(JSON.stringify(body)).digest('hex');

    const replay = async (pieceId: string) => {
      const detail = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => pieceDetail(trx, workspaceId, pieceId));
      if (!detail) throw problems.notFound('Piece');
      c.header(REPLAYED_HEADER, 'true');
      return respond(c, createPieceResponseSchema, replayResponse(detail), 200);
    };

    try {
      const res = await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
        if (clientRef !== undefined && bodyHash !== null) {
          const known = await findClientRef(trx, workspaceId, clientRef, bodyHash);
          if (known.kind !== 'none') return known;
        }
        if (guest) {
          const place = await guestPostPlace(trx, { workspaceId, email: c.var.user.email });
          if (place === 'ended') throw guestDemoEnded();
          if (place === 'full') throw guestPostLimit();
        }
        const created = await createPiece(core, trx, { workspaceId, userId: c.var.user.id, source: c.var.apiKey ? 'api' : 'web' }, body);
        if (!created.created) return { kind: 'blocked' as const, results: created.results };
        if (clientRef !== undefined && bodyHash !== null) {
          // The unique key (workspace_id, client_ref) decides a race: the loser's whole
          // transaction, post included, is rolled back, and it answers as a repeat below.
          await trx.insertInto('piece_client_ref').values({ workspace_id: workspaceId, client_ref: clientRef, piece_id: created.piece.id, body_hash: bodyHash }).execute();
        }
        if (!body.campaignId) return { kind: 'created' as const, piece: created.piece, results: created.results };
        const labelled = await assignCampaign(trx, workspaceId, created.piece.id, body.campaignId);
        if (!labelled.ok) throw campaignProblem(labelled.reason);
        return { kind: 'created' as const, piece: { ...created.piece, campaign: labelled.campaign }, results: created.results };
      });
      if (res.kind === 'same') return await replay(res.pieceId);
      if (res.kind === 'other') throw clientRefConflict(res.pieceId);
      if (res.kind === 'blocked') {
        throw new ProblemError(422, 'Pre-flight failed', {
          detail: 'Fix the blocking problems before scheduling (or save as a draft).',
          code: 'preflight_blocking',
          extra: { results: res.results },
        });
      }
      return respond(c, createPieceResponseSchema, { piece: res.piece, results: res.results }, 201);
    } catch (err) {
      if (clientRef !== undefined && bodyHash !== null && isDuplicateKey(err)) {
        // Another request with this clientRef committed first.
        const known = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => findClientRef(trx, workspaceId, clientRef, bodyHash));
        if (known.kind === 'same') return replay(known.pieceId);
        if (known.kind === 'other') throw clientRefConflict(known.pieceId);
      }
      throw toServiceProblem(err);
    }
  });

  r.get('/api/pieces/:id', async (c) => {
    const id = uuidParam(c, 'id');
    const workspaceId = c.var.workspaceId;
    const detail = await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
      const d = await pieceDetail(trx, workspaceId, id);
      // Each delivery's Content Rewards submission (ADR 0013), from outside the engine.
      return d ? { ...d, deliveries: await withSubmissions(trx, workspaceId, d.deliveries) } : null;
    });
    if (!detail) throw problems.notFound('Piece');
    return respond(c, pieceDetailResponseSchema, detail);
  });

  r.patch('/api/pieces/:id', async (c) => {
    const id = uuidParam(c, 'id');
    const { doc, ...rest } = await parseJson(c, patchPieceBodySchema);
    const guest = c.var.guest;
    if (guest) checkGuestPost(guest, rest);
    // A guest's document is always built from the text, as above.
    const newDoc = guest ? (rest.text === undefined ? undefined : textToDoc(rest.text)) : doc;
    const body = { ...rest, ...(newDoc === undefined ? {} : { doc: newDoc }) };
    const workspaceId = c.var.workspaceId;
    if (body.schedule && body.schedule.mode !== 'draft') requireKeyScope(c, 'schedule', 'give a post a time');
    try {
      const detail = await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
        if (c.var.apiKey && !c.var.apiKey.scopes.includes('schedule')) {
          // Without `schedule`, a key may change a post only while every delivery of it is a draft.
          const out = await trx
            .selectFrom('delivery')
            .select('id')
            .where('workspace_id', '=', workspaceId)
            .where('piece_id', '=', id)
            .where('state', '!=', 'draft')
            .limit(1)
            .execute();
          if (out.length > 0) requireKeyScope(c, 'schedule', 'change a post that is no longer a draft');
        }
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

  r.delete('/api/pieces/:id', async (c) => {
    // Cloudy never deletes the record of a real post, so for anyone but a guest this does not exist.
    if (!c.var.guest) throw problems.notFound('Endpoint');
    const result = await deleteGuestPost(deps.dbs.app, { workspaceId: c.var.workspaceId, pieceId: uuidParam(c, 'id') });
    if (result === 'not_found') throw problems.notFound('Piece');
    if (result === 'in_flight') throw problems.conflict('This post is being published right now. Try again in a minute.', { code: 'publishing_in_progress' });
    if (result === 'busy') throw tooManyAtOnce();
    return c.body(null, 204);
  });

  return r;
}
