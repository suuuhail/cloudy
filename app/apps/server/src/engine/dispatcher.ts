/**
 * The dispatcher (engine.md §6): every tick (5 s, or on NOTIFY cc_wake) it
 *   1. turns everything past its lateness into missed / partially_published, with one digest alert
 *      per workspace (I11; engine.md §13.6);
 *   2. resumes paused deliveries whose channel was reconnected (§11.3);
 *   3. fires due timers (reconcile reads, verify reads, pre-due checks, blocked re-checks);
 *   4. claims scheduled deliveries at prepare time -> preparing + prepare job;
 *   5. claims ready deliveries at due time, retry_wait at retry time, publishing deliveries whose
 *      wait ended, and preparing deliveries handed over for a native-scheduling commit -> commit
 *      job, with at most 1 running commit per channel and 4 per workspace (applied in SQL before the
 *      claim limit), round-robin across workspaces (rank by due time, rank 1 of every workspace
 *      first);
 *   6. enqueues proactive credential refreshes (§11.4);
 *   7. projects new events into notifications.
 * Every claim locks its row with SKIP LOCKED and enqueues the job in the same transaction.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { DeliveryState } from '@cloudclipp/shared';
import { projectPendingEvents } from '../events/projector';
import { addSeconds } from './config';
import { connectorFor, type EngineCore } from './core';
import type { TimerKind } from './db';
import { enqueueDeliveryJob } from './jobs';
import { acceptedAtOf, latenessDeadline, partDeadline } from './progress';
import { loadBundle, openAttemptOf, partIsLive } from './load';
import { QUEUE_NAMES, type QueueName } from './queues';
import { lockDelivery, transition } from './transition';
import { toJson } from '../db/index';

export interface TickResult {
  missed: number;
  resumed: number;
  timers: number;
  prepares: number;
  commits: number;
  refreshes: number;
  notifications: number;
}

const LATE_STATES: readonly DeliveryState[] = ['scheduled', 'ready', 'blocked', 'retry_wait', 'paused'];

const TIMER_QUEUES: Readonly<Record<TimerKind, QueueName>> = {
  reconcile: QUEUE_NAMES.reconcile,
  verify: QUEUE_NAMES.verify,
  precheck: QUEUE_NAMES.precheck,
};

export async function tick(core: EngineCore): Promise<TickResult> {
  const r: TickResult = { missed: 0, resumed: 0, timers: 0, prepares: 0, commits: 0, refreshes: 0, notifications: 0 };
  r.missed = await latenessScan(core);
  r.resumed = await reconnectScan(core);
  r.timers = await fireTimers(core);
  r.prepares = await claimPrepares(core);
  r.commits = await claimCommits(core);
  r.refreshes = await claimRefreshes(core);
  r.notifications = await projectPendingEvents(core.deps.dbs.worker, { log: core.log, gapWaitMs: core.opts.projectorGapWaitMs });
  core.stats.ticks++;
  return r;
}

// ------------------------------------------------------------------------------------- lateness

async function latenessScan(core: EngineCore): Promise<number> {
  const now = core.now();
  const rows = await core.db
    .selectFrom('delivery')
    .select(['id', 'workspace_id'])
    .where('state', 'in', LATE_STATES)
    .where('platform_scheduled', '=', false)
    .where(sql<boolean>`due_at + make_interval(mins => max_lateness_minutes) < ${now}`)
    .orderBy('due_at')
    .orderBy('created_at')
    .limit(core.opts.claimBatch)
    .execute();
  if (!rows.length) return 0;
  // One digest alert per workspace when several posts are missed together (engine.md §13.6).
  const byWs = new Map<string, string[]>();
  for (const row of rows) byWs.set(row.workspace_id, [...(byWs.get(row.workspace_id) ?? []), row.id]);
  let n = 0;
  for (const [, ids] of byWs) {
    const digestId = ids.length > 1 ? randomUUID() : null;
    let first = true;
    for (const id of ids) {
      const b = await loadBundle(core, id);
      if (!b || !LATE_STATES.includes(b.delivery.state)) continue;
      // Parts with an open attempt are decided by reconcile, never by lateness.
      if (b.parts.some((p) => openAttemptOf(p))) continue;
      const pending = b.parts.filter((p) => !partIsLive(p) && p.row.state !== 'skipped');
      const firstPending = pending[0];
      const prev = firstPending ? b.parts.filter((p) => p.row.seq < firstPending.row.seq && p.row.state !== 'skipped').at(-1) : undefined;
      const deadline = firstPending ? partDeadline(b.delivery, prev ? acceptedAtOf(prev) : null, firstPending.row.delay_after_prev_seconds) : latenessDeadline(b.delivery);
      if (deadline.getTime() >= now.getTime()) continue;
      const live = b.parts.some(partIsLive);
      const done = await core.db.transaction().execute(async (trx) => {
        const d = await lockDelivery(trx, id, b.delivery.workspace_id);
        if (!d || d.state !== b.delivery.state) return false;
        const to: DeliveryState = live ? 'partially_published' : 'missed';
        // partially_published only from retry_wait / paused (engine.md §4).
        if (live && d.state !== 'retry_wait' && d.state !== 'paused') return false;
        const ok = await transition(trx, {
          delivery: d,
          to,
          trigger: 'lateness_exceeded',
          actor: 'engine',
          reason: live
            ? `Lateness (${d.max_lateness_minutes} min) ran out before the remaining parts went out.`
            : `Missed: not published within ${d.max_lateness_minutes} min of its due time (${d.due_at.toISOString()}). It will not be sent automatically.`,
          anyPartLive: live,
          at: now,
          set: { retry_at: null },
          eventPayload: digestId ? { digestId, digestSize: ids.length, digestFirst: first } : {},
        });
        if (ok) {
          await trx.deleteFrom('engine_timer').where('delivery_id', '=', d.id).where('kind', '=', 'precheck').execute();
        }
        return ok;
      });
      if (done) {
        first = false;
        n++;
        if (!live) core.stats.missed++;
      }
    }
  }
  return n;
}

// ------------------------------------------------------------------------------------- reconnect

async function reconnectScan(core: EngineCore): Promise<number> {
  const now = core.now();
  const rows = await core.db
    .selectFrom('delivery as d')
    .innerJoin('channel as c', (j) => j.onRef('c.id', '=', 'd.channel_id').onRef('c.workspace_id', '=', 'd.workspace_id'))
    .select(['d.id', 'd.workspace_id'])
    .where('d.state', '=', 'paused')
    .where('c.health', 'in', ['healthy', 'expiring'])
    .where('c.deleted_at', 'is', null)
    .orderBy('d.due_at')
    .orderBy('d.created_at')
    .limit(core.opts.claimBatch)
    .execute();
  let n = 0;
  for (const row of rows) {
    const b = await loadBundle(core, row.id);
    if (!b || b.delivery.state !== 'paused') continue;
    const live = b.parts.some(partIsLive);
    const expired = b.parts.some(
      (p) => !partIsLive(p) && p.row.state !== 'skipped' && (p.row.prepared_ref === null || (p.row.prepared_expires_at !== null && p.row.prepared_expires_at.getTime() <= now.getTime())),
    );
    const ok = await core.db.transaction().execute(async (trx) => {
      const d = await lockDelivery(trx, row.id, row.workspace_id);
      if (d?.state !== 'paused') return false;
      return transition(trx, {
        delivery: d,
        to: expired ? 'scheduled' : 'ready',
        trigger: 'channel_reconnected',
        actor: 'engine',
        reason: expired ? 'Channel reconnected; preparing again.' : 'Channel reconnected; publishing resumes.',
        anyPartLive: live,
        at: now,
        set: expired ? { retry_at: null, prepare_at: d.prepare_at.getTime() > now.getTime() ? now : d.prepare_at } : { retry_at: null },
      });
    });
    if (ok) n++;
  }
  return n;
}

// ------------------------------------------------------------------------------------- timers

async function fireTimers(core: EngineCore): Promise<number> {
  const now = core.now();
  const due = await core.db
    .selectFrom('engine_timer')
    .select(['id'])
    .where('run_at', '<=', now)
    .orderBy('run_at')
    .orderBy('created_at')
    .orderBy('id')
    .limit(core.opts.claimBatch)
    .execute();
  let n = 0;
  for (const { id } of due) {
    const fired = await core.db.transaction().execute(async (trx) => {
      const t = await trx
        .selectFrom('engine_timer')
        .select(['id', 'delivery_id', 'workspace_id', 'kind', 'payload'])
        .where('id', '=', id)
        .where('run_at', '<=', now)
        .forUpdate()
        .skipLocked()
        .executeTakeFirst();
      if (!t) return false;
      const claim = randomUUID();
      // A timer may ask for a longer lease (a native-key reconcile resend runs as long as a commit).
      const leaseRaw = t.payload.leaseSeconds;
      const lease = Math.max(core.opts.timerLeaseSeconds, typeof leaseRaw === 'number' && Number.isFinite(leaseRaw) ? leaseRaw : 0);
      await trx
        .updateTable('engine_timer')
        .set({ run_at: addSeconds(now, lease), payload: toJson({ ...t.payload, claim }) })
        .where('id', '=', t.id)
        .execute();
      await core.jobs.send(
        trx,
        TIMER_QUEUES[t.kind],
        { deliveryId: t.delivery_id, timerId: t.id, workspaceId: t.workspace_id, claim },
        { singletonKey: `delivery:${t.delivery_id}:${t.kind}:${claim}` },
      );
      return true;
    });
    if (fired) n++;
  }
  return n;
}

// ------------------------------------------------------------------------------------- claims

interface Candidate {
  id: string;
  workspace_id: string;
  channel_id: string;
  state: DeliveryState;
  rk: number;
}

/** Round-robin across workspaces: every workspace's rank 1 before any rank 2 (engine.md §6). */
async function candidates(core: EngineCore, where: ReturnType<typeof sql<boolean>>, orderExpr: ReturnType<typeof sql>, limit: number): Promise<Candidate[]> {
  const res = await sql<Candidate>`
    select id, workspace_id, channel_id, state, rk from (
      select d.id, d.workspace_id, d.channel_id, d.state, ${orderExpr} as sort_at, d.due_at, d.created_at, d.id as tie,
             row_number() over (partition by d.workspace_id order by ${orderExpr}, d.due_at, d.created_at, d.id) as rk
      from delivery d
      where ${where}
        and not exists (select 1 from engine_job j where j.delivery_id = d.id)
    ) c
    order by rk, sort_at, due_at, created_at, tie
    limit ${limit}`.execute(core.db);
  return res.rows.map((r) => ({ ...r, rk: Number(r.rk) }));
}

async function claimPrepares(core: EngineCore): Promise<number> {
  const now = core.now();
  const list = await candidates(
    core,
    sql<boolean>`d.state = 'scheduled' and d.prepare_at <= ${now} and (d.retry_at is null or d.retry_at <= ${now})`,
    sql`d.prepare_at`,
    core.opts.claimBatch,
  );
  let n = 0;
  for (const c of list) {
    const ok = await core.db.transaction().execute(async (trx) => {
      const d = await trx.selectFrom('delivery').selectAll().where('id', '=', c.id).where('state', '=', 'scheduled').forUpdate().skipLocked().executeTakeFirst();
      if (!d) return false;
      // Past lateness with nothing live: the lateness scan decides (missed). With a live part
      // (resumed after a reconnect) the commit protocol ends it as partially_published.
      const live = (await trx.selectFrom('part').select('id').where('delivery_id', '=', d.id).where('state', '=', 'live').execute()).length > 0;
      if (!live && latenessDeadline(d).getTime() < now.getTime()) return false;
      const moved = await transition(trx, { delivery: d, to: 'preparing', trigger: 'claim_prepare', actor: 'engine', reason: 'Preparing.', anyPartLive: live, at: now, set: { retry_at: null } });
      if (!moved) return false;
      return enqueueDeliveryJob(core, trx, d, 'prepare');
    });
    if (ok) n++;
  }
  core.stats.claimedPrepare += n;
  return n;
}

/**
 * Commit candidates with the concurrency caps applied BEFORE the limit (engine.md §6, I8): a channel
 * at its commit cap contributes nothing, every other channel at most (cap - running) deliveries, and
 * a workspace at most (cap - running); then round-robin across workspaces. A large backlog on one
 * channel can therefore never crowd a due delivery on an idle channel out of the candidate list.
 *
 * Commit-phase work: ready at due time (not natively scheduled), retry_wait at retry time,
 * publishing whose wait ended, and preparing deliveries handed over for a native-scheduling commit.
 */
async function commitCandidates(core: EngineCore, now: Date): Promise<Candidate[]> {
  const res = await sql<Candidate>`
    with running as (
      select channel_id, workspace_id from engine_job where phase = 'commit'
    ),
    ch_running as (select channel_id, count(*)::int as n from running group by channel_id),
    ws_running as (select workspace_id, count(*)::int as n from running group by workspace_id),
    due as (
      select d.id, d.workspace_id, d.channel_id, d.state, coalesce(d.retry_at, d.due_at) as sort_at, d.due_at, d.created_at,
             row_number() over (partition by d.channel_id order by coalesce(d.retry_at, d.due_at), d.due_at, d.created_at, d.id) as ch_rk
      from delivery d
      where ((d.state = 'ready' and d.due_at <= ${now} and not d.platform_scheduled)
          or (d.state = 'retry_wait' and d.retry_at <= ${now})
          or (d.state = 'publishing' and d.retry_at <= ${now})
          or (d.state = 'preparing' and d.retry_at <= ${now}))
        and not exists (select 1 from engine_job j where j.delivery_id = d.id)
    ),
    channel_capped as (
      select due.* from due
      left join ch_running c on c.channel_id = due.channel_id
      where due.ch_rk <= greatest(0, ${core.opts.channelCommitCap}::int - coalesce(c.n, 0))
    ),
    ranked as (
      select cc.*, row_number() over (partition by cc.workspace_id order by cc.sort_at, cc.due_at, cc.created_at, cc.id) as rk
      from channel_capped cc
    )
    select r.id, r.workspace_id, r.channel_id, r.state, r.rk
    from ranked r
    left join ws_running w on w.workspace_id = r.workspace_id
    where r.rk <= greatest(0, ${core.opts.workspaceCommitCap}::int - coalesce(w.n, 0))
    order by r.rk, r.sort_at, r.due_at, r.created_at, r.id
    limit ${core.opts.claimBatch}`.execute(core.db);
  return res.rows.map((r) => ({ ...r, rk: Number(r.rk) }));
}

async function claimCommits(core: EngineCore): Promise<number> {
  const now = core.now();
  const list = await commitCandidates(core, now);
  if (!list.length) return 0;
  const running = await core.db.selectFrom('engine_job').select(['channel_id', 'workspace_id']).where('phase', '=', 'commit').execute();
  const perChannel = new Map<string, number>();
  const perWorkspace = new Map<string, number>();
  for (const r of running) {
    perChannel.set(r.channel_id, (perChannel.get(r.channel_id) ?? 0) + 1);
    perWorkspace.set(r.workspace_id, (perWorkspace.get(r.workspace_id) ?? 0) + 1);
  }
  let n = 0;
  for (const c of list) {
    if (n >= core.opts.claimBatch) break;
    if ((perChannel.get(c.channel_id) ?? 0) >= core.opts.channelCommitCap) continue;
    if ((perWorkspace.get(c.workspace_id) ?? 0) >= core.opts.workspaceCommitCap) continue;
    const ok = await core.db.transaction().execute(async (trx) => {
      const d = await trx.selectFrom('delivery').selectAll().where('id', '=', c.id).forUpdate().skipLocked().executeTakeFirst();
      if (!d) return false;
      const live = (await trx.selectFrom('part').select('id').where('delivery_id', '=', d.id).where('state', '=', 'live').execute()).length > 0;
      if (d.state === 'ready' && d.due_at.getTime() <= now.getTime() && !d.platform_scheduled) {
        if (latenessDeadline(d).getTime() < now.getTime() && !live) return false; // the lateness scan decides
        const moved = await transition(trx, { delivery: d, to: 'publishing', trigger: 'claim_commit', actor: 'engine', reason: 'Publishing.', anyPartLive: live, at: now, set: { retry_at: null } });
        if (!moved) return false;
      } else if (d.state === 'retry_wait' && d.retry_at && d.retry_at.getTime() <= now.getTime()) {
        const moved = await transition(trx, { delivery: d, to: 'publishing', trigger: 'retry_due', actor: 'engine', reason: 'Retrying.', anyPartLive: live, at: now, set: { retry_at: null } });
        if (!moved) return false;
      } else if ((d.state === 'publishing' || d.state === 'preparing') && d.retry_at && d.retry_at.getTime() <= now.getTime()) {
        // publishing: its wait ended. preparing: prepared and handed over for a native-scheduling
        // commit (prepare.ts); the commit job runs it under the commit caps (engine.md §5, §6).
        await trx.updateTable('delivery').set({ retry_at: null }).where('id', '=', d.id).execute();
      } else return false;
      return enqueueDeliveryJob(core, trx, d, 'commit');
    });
    if (ok) {
      n++;
      perChannel.set(c.channel_id, (perChannel.get(c.channel_id) ?? 0) + 1);
      perWorkspace.set(c.workspace_id, (perWorkspace.get(c.workspace_id) ?? 0) + 1);
    }
  }
  core.stats.claimedCommit += n;
  return n;
}

// ------------------------------------------------------------------------------------- refresh

async function claimRefreshes(core: EngineCore): Promise<number> {
  const now = core.now();
  return core.db.transaction().execute(async (trx) => {
    const rows = await trx
      .selectFrom('credential as cr')
      .innerJoin('channel as ch', (j) => j.onRef('ch.credential_id', '=', 'cr.id').onRef('ch.workspace_id', '=', 'cr.workspace_id'))
      .select(['cr.id as credential_id', 'cr.workspace_id', 'ch.connector_id'])
      .where('cr.owner_kind', '=', 'channel')
      .where('cr.refresh_after', '<=', now)
      .where('ch.deleted_at', 'is', null)
      .where('ch.health', 'not in', ['needs_reconnect', 'revoked'])
      .limit(core.opts.claimBatch)
      .forUpdate('cr')
      .skipLocked()
      .execute();
    let n = 0;
    for (const r of rows) {
      let refreshable = false;
      try {
        refreshable = connectorFor(core, r.connector_id).manifest.token.refresh !== 'none';
      } catch {
        refreshable = false;
      }
      // Lease: push refresh_after forward so the next tick does not enqueue it again.
      await trx
        .updateTable('credential')
        .set({ refresh_after: refreshable ? addSeconds(now, core.opts.refreshRetrySeconds) : null })
        .where('id', '=', r.credential_id)
        .where('workspace_id', '=', r.workspace_id)
        .execute();
      if (!refreshable) continue;
      await core.jobs.send(trx, QUEUE_NAMES.refresh, { credentialId: r.credential_id, workspaceId: r.workspace_id }, { singletonKey: `credential:${r.credential_id}:refresh` });
      n++;
    }
    return n;
  });
}
