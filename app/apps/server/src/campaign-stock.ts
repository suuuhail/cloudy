/**
 * The next-batch reminder (ADR 0012, docs/spec/campaigns.md "Clips left and the next-batch
 * reminder"): how many clips of each campaign are still to be posted, and a notification when that
 * number falls to the campaign's reminder level, so the user makes the next batch before posting
 * stops.
 *
 * Outside `engine/`, like the rest of the campaign code: it reads pieces and deliveries and never
 * changes one. The cron publisher calls remindNextBatch() once a run (every minute); the
 * notification projector turns the event into a notification in the bell.
 */
import type { Kysely } from 'kysely';
import { countClipsLeft, readDetails } from './campaign-details';
import { acrossWorkspaces, withWorkspaceOn } from './db/index';
import type { DB } from './db/types';
import { emitEvent } from './events/index';

/** The event the reminder writes; the projector turns it into a notification. */
export const CLIPS_LOW_EVENT = 'campaign.clips_low';

export interface ReminderRun {
  /** Active campaigns with saved details that were looked at. */
  checked: number;
  /** Reminders written. */
  reminded: number;
}

/**
 * One pass over every active campaign whose details were saved:
 * - more clips left than its reminder level: the reminder is armed (`reminder_armed_at`);
 * - armed, and the clips left have fallen to the level: one `campaign.clips_low` event, and the
 *   reminder is disarmed until a new batch lifts the count above the level again.
 * A campaign switched off keeps its state and is not reminded of; reminder level 0 disarms it.
 */
export async function remindNextBatch(db: Kysely<DB>, now: Date): Promise<ReminderRun> {
  const found = await acrossWorkspaces({ reason: 'next-batch reminder: finds the active campaigns with saved details in every workspace', tables: ['campaign'] }, () =>
    db.selectFrom('campaign').select(['workspace_id', 'id']).where('active', '=', true).where('archived_at', 'is', null).where('details_updated_at', 'is not', null).execute(),
  );
  const byWorkspace = new Map<string, string[]>();
  for (const c of found) byWorkspace.set(c.workspace_id, [...(byWorkspace.get(c.workspace_id) ?? []), c.id]);

  let reminded = 0;
  for (const [workspaceId, ids] of byWorkspace) {
    reminded += await withWorkspaceOn(db, workspaceId, async (trx) => {
      // Read again in the workspace's own transaction: the user may have changed them meanwhile.
      const campaigns = await trx
        .selectFrom('campaign')
        .select(['id', 'name', 'active', 'details', 'details_updated_at', 'reminder_armed_at'])
        .where('workspace_id', '=', workspaceId)
        .where('id', 'in', ids)
        .where('archived_at', 'is', null)
        .execute();
      const left = await countClipsLeft(
        trx,
        workspaceId,
        campaigns.map((c) => c.id),
      );
      let written = 0;
      for (const c of campaigns) {
        if (!c.active) continue;
        const level = readDetails(c).details.remindAtClipsLeft;
        const total = left.get(c.id)?.total ?? 0;
        const arm = (armed: Date | null) => trx.updateTable('campaign').set({ reminder_armed_at: armed }).where('workspace_id', '=', workspaceId).where('id', '=', c.id).execute();
        if (level === 0 || total > level) {
          const wanted = level > 0;
          if (wanted !== (c.reminder_armed_at !== null)) await arm(wanted ? now : null);
          continue;
        }
        if (c.reminder_armed_at === null) continue;
        await emitEvent(trx, {
          type: CLIPS_LOW_EVENT,
          subjectKind: 'campaign',
          subjectId: c.id,
          workspaceId,
          payload: { campaignId: c.id, campaignName: c.name, clipsLeft: total, remindAt: level },
        });
        await arm(null);
        written++;
      }
      return written;
    });
  }
  return { checked: found.length, reminded };
}
