/**
 * Transactional job enqueue (engine.md §6): the state change and the job insert commit together.
 *
 * Jobs carry ids only (I9). Delivery-phase jobs use the singleton key `delivery:{id}:{phase}` on
 * `stately` queues (at most one queued + one active per key), and channel groups so a channel runs
 * one prepare/commit at a time. Queue retries are off: the engine decides every retry.
 *
 * `engine_job` rows mirror outstanding prepare/commit jobs: the dispatcher counts them for the
 * per-channel / per-workspace commit caps, and the sweeper re-enqueues a job whose row went stale
 * (the job disappeared with a crashed worker).
 */
import { randomUUID } from 'node:crypto';
import type { PgBoss } from 'pg-boss';
import { addSeconds } from './config';
import type { EngineCore } from './core';
import type { ETrx, JobPhase } from './db';
import { bossDb, deliveryJobKey, QUEUE_NAMES, type QueueName } from './queues';

/** Job payload: ids only. */
export interface EngineJobData {
  deliveryId?: string;
  /** engine_job token (prepare / commit). */
  token?: string;
  /** engine_timer id (reconcile / verify / precheck). */
  timerId?: string;
  /** Claim token of the timer firing: a duplicate job for an older firing does nothing. */
  claim?: string;
  credentialId?: string;
  workspaceId?: string;
}

export interface SendOptions {
  singletonKey: string;
  /** Job group (channel id): one running job per group. */
  groupId?: string;
}

export interface JobSink {
  /** Inserts the job inside `trx` (worker database). Returns the job id, or null when deduplicated. */
  send(trx: ETrx, queue: QueueName, data: EngineJobData, opts: SendOptions): Promise<string | null>;
}

export function pgBossJobSink(boss: PgBoss): JobSink {
  return {
    async send(trx, queue, data, opts) {
      return boss.send(queue, { ...data }, {
        singletonKey: opts.singletonKey,
        ...(opts.groupId ? { group: { id: opts.groupId } } : {}),
        db: bossDb(trx),
      });
    },
  };
}

export function phaseQueue(phase: JobPhase): QueueName {
  return phase === 'prepare' ? QUEUE_NAMES.prepare : QUEUE_NAMES.commit;
}

export function jobTimeoutSeconds(core: Pick<EngineCore, 'opts'>, phase: JobPhase): number {
  return phase === 'prepare' ? core.opts.prepareJobTimeoutSeconds : core.opts.commitJobTimeoutSeconds;
}

/**
 * Records an outstanding prepare/commit job and enqueues it in the same transaction. Returns false
 * when a job row already exists for the delivery (a job is already outstanding).
 */
export async function enqueueDeliveryJob(
  core: EngineCore,
  trx: ETrx,
  d: { id: string; workspace_id: string; channel_id: string },
  phase: JobPhase,
  opts: { token?: string } = {},
): Promise<boolean> {
  const now = core.now();
  const token = opts.token ?? randomUUID();
  const inserted = await trx
    .insertInto('engine_job')
    .values({
      delivery_id: d.id,
      workspace_id: d.workspace_id,
      channel_id: d.channel_id,
      phase,
      token,
      enqueued_at: now,
      stale_at: addSeconds(now, 2 * jobTimeoutSeconds(core, phase)),
    })
    .onConflict((oc) => oc.column('delivery_id').doNothing())
    .returning('delivery_id')
    .executeTakeFirst();
  if (!inserted) return false;
  await core.jobs.send(trx, phaseQueue(phase), { deliveryId: d.id, token }, { singletonKey: deliveryJobKey(d.id, phase), groupId: d.channel_id });
  return true;
}

/** Re-sends the job for an existing (stale) row with the same token (sweeper). */
export async function resendDeliveryJob(
  core: EngineCore,
  trx: ETrx,
  row: { delivery_id: string; workspace_id: string; channel_id: string; phase: JobPhase; token: string },
): Promise<void> {
  const now = core.now();
  await trx
    .updateTable('engine_job')
    .set({ enqueued_at: now, stale_at: addSeconds(now, 2 * jobTimeoutSeconds(core, row.phase)) })
    .where('delivery_id', '=', row.delivery_id)
    .where('token', '=', row.token)
    .execute();
  await core.jobs.send(
    trx,
    phaseQueue(row.phase),
    { deliveryId: row.delivery_id, token: row.token },
    { singletonKey: deliveryJobKey(row.delivery_id, row.phase), groupId: row.channel_id },
  );
}

/** Ends an outstanding prepare/commit job (only the job holding `token`). */
export async function finishDeliveryJob(trx: ETrx, deliveryId: string, token: string | undefined): Promise<void> {
  let q = trx.deleteFrom('engine_job').where('delivery_id', '=', deliveryId);
  if (token) q = q.where('token', '=', token);
  await q.execute();
}

export async function sendTimerJob(core: EngineCore, trx: ETrx, queue: QueueName, timer: { id: string; delivery_id: string; workspace_id: string }, phase: 'reconcile' | 'verify' | 'precheck', claim: string): Promise<void> {
  await core.jobs.send(
    trx,
    queue,
    { deliveryId: timer.delivery_id, timerId: timer.id, workspaceId: timer.workspace_id, claim },
    { singletonKey: deliveryJobKey(timer.delivery_id, phase) },
  );
}
