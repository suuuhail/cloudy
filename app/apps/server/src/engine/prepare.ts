/**
 * The prepare job (engine.md §7). Outcomes:
 *   success                       -> ready
 *   transient failure             -> scheduled with a backoff (never against lateness or budgets)
 *   media / validation rejection  -> blocked with the rule that failed (a pre-flight rules gap)
 *   auth failure                  -> refresh once, then blocked + channel needs_reconnect
 *     (the table has no preparing -> paused row; blocked re-checks pass after a reconnect)
 *
 * Native scheduling (engine.md §5): when the connector says it applies, the prepare job hands the
 * part over to a commit-phase job (commit caps and job timeout apply, §6), which commits it with the
 * platform's schedule parameter (commit.ts nativeCommitStep); the delivery records
 * platform_scheduled = true and waits in `ready` for the verify read at due + delay.
 */
import type { Logger } from 'pino';
import { addSeconds, backoffSeconds } from './config';
import { usesNativeSchedule } from './connector-extras';
import type { EngineCore } from './core';
import { engineTx } from './db';
import { markNeedsReconnect, refreshCredential } from './credentials';
import { runChecks, summarize } from './checks';
import { rethrowCrash } from './hooks';
import { finishDeliveryJob } from './jobs';
import { loadBundle, openAttemptOf, partInput, partIsLive, type DeliveryBundle } from './load';
import { prepareOnePart, type PrepareFailure } from './prepare-part';
import { budgetSince, budgetUsed, ensureReconcileTimer, wake } from './progress';
import { blockDelivery } from './precheck';
import { lockDelivery, transition } from './transition';

export interface PrepareJob {
  /** The job's workspace (engine_job.workspace_id): every query of the job filters by it. */
  workspaceId: string;
  deliveryId: string;
  token?: string;
}

export async function runPrepare(core: EngineCore, job: PrepareJob): Promise<void> {
  const log = core.log.child({ delivery_id: job.deliveryId, phase: 'prepare' });
  try {
    const b = await loadBundle(core, job.workspaceId, job.deliveryId);
    if (b && b.delivery.state === 'preparing') await prepareDelivery(core, b, log);
  } catch (err) {
    rethrowCrash(err);
    log.error({ err }, 'prepare job failed; retrying later');
    await engineTx(core.db, async (trx) => {
      const d = await lockDelivery(trx, job.deliveryId, job.workspaceId);
      if (d?.state === 'preparing') {
        await transition(trx, {
          delivery: d,
          to: 'scheduled',
          trigger: 'prepare_transient_failure',
          actor: 'engine',
          reason: 'Preparing failed unexpectedly; retrying.',
          anyPartLive: false,
          at: core.now(),
          set: { retry_at: addSeconds(core.now(), 60) },
        });
      }
    });
  }
  await engineTx(core.db, (trx) => finishDeliveryJob(trx, job.workspaceId, job.deliveryId, job.token));
}

async function prepareFailures(core: EngineCore, workspaceId: string, deliveryId: string): Promise<number> {
  const r = await core.db
    .selectFrom('delivery_state_change')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .where('workspace_id', '=', workspaceId)
    .where('delivery_id', '=', deliveryId)
    .where('from_state', '=', 'preparing')
    .where('to_state', '=', 'scheduled')
    .where('at', '>', addSeconds(core.now(), -24 * 3600))
    .executeTakeFirst();
  return Number(r?.n ?? 0);
}

async function toBlocked(core: EngineCore, b: DeliveryBundle, reason: string, opts: { platformRejected?: boolean } = {}): Promise<void> {
  await engineTx(core.db, async (trx) => {
    const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
    if (d?.state !== 'preparing') return;
    await blockDelivery(core, trx, d, reason, opts);
  });
}

async function toScheduledRetry(core: EngineCore, b: DeliveryBundle, reason: string, retryAt: Date): Promise<void> {
  await engineTx(core.db, async (trx) => {
    const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
    if (d?.state !== 'preparing') return;
    await transition(trx, { delivery: d, to: 'scheduled', trigger: 'prepare_transient_failure', actor: 'engine', reason, anyPartLive: false, at: core.now(), set: { retry_at: retryAt } });
  });
}

async function handleFailure(core: EngineCore, b: DeliveryBundle, f: PrepareFailure, log: Logger): Promise<'retry' | 'stop'> {
  switch (f.kind) {
    case 'validation':
    case 'media_rejected':
    case 'policy_blocked':
      if (f.kind === 'media_rejected') log.warn({ rule: f.rule }, 'platform rejected media while preparing (pre-flight rules gap)');
      await toBlocked(core, b, f.message, { platformRejected: true });
      return 'stop';
    case 'auth_expired':
      try {
        await refreshCredential(core, b.channel, b.connector);
        return 'retry';
      } catch (err) {
        rethrowCrash(err);
        await toBlocked(core, b, `Channel sign-in failed: ${f.message}`);
        return 'stop';
      }
    case 'auth_revoked':
    case 'permission_missing':
      await engineTx(core.db, (trx) => markNeedsReconnect(core, trx, b.channel, f.message));
      await toBlocked(core, b, f.message);
      return 'stop';
    default: {
      const n = await prepareFailures(core, b.delivery.workspace_id, b.delivery.id);
      const retryAt = f.retryAt && f.retryAt.getTime() > core.now().getTime() ? f.retryAt : addSeconds(core.now(), backoffSeconds(core.opts, core.opts.transientBackoffSeconds, n));
      await toScheduledRetry(core, b, `Preparing failed, retrying: ${f.message}`, retryAt);
      return 'stop';
    }
  }
}

async function prepareDelivery(core: EngineCore, b: DeliveryBundle, log: Logger): Promise<void> {
  // Gate checks that apply before preparing (channel, settings, validation, media, public URL).
  const report = await runChecks(core, b, { full: false }, log);
  if (!report.ok) {
    await toBlocked(core, b, summarize(report.failures));
    return;
  }

  for (const part of b.parts) {
    if (partIsLive(part) || part.row.state === 'skipped') continue;
    const valid = part.row.prepared_ref !== null && (part.row.prepared_expires_at === null || part.row.prepared_expires_at.getTime() > core.now().getTime());
    if (valid) continue;
    for (let tries = 0; tries < 2; tries++) {
      // Only invalid refs get here (missing or past their recorded expiry): never hand them back.
      const r = await prepareOnePart(core, b, part, log.child({ part_id: part.row.id }), { reuse: false });
      if (r.status === 'prepared') break;
      // Someone else moved the delivery on while this job prepared: nothing left for it to do.
      if (r.status === 'superseded') return;
      const next = await handleFailure(core, b, r, log);
      if (next === 'stop') return;
      if (tries === 1) {
        await toBlocked(core, b, `Preparing failed after a token refresh: ${r.message}`);
        return;
      }
    }
  }

  // Native scheduling (single-part posts): the irreversible call is NOT made here. The delivery stays
  // `preparing` with retry_at = now, and the dispatcher claims it as a commit-phase job, so the
  // per-channel / per-workspace commit caps and the commit job timeout apply (engine.md §6);
  // commit.ts nativeCommitStep() then runs the commit protocol with the platform's schedule.
  const root = b.parts[0];
  const now = core.now();
  if (root && b.parts.length === 1 && !partIsLive(root) && b.delivery.due_at.getTime() > now.getTime()) {
    const input = partInput(b, root);
    if (usesNativeSchedule(b.connector, input, b.settings, { dueAt: b.delivery.due_at, now })) {
      const open = openAttemptOf(root);
      if (open) {
        await engineTx(core.db, async (trx) => {
          // The delivery lock comes first: the timer insert takes a shared lock on the delivery row
          // (foreign key), and asking for the exclusive lock afterwards is a deadlock on MariaDB
          // when two sessions do it. The timer is written whatever the state, as before.
          const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
          if (open.outcome === 'unknown') await ensureReconcileTimer(core, trx, b, open);
          if (d?.state === 'preparing') {
            await transition(trx, { delivery: d, to: 'ready', trigger: 'prepare_succeeded', actor: 'engine', reason: 'Prepared; confirming the scheduled post with the platform.', anyPartLive: false, at: now });
          }
        });
        return;
      }
      const since = await budgetSince(core.db, b.delivery.workspace_id, b.delivery.id);
      if (budgetUsed(root.attempts, since) >= core.opts.maxTransientAttempts) {
        await toBlocked(core, b, 'Scheduling on the platform failed too many times.');
        return;
      }
      await engineTx(core.db, async (trx) => {
        const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
        if (d?.state !== 'preparing') return;
        await trx.updateTable('delivery').set({ retry_at: now, state_reason: 'Prepared; scheduling it on the platform.' }).where('workspace_id', '=', d.workspace_id).where('id', '=', d.id).where('state', '=', 'preparing').execute();
        await wake(trx);
      });
      return;
    }
  }

  await engineTx(core.db, async (trx) => {
    const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
    if (d?.state !== 'preparing') return;
    await transition(trx, { delivery: d, to: 'ready', trigger: 'prepare_succeeded', actor: 'engine', reason: 'Prepared and waiting for the due time.', anyPartLive: false, at: core.now(), set: { retry_at: null } });
  });
}
