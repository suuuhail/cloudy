/**
 * The sweeper (engine.md §13.5), every 30 s and once at startup before the dispatcher:
 *   - `dispatching` attempts older than 2 x their deadline become `unknown` and get a reconcile
 *     timer (the worker died between recording and classifying: the crash case);
 *   - prepare/commit jobs whose `engine_job` row went stale (2 x job timeout) are re-enqueued with
 *     the same token; safe because of I2-I5;
 *   - safety nets: a preparing delivery without a job, a publishing delivery with nothing that will
 *     move it, an unknown attempt without a reconcile timer;
 *   - old rate usage rows are pruned.
 */
import { sql } from 'kysely';
import { addSeconds } from './config';
import type { EngineCore } from './core';
import { enqueueDeliveryJob, resendDeliveryJob } from './jobs';
import { loadBundle } from './load';
import { ensureReconcileTimer } from './progress';

export interface SweepResult {
  staleAttempts: number;
  requeued: number;
  orphans: number;
  reconcileTimers: number;
}

/**
 * `startup`: this process just started, so no prepare/commit job of an earlier process can still be
 * running: every outstanding job row is re-enqueued now instead of after 2 x job timeout (safe
 * because of I2-I5; a single CloudClipp process runs the engine in M1).
 */
export async function sweep(core: EngineCore, opts: { startup?: boolean } = {}): Promise<SweepResult> {
  const r: SweepResult = { staleAttempts: 0, requeued: 0, orphans: 0, reconcileTimers: 0 };
  const now = core.now();
  const batch = core.opts.claimBatch;

  // 1. Stale dispatching attempts -> unknown + reconcile.
  const stale = await sql<{ id: string; delivery_id: string }>`
    select a.id, p.delivery_id
    from attempt a join part p on p.id = a.part_id and p.workspace_id = a.workspace_id
    where a.outcome = 'dispatching' and a.deadline_at + (a.deadline_at - a.dispatched_at) < ${now}
    order by a.dispatched_at, a.created_at, a.id
    limit ${batch}`.execute(core.db);
  for (const s of stale.rows) {
    const changed = await core.db
      .updateTable('attempt')
      .set({ outcome: 'unknown', error_kind: 'outcome_unknown', message: 'The worker stopped before the outcome was recorded; checking with the platform.' })
      .where('id', '=', s.id)
      .where('outcome', '=', 'dispatching')
      .executeTakeFirst();
    if (Number(changed.numUpdatedRows) !== 1) continue;
    r.staleAttempts++;
    const b = await loadBundle(core, s.delivery_id);
    const attempt = b?.parts.flatMap((p) => p.attempts).find((a) => a.id === s.id);
    if (b && attempt && b.delivery.state !== 'needs_review') {
      await core.db.transaction().execute(async (trx) => {
        await ensureReconcileTimer(core, trx, b, attempt);
        await trx.updateTable('delivery').set({ retry_at: null }).where('id', '=', b.delivery.id).where('state', '=', 'publishing').execute();
      });
    }
  }

  // 2. Jobs that disappeared (their row went stale): re-enqueue with the same token.
  const jobs = await core.db
    .selectFrom('engine_job')
    .selectAll()
    .$if(!opts.startup, (q) => q.where('stale_at', '<', now))
    .orderBy('enqueued_at')
    .orderBy('created_at')
    .limit(opts.startup ? 10_000 : batch)
    .execute();
  for (const j of jobs) {
    await core.db.transaction().execute(async (trx) => {
      const d = await trx.selectFrom('delivery').select(['state']).where('id', '=', j.delivery_id).executeTakeFirst();
      // A commit job also runs native-scheduling commits while the delivery is still `preparing`.
      const expected = j.phase === 'prepare' ? ['preparing'] : ['publishing', 'preparing'];
      if (!d || !expected.includes(d.state)) {
        await trx.deleteFrom('engine_job').where('delivery_id', '=', j.delivery_id).where('token', '=', j.token).execute();
        return;
      }
      await resendDeliveryJob(core, trx, j);
      r.requeued++;
    });
  }

  // 3a. preparing without a job (and not handed over for a native-scheduling commit, which the
  // dispatcher claims as a commit job when retry_at is set).
  const lostPrepare = await core.db
    .selectFrom('delivery as d')
    .select(['d.id', 'd.workspace_id', 'd.channel_id'])
    .where('d.state', '=', 'preparing')
    .where('d.retry_at', 'is', null)
    .where((eb) => eb.not(eb.exists(eb.selectFrom('engine_job as j').select('j.delivery_id').whereRef('j.delivery_id', '=', 'd.id'))))
    .orderBy('d.due_at')
    .orderBy('d.created_at')
    .limit(batch)
    .execute();
  for (const d of lostPrepare) {
    const ok = await core.db.transaction().execute(async (trx) => {
      const row = await trx.selectFrom('delivery').select(['id', 'workspace_id', 'channel_id', 'state', 'retry_at']).where('id', '=', d.id).forUpdate().skipLocked().executeTakeFirst();
      if (row?.state !== 'preparing' || row.retry_at !== null) return false;
      return enqueueDeliveryJob(core, trx, row, 'prepare');
    });
    if (ok) r.orphans++;
  }

  // 3b. publishing with nothing that will move it (no job, no wait, no open attempt, no reconcile timer).
  const stuck = await sql<{ id: string }>`
    select d.id from delivery d
    where d.state = 'publishing' and d.retry_at is null
      and not exists (select 1 from engine_job j where j.delivery_id = d.id)
      and not exists (select 1 from engine_timer t where t.delivery_id = d.id and t.kind = 'reconcile')
      and not exists (
        select 1 from part p join attempt a on a.part_id = p.id
        where p.delivery_id = d.id and a.outcome in ('dispatching', 'unknown'))
    order by d.due_at, d.created_at
    limit ${batch}`.execute(core.db);
  for (const s of stuck.rows) {
    const res = await core.db.updateTable('delivery').set({ retry_at: now }).where('id', '=', s.id).where('state', '=', 'publishing').where('retry_at', 'is', null).executeTakeFirst();
    if (Number(res.numUpdatedRows) === 1) r.orphans++;
  }

  // 3c. unknown attempts without a reconcile timer (a lost reconcile job).
  const unreconciled = await sql<{ attempt_id: string; delivery_id: string }>`
    select a.id as attempt_id, p.delivery_id from attempt a
    join part p on p.id = a.part_id and p.workspace_id = a.workspace_id
    join delivery d on d.id = p.delivery_id
    where a.outcome = 'unknown' and d.state <> 'needs_review'
      and d.state not in ('published', 'failed', 'missed', 'cancelled', 'partially_published')
      and not exists (select 1 from engine_timer t where t.delivery_id = p.delivery_id and t.kind = 'reconcile')
    order by a.dispatched_at, a.created_at
    limit ${batch}`.execute(core.db);
  for (const u of unreconciled.rows) {
    const b = await loadBundle(core, u.delivery_id);
    const attempt = b?.parts.flatMap((p) => p.attempts).find((a) => a.id === u.attempt_id);
    if (b && attempt) {
      await core.db.transaction().execute((trx) => ensureReconcileTimer(core, trx, b, attempt));
      r.reconcileTimers++;
    }
  }

  // 4. Rate usage older than two days is no longer needed by any rolling window we use.
  await core.db.deleteFrom('rate_usage').where('at', '<', addSeconds(now, -2 * 86_400)).execute();

  core.stats.sweeps++;
  return r;
}
