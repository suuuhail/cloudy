/**
 * Deliveries, first-run.md §8.
 *
 * GET  /api/deliveries?from&to&state&channelId  -> listDeliveriesResponseSchema (calendar and list)
 * GET  /api/deliveries/:id                      -> deliveryDetailResponseSchema (attempts redacted)
 * POST /api/deliveries/:id/actions              body deliveryActionBodySchema -> deliveryActionResponseSchema
 *                                               (every action through the transition guard;
 *                                               summaries carry allowedActions())
 *
 * Each summary carries the post's Content Rewards submission, if any (ADR 0013; read from outside
 * the engine, by submissions/store.ts).
 *
 * An API key (ADR 0011) reads with `read`. With `schedule` it may publish now, reschedule,
 * unschedule and cancel. The other actions settle what the engine leaves to a person (a post
 * whose outcome is unclear, a missed one to resume, the rest of a thread to skip: engine.md I11),
 * so they need the signed-in user. A guest of the demo (ADR 0023) may publish now, reschedule (to a
 * time before the demo ends) and cancel.
 */
import { Hono } from 'hono';
import {
  deliveryActionBodySchema,
  deliveryActionResponseSchema,
  deliveryDetailResponseSchema,
  listDeliveriesQuerySchema,
  listDeliveriesResponseSchema,
  type DeliveryActionBody,
} from '@cloudclipp/shared';
import { withWorkspaceOn } from '../../db/index';
import type { JsonObject } from '../../db/types';
import { applyDeliveryAction } from '../../engine/actions';
import { serviceCore } from '../../engine/service';
import { attemptDto, channelDto, deliverySummaries, deliverySummary, partDto, stateChangeDto, validationList } from '../../engine/views';
import { deliveryHasFreedFile } from '../../media/index';
import { withSubmissions } from '../../submissions/store';
import { checkGuestAction } from '../guest-rules';
import { problems } from '../problem';
import type { AppDeps, AppEnv } from '../types';
import { parseJson, parseQuery, respond, uuidParam } from '../validate';
import { toServiceProblem } from './pieces';

/** The delivery actions a key with `schedule` may take. */
const KEY_ACTIONS: ReadonlySet<DeliveryActionBody['action']> = new Set(['publish_now', 'reschedule', 'unschedule', 'cancel']);

export function deliveryRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();
  const core = serviceCore(deps);

  r.get('/api/deliveries', async (c) => {
    const q = parseQuery(c, listDeliveriesQuerySchema);
    const workspaceId = c.var.workspaceId;
    const items = await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
      let query = trx.selectFrom('delivery').selectAll().where('workspace_id', '=', workspaceId);
      if (q.from) query = query.where('due_at', '>=', new Date(q.from));
      if (q.to) query = query.where('due_at', '<', new Date(q.to));
      if (q.state?.length) query = query.where('state', 'in', q.state);
      if (q.channelId) query = query.where('channel_id', '=', q.channelId);
      const rows = await query.orderBy('due_at').orderBy('id').limit(q.limit).execute();
      // Each post's Content Rewards submission (ADR 0013), from outside the engine.
      return withSubmissions(trx, workspaceId, await deliverySummaries(trx, workspaceId, rows));
    });
    return respond(c, listDeliveriesResponseSchema, { items });
  });

  r.get('/api/deliveries/:id', async (c) => {
    const id = uuidParam(c, 'id');
    const workspaceId = c.var.workspaceId;
    const body = await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
      const d = await trx.selectFrom('delivery').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', id).executeTakeFirst();
      if (!d) return null;
      const [summary, piece, channel, variant, parts, changes] = await Promise.all([
        deliverySummary(trx, workspaceId, d),
        trx.selectFrom('piece').select(['id', 'title', 'base_text']).where('workspace_id', '=', workspaceId).where('id', '=', d.piece_id).executeTakeFirstOrThrow(),
        trx.selectFrom('channel').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', d.channel_id).executeTakeFirstOrThrow(),
        trx.selectFrom('variant').select(['overrides', 'validation']).where('workspace_id', '=', workspaceId).where('piece_id', '=', d.piece_id).where('channel_id', '=', d.channel_id).executeTakeFirst(),
        trx.selectFrom('part').selectAll().where('workspace_id', '=', workspaceId).where('delivery_id', '=', d.id).orderBy('seq').execute(),
        trx.selectFrom('delivery_state_change').selectAll().where('workspace_id', '=', workspaceId).where('delivery_id', '=', d.id).orderBy('seq').execute(),
      ]);
      const attempts = parts.length
        ? await trx.selectFrom('attempt').selectAll().where('workspace_id', '=', workspaceId).where('part_id', 'in', parts.map((p) => p.id)).orderBy('dispatched_at').orderBy('attempt_no').execute()
        : [];
      const cred = channel.credential_id
        ? await trx.selectFrom('credential').select(['expires_at']).where('workspace_id', '=', workspaceId).where('id', '=', channel.credential_id).executeTakeFirst()
        : undefined;
      const overrides = (variant?.overrides ?? {}) as JsonObject;
      const [withSubmission] = await withSubmissions(trx, workspaceId, [summary]);
      return {
        delivery: withSubmission ?? summary,
        piece: { id: piece.id, title: piece.title, text: typeof overrides.text === 'string' ? overrides.text : piece.base_text },
        channel: channelDto(channel, cred?.expires_at ?? null),
        parts: parts.map(partDto),
        attempts: attempts.map(attemptDto),
        stateChanges: changes.map(stateChangeDto),
        validation: validationList(variant?.validation),
      };
    });
    if (!body) throw problems.notFound('Delivery');
    return respond(c, deliveryDetailResponseSchema, body);
  });

  r.post('/api/deliveries/:id/actions', async (c) => {
    const id = uuidParam(c, 'id');
    const body = await parseJson(c, deliveryActionBodySchema);
    if (c.var.apiKey && !KEY_ACTIONS.has(body.action)) {
      throw problems.forbidden('An API key cannot take this action. It is a decision for you in the app.', { code: 'key_not_allowed' });
    }
    if (c.var.guest) checkGuestAction(c.var.guest, body);
    const workspaceId = c.var.workspaceId;
    try {
      const delivery = await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
        // A post whose file was removed from the server (ADR 0018, 0019) cannot be sent again.
        if (body.action === 'publish_now' && (await deliveryHasFreedFile(trx, workspaceId, id))) {
          throw problems.conflict('The file of this post was removed from the server, so it cannot be published again. Upload the file again in a new post.', { code: 'media_freed' });
        }
        const row = await applyDeliveryAction(core, trx, { workspaceId }, id, body);
        return deliverySummary(trx, workspaceId, row);
      });
      return respond(c, deliveryActionResponseSchema, { delivery });
    } catch (err) {
      throw toServiceProblem(err);
    }
  });

  return r;
}
