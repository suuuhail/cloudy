/**
 * In-app notifications, first-run.md §8 (rows written by events/projector.ts).
 *
 * GET  /api/notifications?unread&limit  -> listNotificationsResponseSchema
 * POST /api/notifications/read          body markNotificationsReadBodySchema -> markNotificationsReadResponseSchema
 */
import { Hono } from 'hono';
import {
  EVENT_SUBJECT_KINDS,
  listNotificationsQuerySchema,
  listNotificationsResponseSchema,
  markNotificationsReadBodySchema,
  markNotificationsReadResponseSchema,
  type EventSubjectKind,
  type Notification,
} from '@cloudclipp/shared';
import { withWorkspaceOn } from '../../db/index';
import type { AppDeps, AppEnv } from '../types';
import { parseJson, parseQuery, respond } from '../validate';

const SUBJECT_KINDS = new Set<string>(EVENT_SUBJECT_KINDS);

export function notificationRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();

  r.get('/api/notifications', async (c) => {
    const q = parseQuery(c, listNotificationsQuerySchema);
    const workspaceId = c.var.workspaceId;
    const userId = c.var.user.id;
    const body = await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
      let query = trx
        .selectFrom('notification as n')
        .innerJoin('event as e', (j) => j.onRef('e.id', '=', 'n.event_id').onRef('e.workspace_id', '=', 'n.workspace_id'))
        .select(['n.id', 'n.event_id', 'n.title', 'n.body', 'n.level', 'n.read_at', 'n.created_at', 'e.subject_kind', 'e.subject_id'])
        .where('n.workspace_id', '=', workspaceId)
        .where('n.user_id', '=', userId);
      if (q.unread === true) query = query.where('n.read_at', 'is', null);
      if (q.unread === false) query = query.where('n.read_at', 'is not', null);
      const rows = await query.orderBy('n.created_at', 'desc').orderBy('n.id', 'desc').limit(q.limit).execute();
      const unread = await trx
        .selectFrom('notification')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('workspace_id', '=', workspaceId)
        .where('user_id', '=', userId)
        .where('read_at', 'is', null)
        .executeTakeFirst();
      const items: Notification[] = rows.map((n) => ({
        id: n.id,
        eventId: n.event_id,
        title: n.title,
        body: n.body,
        level: n.level,
        readAt: n.read_at ? n.read_at.toISOString() : null,
        createdAt: n.created_at.toISOString(),
        subject: n.subject_id && SUBJECT_KINDS.has(n.subject_kind) ? { kind: n.subject_kind as EventSubjectKind, id: n.subject_id } : null,
      }));
      return { items, unreadCount: Number(unread?.n ?? 0) };
    });
    return respond(c, listNotificationsResponseSchema, body);
  });

  r.post('/api/notifications/read', async (c) => {
    const body = await parseJson(c, markNotificationsReadBodySchema);
    const workspaceId = c.var.workspaceId;
    const userId = c.var.user.id;
    const updated = await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
      let q = trx.updateTable('notification').set({ read_at: deps.now() }).where('workspace_id', '=', workspaceId).where('user_id', '=', userId).where('read_at', 'is', null);
      if (body.ids) q = q.where('id', 'in', body.ids);
      const res = await q.executeTakeFirst();
      return Number(res.numUpdatedRows);
    });
    return respond(c, markNotificationsReadResponseSchema, { updated });
  });

  return r;
}
