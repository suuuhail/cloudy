/**
 * Maintenance that rides on the publisher's run (ADR 0019 §5). Cloudy has no daily cron job, so
 * the cron publisher (cron/publisher.ts) calls runMaintenance() after the engine's minute, inside
 * the publisher lock; locally the server process calls it once a minute.
 *
 * - Every run: files that "Remove this campaign's files" marked are freed once their posts are
 *   finished (media/retention.ts).
 * - Once a day: files past their workspace's days are freed or deleted (media/retention.ts), and
 *   the records of posts that finished more than 30 days ago are thinned out
 *   (maintenance/housekeeping.ts). "A day" is 24 hours since the last daily run that finished
 *   (maintenance_run, name 'daily'); a run that stopped at its time budget leaves the mark alone,
 *   so the next run goes on.
 *
 * A failure here never stops publishing: the caller logs it and goes on.
 */
import type { Kysely } from 'kysely';
import type { DB } from '../db/types';
import type { Logger } from '../log';
import type { MediaService } from '../media/index';
import { freeRequestedFiles, sweepExpiredFiles } from '../media/retention';
import { pruneOldRecords, type RecordsRemoved } from './housekeeping';
import { acrossWorkspaces } from '../db/index';

export const DAILY_RUN = 'daily';
export const DAILY_EVERY_MS = 24 * 3600_000;
/** How long one run may spend on the daily work. */
export const DAILY_BUDGET_MS = 90_000;

export interface MaintenanceSummary {
  requestedFreed: number;
  daily: null | {
    filesFreed: number;
    filesDeleted: number;
    bytes: number;
    records: RecordsRemoved;
    done: boolean;
  };
}

/** Whether the daily work is due: never ran, or last finished more than a day ago. */
export async function dailyDue(db: Kysely<DB>, now: Date): Promise<boolean> {
  const row = await db.selectFrom('maintenance_run').select('last_run_at').where('name', '=', DAILY_RUN).executeTakeFirst();
  return !row?.last_run_at || now.getTime() - row.last_run_at.getTime() >= DAILY_EVERY_MS;
}

async function markDailyDone(db: Kysely<DB>, now: Date): Promise<void> {
  await db.insertInto('maintenance_run').values({ name: DAILY_RUN, last_run_at: now }).onDuplicateKeyUpdate({ last_run_at: now }).execute();
}

async function allWorkspaceIds(db: Kysely<DB>): Promise<string[]> {
  const rows = await acrossWorkspaces({ reason: 'housekeeping: lists every workspace to thin out its old post records', tables: ['workspace'] }, () =>
    db.selectFrom('workspace').select('id').orderBy('id').execute(),
  );
  return rows.map((r) => r.id);
}

export async function runMaintenance(
  deps: { db: Kysely<DB>; media: MediaService; log: Logger },
  opts: { now?: Date; budgetMs?: number } = {},
): Promise<MaintenanceSummary> {
  const now = opts.now ?? new Date();
  const { db, media, log } = deps;
  const requested = await freeRequestedFiles(db, media, log);
  const summary: MaintenanceSummary = { requestedFreed: requested.freed, daily: null };
  if (!(await dailyDue(db, now))) return summary;

  const deadline = Date.now() + (opts.budgetMs ?? DAILY_BUDGET_MS);
  const files = await sweepExpiredFiles(db, media, log, now, { deadline });
  const records = files.done
    ? await pruneOldRecords(db, await allWorkspaceIds(db), now, { deadline })
    : { attempts: 0, stateChanges: 0, jobs: 0, timers: 0, takeBacks: 0, events: 0, links: 0, done: false };
  const done = files.done && records.done;
  if (done) await markDailyDone(db, now);
  summary.daily = { filesFreed: files.freed, filesDeleted: files.deleted, bytes: files.bytes, records, done };
  log.info(
    {
      files_freed: files.freed,
      files_deleted: files.deleted,
      bytes: files.bytes,
      attempts: records.attempts,
      state_changes: records.stateChanges,
      events: records.events,
      jobs: records.jobs,
      timers: records.timers,
      take_backs: records.takeBacks,
      links: records.links,
      done,
    },
    'daily maintenance',
  );
  return summary;
}
