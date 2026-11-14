/**
 * The sweeper (engine.md §13.5), every 30 s and once at startup before the dispatcher:
 *   - `dispatching` attempts older than 2 x their deadline become `unknown` and get a reconcile
 *     timer (the worker died between recording and classifying: the crash case);
 *   - prepare/commit jobs whose `engine_job` row went stale (2 x job timeout) are put back in the
 *     queue with the same token; safe because of I2-I5 (at startup: also the jobs of workers that
 *     are gone, see `sweep`);
 *   - safety nets: a preparing delivery without a job, a publishing delivery with nothing that will
 *     move it, an unknown attempt without a reconcile timer;
 *   - old rate usage rows are pruned.
 *
 * The sweeper never sends anything to a platform. Its five scans look across every workspace on
 * purpose (crash repair for the whole install); each row they find is then handled with its own
 * workspace id in every statement.
 */
import { sql, type Kysely } from 'kysely';
import { acrossWorkspaces, type DB } from '../db/index';
import { addSeconds } from './config';
import type { EngineCore } from './core';
import { engineTx } from './db';
import { enqueueDeliveryJob, resendDeliveryJob } from './jobs';
import { workerIsAlive } from './liveness';
import { loadBundle } from './load';
import { ensureReconcileTimer } from './progress';
import { lockDelivery } from './transition';

export interface SweepResult {
  staleAttempts: number;
  requeued: number;
  orphans: number;
  reconcileTimers: number;
}

/**
 * `startup`: this process just started. A prepare/commit job whose worker is gone is put back in
 * the queue now instead of after 2 x job timeout (safe because of I2-I5), and so is a job nobody
 * has claimed. The job a live worker of another process holds stays with that worker: it is
 * running it, and its `engine_job` row is what the commit caps count (engine.md §6). "Live" is
 * the worker's liveness lock (liveness.ts); once a claimed row has gone stale (2 x job timeout)
 * the row is put back whoever holds it, as in every sweep.
 */
export async function sweep(core: EngineCore, opts: { startup?: boolean } = {}): Promise<SweepResult> {
  const r: SweepResult = { staleAttempts: 0, requeued: 0, orphans: 0, reconcileTimers: 0 };
  const now = core.now();
  const batch = core.opts.claimBatch;

  // 1. Stale dispatching attempts -> unknown + reconcile. "Older than 2 x the deadline" is
  // deadline_at + (deadline_at - dispatched_at) < now. Two datetimes cannot be subtracted on MariaDB
  // (the result is a number, and the comparison is then silently never true), so the span is taken
  // with TIMESTAMPDIFF and added with TIMESTAMPADD. The first condition is implied by the second
  // and lets the (outcome, deadline_at) index narrow the read.
  const stale = await acrossWorkspaces({ reason: 'sweeper: finds attempts left dispatching by a dead worker, in every workspace', tables: ['attempt', 'part'] }, () =>
    sql<{ id: string; workspace_id: string; delivery_id: string }>`
      select a.id, a.workspace_id, p.delivery_id
      from attempt a join part p on p.id = a.part_id and p.workspace_id = a.workspace_id
      where a.outcome = 'dispatching'
        and a.deadline_at < ${now}
        and timestampadd(microsecond, timestampdiff(microsecond, a.dispatched_at, a.deadline_at), a.deadline_at) < ${now}
      order by a.dispatched_at, a.created_at, a.id
      limit ${batch}`.execute(core.db),
  );
  for (const s of stale.rows) {
    const changed = await core.db
      .updateTable('attempt')
      .set({ outcome: 'unknown', error_kind: 'outcome_unknown', message: 'The worker stopped before the outcome was recorded; checking with the platform.' })
      .where('id', '=', s.id)
      .where('workspace_id', '=', s.workspace_id)
      .where('outcome', '=', 'dispatching')
      .executeTakeFirst();
    if (Number(changed.numUpdatedRows) !== 1) continue;
    r.staleAttempts++;
    const b = await loadBundle(core, s.workspace_id, s.delivery_id);
    const attempt = b?.parts.flatMap((p) => p.attempts).find((a) => a.id === s.id);
    if (b && attempt && b.delivery.state !== 'needs_review') {
      await engineTx(core.db, async (trx) => {
        // The delivery row first, then the timer: the same order as commit and reconcile.
        await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
        await ensureReconcileTimer(core, trx, b, attempt);
        await trx.updateTable('delivery').set({ retry_at: null }).where('id', '=', b.delivery.id).where('workspace_id', '=', b.delivery.workspace_id).where('state', '=', 'publishing').execute();
      });
    }
  }

  // 2. Jobs that disappeared (their row went stale): back in the queue with the same token.
  const jobs = await acrossWorkspaces({ reason: 'sweeper: finds prepare and commit jobs whose worker died, in every workspace', tables: ['engine_job'] }, () =>
    core.db
      .selectFrom('engine_job')
      .selectAll()
      .$if(!opts.startup, (q) => q.where('stale_at', '<', now))
      .orderBy('enqueued_at')
      .orderBy('created_at')
      .limit(opts.startup ? 10_000 : batch)
      .execute(),
  );
  // Startup only: which claiming workers are alive (asked once per worker and sweep; a worker id
  // is never used twice, so a dead one stays dead).
  const liveWorkers = new Map<string, boolean>();
  const heldByLiveWorker = async (claimedBy: string | null, staleAt: Date): Promise<boolean> => {
    if (!opts.startup || claimedBy === null || staleAt.getTime() < now.getTime()) return false;
    let live = liveWorkers.get(claimedBy);
    if (live === undefined) {
      // If the server cannot say, the worker counts as gone: the job is put back, as before.
      live = await workerIsAlive(core.db as unknown as Kysely<DB>, claimedBy).catch(() => false);
      liveWorkers.set(claimedBy, live);
    }
    return live;
  };
  for (const j of jobs) {
    if (await heldByLiveWorker(j.claimed_by, j.stale_at)) continue;
    const resent = await engineTx(core.db, async (trx) => {
      if (opts.startup) {
        // The row may have been claimed (or finished) since it was listed: look again, holding it.
        const row = await trx
          .selectFrom('engine_job')
          .select(['claimed_by', 'stale_at'])
          .where('workspace_id', '=', j.workspace_id)
          .where('delivery_id', '=', j.delivery_id)
          .where('token', '=', j.token)
          .forUpdate()
          .executeTakeFirst();
        if (!row) return false;
        if (await heldByLiveWorker(row.claimed_by, row.stale_at)) return false;
      }
      const d = await trx.selectFrom('delivery').select(['state']).where('id', '=', j.delivery_id).where('workspace_id', '=', j.workspace_id).executeTakeFirst();
      // A commit job also runs native-scheduling commits while the delivery is still `preparing`.
      const expected = j.phase === 'prepare' ? ['preparing'] : ['publishing', 'preparing'];
      if (!d || !expected.includes(d.state)) {
        await trx.deleteFrom('engine_job').where('delivery_id', '=', j.delivery_id).where('workspace_id', '=', j.workspace_id).where('token', '=', j.token).execute();
        return false;
      }
      await resendDeliveryJob(core, trx, j);
      return true;
    });
    if (resent) r.requeued++;
  }

  // 3a. preparing without a job (and not handed over for a native-scheduling commit, which the
  // dispatcher claims as a commit job when retry_at is set).
  const lostPrepare = await acrossWorkspaces({ reason: 'sweeper: finds preparing deliveries that have no job, in every workspace', tables: ['delivery', 'engine_job'] }, () =>
    core.db
      .selectFrom('delivery as d')
      .select(['d.id', 'd.workspace_id', 'd.channel_id'])
      .where('d.state', '=', 'preparing')
      .where('d.retry_at', 'is', null)
      .where((eb) => eb.not(eb.exists(eb.selectFrom('engine_job as j').select('j.delivery_id').whereRef('j.delivery_id', '=', 'd.id').whereRef('j.workspace_id', '=', 'd.workspace_id'))))
      .orderBy('d.due_at')
      .orderBy('d.created_at')
      .limit(batch)
      .execute(),
  );
  for (const d of lostPrepare) {
    const ok = await engineTx(core.db, async (trx) => {
      const row = await trx
        .selectFrom('delivery')
        .select(['id', 'workspace_id', 'channel_id', 'state', 'retry_at'])
        .where('id', '=', d.id)
        .where('workspace_id', '=', d.workspace_id)
        .forUpdate()
        .skipLocked()
        .executeTakeFirst();
      if (row?.state !== 'preparing' || row.retry_at !== null) return false;
      return enqueueDeliveryJob(core, trx, row, 'prepare');
    });
    if (ok) r.orphans++;
  }

  // 3b. publishing with nothing that will move it (no job, no wait, no open attempt, no reconcile timer).
  const stuck = await acrossWorkspaces(
    { reason: 'sweeper: finds publishing deliveries that nothing will move, in every workspace', tables: ['delivery', 'engine_job', 'engine_timer', 'part', 'attempt'] },
    () =>
      sql<{ id: string; workspace_id: string }>`
        select d.id, d.workspace_id from delivery d
        where d.state = 'publishing' and d.retry_at is null
          and not exists (select 1 from engine_job j where j.delivery_id = d.id and j.workspace_id = d.workspace_id)
          and not exists (select 1 from engine_timer t where t.delivery_id = d.id and t.workspace_id = d.workspace_id and t.kind = 'reconcile')
          and not exists (
            select 1 from part p join attempt a on a.part_id = p.id and a.workspace_id = p.workspace_id
            where p.delivery_id = d.id and p.workspace_id = d.workspace_id and a.outcome in ('dispatching', 'unknown'))
        order by d.due_at, d.created_at
        limit ${batch}`.execute(core.db),
  );
  for (const s of stuck.rows) {
    const res = await core.db
      .updateTable('delivery')
      .set({ retry_at: now })
      .where('id', '=', s.id)
      .where('workspace_id', '=', s.workspace_id)
      .where('state', '=', 'publishing')
      .where('retry_at', 'is', null)
      .executeTakeFirst();
    if (Number(res.numUpdatedRows) === 1) r.orphans++;
  }

  // 3c. unknown attempts without a reconcile timer (a lost reconcile job).
  const unreconciled = await acrossWorkspaces(
    { reason: 'sweeper: finds unknown attempts that have no reconcile timer, in every workspace', tables: ['attempt', 'part', 'delivery', 'engine_timer'] },
    () =>
      sql<{ attempt_id: string; workspace_id: string; delivery_id: string }>`
        select a.id as attempt_id, a.workspace_id, p.delivery_id from attempt a
        join part p on p.id = a.part_id and p.workspace_id = a.workspace_id
        join delivery d on d.id = p.delivery_id and d.workspace_id = p.workspace_id
        where a.outcome = 'unknown' and d.state <> 'needs_review'
          and d.state not in ('published', 'failed', 'missed', 'cancelled', 'partially_published')
          and not exists (select 1 from engine_timer t where t.delivery_id = p.delivery_id and t.workspace_id = p.workspace_id and t.kind = 'reconcile')
        order by a.dispatched_at, a.created_at
        limit ${batch}`.execute(core.db),
  );
  for (const u of unreconciled.rows) {
    const b = await loadBundle(core, u.workspace_id, u.delivery_id);
    const attempt = b?.parts.flatMap((p) => p.attempts).find((a) => a.id === u.attempt_id);
    if (b && attempt) {
      await engineTx(core.db, async (trx) => {
        await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
        await ensureReconcileTimer(core, trx, b, attempt);
      });
      r.reconcileTimers++;
    }
  }

  // 4. Rate usage older than two days is no longer needed by any rolling window we use.
  await core.db.deleteFrom('rate_usage').where('at', '<', addSeconds(now, -2 * 86_400)).execute();

  core.stats.sweeps++;
  return r;
}
