/**
 * Notification projector (first-run.md §7): turns events into in-app notifications for every member
 * of the event's workspace (the owner in M1). Runs on the worker role from the engine's dispatcher
 * tick (and the `cc.outbox` job).
 *
 * Reads events with `seq > outbox_cursor.last_seq` in seq order and advances the cursor in the same
 * transaction as the notification inserts; `unique (event_id, user_id)` makes re-projection
 * harmless. Outbox gaps: an identity value can commit after a larger one, so the projector stops at
 * a gap until it has been open for `gapWaitMs` (a rolled-back transaction leaves a permanent gap).
 */
import { sql, type Kysely } from 'kysely';
import type { NotificationLevel } from '@cloudclipp/shared';
import type { DB, EventRow, JsonObject, JsonValue } from '../db/types';
import type { Logger } from '../log';

export const PROJECTOR_CURSOR = 'notifications';

export interface NotificationText {
  title: string;
  body: string;
  level: NotificationLevel;
}

function str(p: JsonObject, k: string): string | undefined {
  const v: JsonValue | undefined = p[k];
  return typeof v === 'string' && v !== '' ? v : undefined;
}
function num(p: JsonObject, k: string): number | undefined {
  const v: JsonValue | undefined = p[k];
  return typeof v === 'number' ? v : undefined;
}

/** Human text for an event, or null when it should not notify. `channelName` comes from the projector. */
export function describeEvent(event: Pick<EventRow, 'type' | 'payload'>, ctx: { channelName?: string } = {}): NotificationText | null {
  const p = (event.payload ?? {}) as JsonObject;
  const on = ctx.channelName ? ` on ${ctx.channelName}` : '';
  const reason = str(p, 'reason') ?? '';
  switch (event.type) {
    case 'delivery.published':
      return { title: `Published${on}`, body: str(p, 'permalink') ?? 'Your post is live.', level: 'success' };
    case 'delivery.partially_published':
      return { title: `Partly published${on}`, body: reason || 'Some parts are live; resume or stop from the delivery page.', level: 'warning' };
    case 'delivery.failed':
      return { title: `Post failed${on}`, body: reason || 'The platform refused the post.', level: 'error' };
    case 'delivery.missed': {
      if (str(p, 'digestId')) {
        if (p.digestFirst !== true) return null;
        const n = num(p, 'digestSize') ?? 2;
        return { title: `${n} posts were missed`, body: 'They were not published within their allowed lateness and will not be sent automatically. Open each one to publish it now.', level: 'error' };
      }
      return { title: `Post missed${on}`, body: reason || 'It was not published in time and will not be sent automatically.', level: 'error' };
    }
    case 'delivery.needs_review':
      return { title: `Check this post${on}`, body: reason || 'We could not confirm whether it was published. Tell us whether it is live.', level: 'warning' };
    case 'delivery.blocked':
      return { title: `Post blocked${on}`, body: reason || 'A pre-due check failed. Fix it before the due time.', level: 'warning' };
    case 'delivery.vanished':
      return { title: `Post no longer visible${on}`, body: reason || 'The platform no longer shows this post.', level: 'error' };
    case 'delivery.possible_duplicate':
      return { title: `Possible duplicate${on}`, body: 'A post we thought was not created showed up later. Check the channel for a duplicate.', level: 'error' };
    case 'channel.unhealthy': {
      const r = str(p, 'reason');
      if (r === 'precheck') return { title: `Upcoming post at risk${on}`, body: str(p, 'message') ?? 'A pre-due check failed.', level: 'warning' };
      if (r === 'quota_exhausted') return { title: `Platform limit reached${on}`, body: str(p, 'message') ?? 'Daily limit reached; posts wait for the reset.', level: 'warning' };
      if (r === 'platform_down') return { title: `Platform having trouble${on}`, body: 'Several attempts failed in a row; retrying automatically.', level: 'warning' };
      if (r === 'token_expiring') return { title: `Access expiring soon${on}`, body: `The access token expires ${str(p, 'expiresAt') ?? 'soon'}. Refresh or reconnect the channel.`, level: 'warning' };
      return { title: `Channel needs attention${on}`, body: r ?? 'Reconnect the channel.', level: 'error' };
    }
    case 'channel.recovered':
      return { title: `Channel healthy again${on}`, body: 'Publishing continues.', level: 'success' };
    default:
      return null;
  }
}

/** Projects pending events; returns how many events were processed. */
export async function projectPendingEvents(db: Kysely<DB>, opts: { limit?: number; log?: Logger; gapWaitMs?: number } = {}): Promise<number> {
  const limit = opts.limit ?? 500;
  const gapWaitMs = opts.gapWaitMs ?? 30_000;
  return db.transaction().execute(async (trx) => {
    await trx.insertInto('outbox_cursor').values({ name: PROJECTOR_CURSOR, last_seq: 0 }).onConflict((oc) => oc.column('name').doNothing()).execute();
    const cursor = await trx.selectFrom('outbox_cursor').select('last_seq').where('name', '=', PROJECTOR_CURSOR).forUpdate().executeTakeFirstOrThrow();
    let last = Number(cursor.last_seq);
    const events = await trx.selectFrom('event').selectAll().where('seq', '>', last).orderBy('seq').limit(limit).execute();
    if (!events.length) return 0;

    // Stop at a gap younger than gapWaitMs (its transaction may still commit).
    const nowRow = await sql<{ now: Date }>`select clock_timestamp() as now`.execute(trx);
    const dbNow = nowRow.rows[0]?.now ?? new Date();
    const usable: EventRow[] = [];
    let expected = last + 1;
    for (const e of events) {
      if (Number(e.seq) !== expected && dbNow.getTime() - e.created_at.getTime() < gapWaitMs) break;
      usable.push(e);
      expected = Number(e.seq) + 1;
    }
    if (!usable.length) return 0;

    const workspaceIds = [...new Set(usable.map((e) => e.workspace_id))];
    const members = await trx.selectFrom('member').select(['workspace_id', 'user_id']).where('workspace_id', 'in', workspaceIds).execute();
    const channelIds = [
      ...new Set(
        usable
          .map((e) => (e.payload as JsonObject).channelId)
          .filter((v): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v)),
      ),
    ];
    const channels = channelIds.length ? await trx.selectFrom('channel').select(['id', 'display_name']).where('id', 'in', channelIds).execute() : [];
    const names = new Map(channels.map((c) => [c.id, c.display_name]));

    const rows: { workspace_id: string; event_id: string; user_id: string; title: string; body: string; level: NotificationLevel }[] = [];
    for (const e of usable) {
      const channelId = (e.payload as JsonObject).channelId;
      const text = describeEvent(e, { channelName: typeof channelId === 'string' ? names.get(channelId) : undefined });
      last = Number(e.seq);
      if (!text) continue;
      for (const m of members.filter((x) => x.workspace_id === e.workspace_id)) {
        rows.push({ workspace_id: e.workspace_id, event_id: e.id, user_id: m.user_id, title: text.title.slice(0, 200), body: text.body.slice(0, 2000), level: text.level });
      }
    }
    if (rows.length) {
      await trx.insertInto('notification').values(rows).onConflict((oc) => oc.columns(['event_id', 'user_id']).doNothing()).execute();
    }
    await trx.updateTable('outbox_cursor').set({ last_seq: last }).where('name', '=', PROJECTOR_CURSOR).execute();
    opts.log?.debug({ events: usable.length, notifications: rows.length }, 'projected events');
    return usable.length;
  });
}
