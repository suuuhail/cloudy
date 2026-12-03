/**
 * Old post records (ADR 0019 §4), once a day from maintenance/daily.ts.
 *
 * A post that finished more than 30 days ago (published, failed or cancelled, by the delivery
 * row's last change) keeps its row, its parts (the live post's id and link), its campaign, its
 * Content Rewards submission and its LAST state change. Its attempts (the request log), its other
 * state changes, its leftover engine jobs and timers and its finished take-back records go.
 * Missed posts keep everything: "Publish now" is still offered for them (engine.md §4).
 *
 * By age alone: events older than 30 days that the notification projector has read (their
 * notifications go with them: the foreign key cascades), expired connect links, expired sign-in
 * verifications, and reset links that expired or were used more than 30 days ago.
 *
 * The attempt, state-change and event tables are append-only; their delete guards open only for
 * `@cloudy_maintenance = 'on'`. It is set here on a connection of its own, opened for this run
 * and closed at the end, never on a pooled connection (test/integration/review-roles.test.ts).
 * Every statement on a tenant table names its workspace.
 *
 * This deletes ledger rows: the owner reviews it line by line before it is deployed.
 */
import type { Kysely } from 'kysely';
import { databaseInfoOf } from '../db/pool';
import type { DB } from '../db/types';
import { PROJECTOR_CURSOR } from '../events/projector';

/** How long finished posts keep their full records, and how old an event may get. */
export const RECORD_KEEP_DAYS = 30;
/** Finished states whose records are thinned out. Missed is left alone (see above). */
export const PRUNED_STATES = ['published', 'failed', 'cancelled'] as const;
const DAY_MS = 86_400_000;
/** Deliveries handled per step, and rows per delete statement. */
const CHUNK = 200;
const EVENT_BATCH = 1000;

export interface RecordsRemoved {
  attempts: number;
  stateChanges: number;
  jobs: number;
  timers: number;
  takeBacks: number;
  events: number;
  links: number;
  /** False when the time ran out; the next run goes on. */
  done: boolean;
}

const placeholders = (n: number): string => Array.from({ length: n }, () => '?').join(', ');

function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * Thins out the records of posts that finished more than RECORD_KEEP_DAYS ago, in the given
 * workspaces, and removes old events and expired links. Stops at `deadline` (epoch ms).
 */
export async function pruneOldRecords(db: Kysely<DB>, workspaceIds: readonly string[], now: Date, opts: { deadline: number }): Promise<RecordsRemoved> {
  const cutoff = new Date(now.getTime() - RECORD_KEEP_DAYS * DAY_MS);
  const out: RecordsRemoved = { attempts: 0, stateChanges: 0, jobs: 0, timers: 0, takeBacks: 0, events: 0, links: 0, done: true };
  const late = () => Date.now() >= opts.deadline;

  const conn = await databaseInfoOf(db).openDedicated({ applicationName: 'cloudy-housekeeping' });
  try {
    await conn.run("SET @cloudy_maintenance = 'on'");
    const cursor = await db.selectFrom('outbox_cursor').select('last_seq').where('name', '=', PROJECTOR_CURSOR).executeTakeFirst();

    for (const ws of workspaceIds) {
      const old = await db
        .selectFrom('delivery')
        .select('id')
        .where('workspace_id', '=', ws)
        .where('state', 'in', [...PRUNED_STATES])
        .where('updated_at', '<', cutoff)
        .orderBy('updated_at')
        .execute();
      for (const ids of chunks(old.map((d) => d.id), CHUNK)) {
        if (late()) return { ...out, done: false };
        const parts = await db.selectFrom('part').select('id').where('workspace_id', '=', ws).where('delivery_id', 'in', ids).execute();
        if (parts.length) {
          const attempts = await db.selectFrom('attempt').select('id').where('workspace_id', '=', ws).where('part_id', 'in', parts.map((p) => p.id)).execute();
          for (const batch of chunks(attempts.map((a) => a.id), CHUNK)) {
            const r = await conn.run(`DELETE FROM attempt WHERE workspace_id = ? AND id IN (${placeholders(batch.length)})`, [ws, ...batch]);
            out.attempts += r.affectedRows;
          }
        }
        // Every state change but the last one of each delivery (how it ended).
        const changes = await db.selectFrom('delivery_state_change').select(['id', 'delivery_id', 'seq']).where('workspace_id', '=', ws).where('delivery_id', 'in', ids).execute();
        const last = new Map<string, number>();
        for (const c of changes) last.set(c.delivery_id, Math.max(last.get(c.delivery_id) ?? 0, Number(c.seq)));
        const stale = changes.filter((c) => Number(c.seq) !== last.get(c.delivery_id)).map((c) => c.id);
        for (const batch of chunks(stale, CHUNK)) {
          const r = await conn.run(`DELETE FROM delivery_state_change WHERE workspace_id = ? AND id IN (${placeholders(batch.length)})`, [ws, ...batch]);
          out.stateChanges += r.affectedRows;
        }
        const jobs = await db.deleteFrom('engine_job').where('workspace_id', '=', ws).where('delivery_id', 'in', ids).executeTakeFirst();
        out.jobs += Number(jobs.numDeletedRows);
        const timers = await db.deleteFrom('engine_timer').where('workspace_id', '=', ws).where('delivery_id', 'in', ids).executeTakeFirst();
        out.timers += Number(timers.numDeletedRows);
        const takeBacks = await db.deleteFrom('take_back').where('workspace_id', '=', ws).where('delivery_id', 'in', ids).where('outcome', '<>', 'dispatching').executeTakeFirst();
        out.takeBacks += Number(takeBacks.numDeletedRows);
      }

      // Events the projector has read, older than the cutoff (their notifications cascade).
      if (cursor) {
        for (;;) {
          if (late()) return { ...out, done: false };
          const r = await conn.run('DELETE FROM event WHERE workspace_id = ? AND created_at < ? AND seq <= ? ORDER BY seq LIMIT ' + String(EVENT_BATCH), [ws, cutoff, cursor.last_seq]);
          out.events += r.affectedRows;
          if (r.affectedRows < EVENT_BATCH) break;
        }
      }

      const states = await db.deleteFrom('oauth_state').where('workspace_id', '=', ws).where('expires_at', '<', now).executeTakeFirst();
      out.links += Number(states.numDeletedRows);
    }

    // Install-wide sign-in rows: expired verifications, and reset links long expired or used.
    const verifications = await db.deleteFrom('verification').where('expiresAt', '<', now).executeTakeFirst();
    out.links += Number(verifications.numDeletedRows);
    const resets = await db
      .deleteFrom('password_reset_link')
      .where((eb) => eb.or([eb('expires_at', '<', cutoff), eb('used_at', '<', cutoff)]))
      .executeTakeFirst();
    out.links += Number(resets.numDeletedRows);
    return out;
  } finally {
    await conn.close();
  }
}
