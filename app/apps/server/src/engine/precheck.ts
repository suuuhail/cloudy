/**
 * Pre-due checks (engine.md §5): T-24 h and T-1 h warn (alert + channel health), T-30 min is a gate
 * (a `ready` delivery becomes `blocked` while there is still time to fix it). Blocked deliveries
 * re-check on a backoff and return to `scheduled` once the problem is fixed.
 *
 * The transition table has no scheduled -> blocked row: when the gate fails before prepare, the
 * owner is warned and prepare (which runs the same checks) blocks it.
 */
import type { Logger } from 'pino';
import type { DeliveryRow, JsonObject } from '../db/types';
import type { Trx } from '../db/index';
import { emitEvent } from '../events/index';
import { addSeconds, backoffSeconds, defaultEngineOptions, type EngineOptions } from './config';
import type { EngineCore } from './core';
import { runChecks, summarize, type CheckReport } from './checks';
import { engineTx, type EngineTimerRow, type EQueryable } from './db';
import { loadBundle, type DeliveryBundle } from './load';
import { wake } from './progress';
import { clearTimer, payloadNumber, payloadString, setTimer, claimMatches } from './timers';
import { lockDelivery, transition } from './transition';

export type PrecheckStage = 'warn' | 'gate' | 'recheck';

export interface PrecheckJob {
  /** The timer's workspace (engine_timer.workspace_id): every query of the job filters by it. */
  workspaceId: string;
  deliveryId: string;
  timerId?: string;
  /** Claim token of the timer firing (from the dispatcher). */
  claim?: string;
}

/** The next pre-due check after `now` for a delivery due at `due` (null when none applies). */
export function planPrecheck(due: Date, now: Date, opts: Pick<EngineOptions, 'precheckWarnOffsetsSeconds' | 'precheckGateOffsetSeconds'> = defaultEngineOptions()): { runAt: Date; stage: PrecheckStage; offset: number } | null {
  const stages = [
    ...opts.precheckWarnOffsetsSeconds.map((s) => ({ offset: s, stage: 'warn' as const })),
    { offset: opts.precheckGateOffsetSeconds, stage: 'gate' as const },
  ].sort((a, b) => b.offset - a.offset);
  for (const s of stages) {
    const at = addSeconds(due, -s.offset);
    if (at.getTime() > now.getTime()) return { runAt: at, stage: s.stage, offset: s.offset };
  }
  // Every stage time passed: gate now, unless the delivery is due within a minute (prepare checks then).
  if (due.getTime() - now.getTime() > 60_000) return { runAt: now, stage: 'gate', offset: 0 };
  return null;
}

/** (Re)plans the pre-due check timer of a scheduled delivery. Usable from API transactions. */
export async function schedulePrecheck(db: EQueryable, d: Pick<DeliveryRow, 'id' | 'workspace_id' | 'due_at'>, now: Date, opts?: Pick<EngineOptions, 'precheckWarnOffsetsSeconds' | 'precheckGateOffsetSeconds'>): Promise<void> {
  const plan = planPrecheck(d.due_at, now, opts);
  if (!plan) {
    await clearTimer(db, d.workspace_id, d.id, 'precheck');
    return;
  }
  await setTimer(db, { workspaceId: d.workspace_id, deliveryId: d.id, kind: 'precheck', runAt: plan.runAt, payload: { stage: plan.stage, offset: plan.offset } });
}

/** Blocks a delivery (preparing / ready) and arms its re-check timer. */
export async function blockDelivery(
  core: EngineCore,
  trx: EQueryable,
  d: Pick<DeliveryRow, 'id' | 'workspace_id' | 'state' | 'piece_id' | 'channel_id' | 'content_version'>,
  reason: string,
  opts: { platformRejected?: boolean } = {},
): Promise<boolean> {
  const now = core.now();
  const ok = await transition(trx, { delivery: d, to: 'blocked', trigger: 'check_failed', actor: 'engine', reason, anyPartLive: false, at: now, set: { retry_at: null } });
  if (!ok) return false;
  await setTimer(trx, {
    workspaceId: d.workspace_id,
    deliveryId: d.id,
    kind: 'precheck',
    runAt: addSeconds(now, backoffSeconds(core.opts, core.opts.blockedRecheckSeconds, 0)),
    payload: { stage: 'recheck', attempt: 0, contentVersion: d.content_version, platformRejected: opts.platformRejected === true, cause: reason.slice(0, 200) },
  });
  return true;
}

async function warn(core: EngineCore, b: DeliveryBundle, report: CheckReport, stage: string): Promise<void> {
  await engineTx(core.db, async (etrx) => {
    const trx = etrx as unknown as Trx;
    const tokenProblem = report.failures.some((f) => f.check === 'token');
    if (tokenProblem && b.channel.health === 'healthy') {
      await trx.updateTable('channel').set({ health: 'expiring', health_reason: summarize(report.failures.filter((f) => f.check === 'token')) }).where('id', '=', b.channel.id).where('workspace_id', '=', b.channel.workspace_id).execute();
    }
    await emitEvent(trx, {
      type: 'channel.unhealthy',
      subjectKind: 'channel',
      subjectId: b.channel.id,
      workspaceId: b.channel.workspace_id,
      payload: {
        channelId: b.channel.id,
        deliveryId: b.delivery.id,
        reason: 'precheck',
        stage,
        checks: report.failures.map((f) => f.check),
        message: summarize(report.failures).slice(0, 500),
        dueAt: b.delivery.due_at.toISOString(),
        at: core.now().toISOString(),
      } satisfies JsonObject,
    });
  });
}

export async function runPrecheck(core: EngineCore, job: PrecheckJob): Promise<void> {
  const log = core.log.child({ delivery_id: job.deliveryId, phase: 'precheck' });
  const timer = await core.db
    .selectFrom('engine_timer')
    .selectAll()
    .where('workspace_id', '=', job.workspaceId)
    .where('delivery_id', '=', job.deliveryId)
    .where('kind', '=', 'precheck')
    .$if(job.timerId !== undefined, (q) => q.where('id', '=', job.timerId as string))
    .executeTakeFirst();
  if (!timer || !claimMatches(timer, job.claim)) return;
  const b = await loadBundle(core, job.workspaceId, job.deliveryId);
  if (!b) return;
  const stage = (payloadString(timer.payload, 'stage') ?? 'gate') as PrecheckStage;
  if (stage === 'recheck') await recheckBlocked(core, b, timer, log);
  else await dueCheck(core, b, timer, stage, log);
}

async function dueCheck(core: EngineCore, b: DeliveryBundle, timer: EngineTimerRow, stage: PrecheckStage, log: Logger): Promise<void> {
  const d0 = b.delivery;
  if ((d0.state !== 'scheduled' && d0.state !== 'ready') || d0.platform_scheduled) {
    await clearTimer(core.db, d0.workspace_id, d0.id, 'precheck', timer.id);
    return;
  }
  const report = await runChecks(core, b, { full: true }, log);
  const now = core.now();
  if (!report.ok) {
    if (stage === 'gate' && d0.state === 'ready') {
      await engineTx(core.db, async (trx) => {
        const d = await lockDelivery(trx, d0.id, d0.workspace_id);
        if (d?.state === 'ready') await blockDelivery(core, trx, d, `Pre-due check failed: ${summarize(report.failures)}`);
      });
      return;
    }
    await warn(core, b, report, stage);
  }
  // Next stage after the one just run (the gate is the last).
  const offset = payloadNumber(timer.payload, 'offset');
  const stageTime = addSeconds(d0.due_at, -offset + 1);
  const from = stageTime.getTime() > now.getTime() ? stageTime : now;
  const plan = stage === 'gate' ? null : planPrecheck(d0.due_at, from, core.opts);
  if (plan) {
    await setTimer(core.db, { workspaceId: d0.workspace_id, deliveryId: d0.id, kind: 'precheck', runAt: plan.runAt, payload: { stage: plan.stage, offset: plan.offset } });
  } else {
    await clearTimer(core.db, d0.workspace_id, d0.id, 'precheck', timer.id);
  }
}

async function recheckBlocked(core: EngineCore, b: DeliveryBundle, timer: EngineTimerRow, log: Logger): Promise<void> {
  const d0 = b.delivery;
  if (d0.state !== 'blocked') {
    await clearTimer(core.db, d0.workspace_id, d0.id, 'precheck', timer.id);
    return;
  }
  const now = core.now();
  const attempt = payloadNumber(timer.payload, 'attempt');
  const report = await runChecks(core, b, { full: true }, log);
  // A platform rejection is only fixed by an edit (a new content version).
  const platformRejected = timer.payload.platformRejected === true;
  const sameContent = payloadNumber(timer.payload, 'contentVersion', -1) === d0.content_version;
  if (platformRejected && sameContent) {
    report.ok = false;
    report.failures.push({ check: 'validation', message: `${payloadString(timer.payload, 'cause') ?? 'The platform refused this post.'} Edit the post to fix it.` });
  }
  if (report.ok) {
    await engineTx(core.db, async (trx) => {
      const d = await lockDelivery(trx, d0.id, d0.workspace_id);
      if (d?.state !== 'blocked') return;
      await transition(trx, { delivery: d, to: 'scheduled', trigger: 'check_passed', actor: 'engine', reason: 'The problem is fixed; scheduled again.', anyPartLive: false, at: now, set: { retry_at: null } });
      await clearTimer(trx, d.workspace_id, d.id, 'precheck', timer.id);
      await schedulePrecheck(trx, d, now, core.opts);
      await wake(trx);
    });
    return;
  }
  const reason = `Blocked: ${summarize(report.failures)}`.slice(0, 1000);
  await engineTx(core.db, async (trx) => {
    await trx.updateTable('delivery').set({ state_reason: reason }).where('workspace_id', '=', d0.workspace_id).where('id', '=', d0.id).where('state', '=', 'blocked').execute();
    await setTimer(trx, {
      workspaceId: d0.workspace_id,
      deliveryId: d0.id,
      kind: 'precheck',
      runAt: addSeconds(now, backoffSeconds(core.opts, core.opts.blockedRecheckSeconds, attempt + 1)),
      payload: { ...timer.payload, attempt: attempt + 1 },
    });
  });
}
