/**
 * Notification projector (first-run.md §7): turns events into in-app notifications for every member
 * of the event's workspace (the owner in M1). Runs at the end of the engine's dispatcher tick.
 *
 * Reads events with `seq > outbox_cursor.last_seq` in seq order and advances the cursor in the same
 * transaction as the notification inserts. The cursor row is locked (`FOR UPDATE`) for the whole
 * run, so one projector works at a time, in any process; a notification that is already there for
 * an (event, user) pair is left alone, and `unique (event_id, user_id)` is the backstop. Outbox
 * gaps: an AUTO_INCREMENT value can commit after a larger one, so the projector stops at a gap
 * until it has been open for `gapWaitMs` (a rolled-back transaction leaves a permanent gap).
 *
 * The outbox is read across workspaces on purpose (one projector serves the whole install): that
 * read is the listed `acrossWorkspaces()` exemption of this file. Everything it then reads or
 * writes names the workspaces of those events.
 */
import type { Kysely } from 'kysely';
import { SANDBOX_PERMALINK, type NotificationLevel } from '@cloudclipp/shared';
import { acrossWorkspaces, dbNow, retryOnDeadlock, type Trx } from '../db/index';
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
    case 'delivery.published': {
      const permalink = str(p, 'permalink');
      return { title: `Published${on}`, body: permalink?.startsWith(SANDBOX_PERMALINK) ? 'It is in the Sandbox feed.' : (permalink ?? 'Your post is live.'), level: 'success' };
    }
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
    // Taking back a post the platform holds for its time (engine.md §13.3, ADR 0014).
    case 'delivery.taken_back':
      return { title: `Taken back${on}`, body: reason || 'The scheduled post was removed from the platform before its time.', level: 'success' };
    case 'delivery.take_back_failed':
      return { title: `Could not take it back${on}`, body: reason || 'The post stays scheduled on the platform and publishes at its time.', level: 'error' };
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
    case 'campaign.clips_low': {
      // The next-batch reminder (campaign-stock.ts, ADR 0012).
      const name = str(p, 'campaignName') ?? 'A campaign';
      const left = num(p, 'clipsLeft') ?? 0;
      if (left === 0) return { title: `${name}: no clips left to post`, body: 'Everything handed off has gone out. Make the next batch.', level: 'warning' };
      return { title: `${name}: ${left} clip${left === 1 ? '' : 's'} left to post`, body: 'Make the next batch now, so posting does not stop.', level: 'warning' };
    }
    // Content Rewards submissions (submissions/, ADR 0013).
    case 'submission.overdue': {
      const name = str(p, 'campaignName') ?? 'A campaign';
      return { title: `${name}: not submitted to Content Rewards yet`, body: `Submit it by hand while there is time: ${str(p, 'postUrl') ?? 'the post'} to ${str(p, 'campaignUrl') ?? 'its campaign'}`, level: 'warning' };
    }
    case 'submission.needs_you': {
      const name = str(p, 'campaignName') ?? 'A campaign';
      return { title: `${name}: a submission needs you`, body: str(p, 'reason') || 'Open Submissions to see why.', level: 'error' };
    }
    case 'submission.failed': {
      const name = str(p, 'campaignName') ?? 'A campaign';
      return { title: `${name}: Content Rewards did not take a clip`, body: str(p, 'reason') || 'Open Submissions to see why.', level: 'error' };
    }
    case 'submission.missed': {
      const name = str(p, 'campaignName') ?? 'A campaign';
      return { title: `${name}: a submission window was missed`, body: str(p, 'reason') || 'The post did not go in within its minutes.', level: 'error' };
    }
    case 'submission.signed_out':
      return { title: 'Sign in to Content Rewards again', body: 'Content Rewards signed Cloudy out. Run `cloudy-push cr-session` on your PC; submissions wait until then.', level: 'error' };
    case 'submission.session_ending': {
      const ends = str(p, 'endsAt');
      return { title: 'Your Content Rewards sign-in ends soon', body: `It ends ${ends ? `on ${ends.slice(0, 10)}` : 'in a few days'}. Run \`cloudy-push cr-session\` on your PC before then.`, level: 'warning' };
    }
    default:
      return null;
  }
}

/** The cursor row, locked until the transaction ends. Created on first use. */
async function lockCursor(trx: Trx): Promise<number> {
  const read = () => trx.selectFrom('outbox_cursor').select('last_seq').where('name', '=', PROJECTOR_CURSOR).forUpdate().executeTakeFirst();
  let cursor = await read();
  if (!cursor) {
    // Not a tenant table. If another projector creates the row at the same moment, this waits
    // for it and changes nothing.
    await trx.insertInto('outbox_cursor').values({ name: PROJECTOR_CURSOR, last_seq: 0 }).onDuplicateKeyUpdate({ name: PROJECTOR_CURSOR }).execute();
    cursor = await read();
  }
  if (!cursor) throw new Error('the projector cursor row is missing');
  return Number(cursor.last_seq);
}

/**
 * Projects pending events; returns how many events were processed. Database work only, so the
 * whole transaction runs again after a deadlock or a lock wait that timed out.
 */
export async function projectPendingEvents(db: Kysely<DB>, opts: { limit?: number; log?: Logger; gapWaitMs?: number } = {}): Promise<number> {
  const limit = opts.limit ?? 500;
  const gapWaitMs = opts.gapWaitMs ?? 30_000;
  return retryOnDeadlock(db, async (trx) => {
    let last = await lockCursor(trx);
    const events = await acrossWorkspaces({ reason: 'projector: reads the new events of every workspace from the outbox, in seq order', tables: ['event'] }, () =>
      trx.selectFrom('event').selectAll().where('seq', '>', last).orderBy('seq').limit(limit).execute(),
    );
    if (!events.length) return 0;

    // Stop at a gap younger than gapWaitMs (its transaction may still commit).
    const now = await dbNow(trx);
    const usable: EventRow[] = [];
    let expected = last + 1;
    for (const e of events) {
      if (Number(e.seq) !== expected && now.getTime() - e.created_at.getTime() < gapWaitMs) break;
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
    const channels = channelIds.length
      ? await trx.selectFrom('channel').select(['workspace_id', 'id', 'display_name']).where('workspace_id', 'in', workspaceIds).where('id', 'in', channelIds).execute()
      : [];
    // Keyed by workspace too: an event can only ever be given the name of a channel of its own workspace.
    const nameKey = (workspaceId: string, channelId: string): string => `${workspaceId}:${channelId}`;
    const names = new Map(channels.map((c) => [nameKey(c.workspace_id, c.id), c.display_name]));

    const rows: { workspace_id: string; event_id: string; user_id: string; title: string; body: string; level: NotificationLevel }[] = [];
    for (const e of usable) {
      const channelId = (e.payload as JsonObject).channelId;
      const text = describeEvent(e, { channelName: typeof channelId === 'string' ? names.get(nameKey(e.workspace_id, channelId)) : undefined });
      last = Number(e.seq);
      if (!text) continue;
      for (const m of members.filter((x) => x.workspace_id === e.workspace_id)) {
        rows.push({ workspace_id: e.workspace_id, event_id: e.id, user_id: m.user_id, title: text.title.slice(0, 200), body: text.body.slice(0, 2000), level: text.level });
      }
    }
    if (rows.length) {
      // Projecting an event twice must not duplicate a notification. An upsert is not used on a
      // tenant table (it changes whichever row holds the key): the pairs that are already there
      // are read first and left out. No other projector can add one meanwhile (the cursor lock).
      const eventIds = [...new Set(rows.map((r) => r.event_id))];
      const present = await trx.selectFrom('notification').select(['event_id', 'user_id']).where('workspace_id', 'in', workspaceIds).where('event_id', 'in', eventIds).execute();
      const have = new Set(present.map((n) => `${n.event_id}:${n.user_id}`));
      const fresh = rows.filter((r) => !have.has(`${r.event_id}:${r.user_id}`));
      if (fresh.length) await trx.insertInto('notification').values(fresh).execute();
    }
    await trx.updateTable('outbox_cursor').set({ last_seq: last }).where('name', '=', PROJECTOR_CURSOR).execute();
    opts.log?.debug({ events: usable.length, notifications: rows.length }, 'projected events');
    return usable.length;
  });
}
