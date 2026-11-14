/**
 * Transactional job enqueue (engine.md §6): the state change and the job row commit together.
 *
 * Jobs carry ids only (I9). Queue retries are off: the engine decides every retry.
 *
 * - A prepare or commit job **is** its `engine_job` row (one per delivery, so at most one job is
 *   outstanding for a delivery). The dispatcher counts the rows for the per-channel and
 *   per-workspace commit caps; a worker claims a row (`claimed_at`, `claimed_by`, see queues.ts);
 *   the handler ends the job by deleting the row; and the sweeper frees a row whose worker died
 *   (`stale_at` passed), which puts the same job, with the same token, back in the queue.
 * - Timer jobs (reconcile, verify, precheck) and refresh jobs are `queue_job` rows, sent through
 *   the `JobSink` in the transaction that pushes the timer's or the credential's lease forward.
 */
import { randomUUID } from 'node:crypto';
import { isDuplicateKey } from '../db/errors';
import { addSeconds } from './config';
import type { EngineCore } from './core';
import type { ETrx, JobPhase } from './db';
import { enqueueTask, isTaskQueue, QUEUE_NAMES, type QueueName } from './queues';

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
  /** At most one waiting job per key (in a workspace and queue). */
  singletonKey: string;
  /** Not used any more: one running prepare/commit per channel comes from `engine_job.channel_id`. */
  groupId?: string;
}

export interface JobSink {
  /**
   * Inserts a reconcile, verify, precheck or refresh job inside `trx`. `data.workspaceId` is
   * required. Returns the job id, or null when a job with this key is already waiting.
   */
  send(trx: ETrx, queue: QueueName, data: EngineJobData, opts: SendOptions): Promise<string | null>;
}

/** The job sink of the engine: a `queue_job` row, due at once on the engine's clock. */
export function tableJobSink(now: () => Date = () => new Date()): JobSink {
  return {
    async send(trx, queue, data, opts) {
      if (!isTaskQueue(queue)) throw new Error(`job sink: ${queue} jobs are engine_job rows; use enqueueDeliveryJob`);
      if (!data.workspaceId) throw new Error('job sink: a job names its workspace (data.workspaceId)');
      return enqueueTask(trx, queue, { workspaceId: data.workspaceId, dedupeKey: opts.singletonKey, data, runAt: now() });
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
 * Queues a prepare/commit job for a delivery: inserts its `engine_job` row, free to claim at once.
 * Returns false when a row already exists for the delivery (a job is already outstanding).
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
  try {
    await trx
      .insertInto('engine_job')
      .values({
        delivery_id: d.id,
        workspace_id: d.workspace_id,
        channel_id: d.channel_id,
        phase,
        token,
        enqueued_at: now,
        // The engine's clock, not the column default: a claim compares run_at with core.now().
        run_at: now,
        stale_at: addSeconds(now, 2 * jobTimeoutSeconds(core, phase)),
      })
      .execute();
  } catch (err) {
    // The primary key is the delivery: a job is already outstanding. The refused insert does not
    // end the transaction on MariaDB. (A deadlock, 1213, is not caught: nothing was written.)
    if (isDuplicateKey(err)) return false;
    throw err;
  }
  return true;
}

/**
 * Puts the job of an existing (stale) row back in the queue with the same token (sweeper): the
 * claim of the worker that died is cleared and the lease starts again.
 */
export async function resendDeliveryJob(
  core: EngineCore,
  trx: ETrx,
  row: { delivery_id: string; workspace_id: string; channel_id: string; phase: JobPhase; token: string },
): Promise<void> {
  const now = core.now();
  await trx
    .updateTable('engine_job')
    .set({ enqueued_at: now, run_at: now, stale_at: addSeconds(now, 2 * jobTimeoutSeconds(core, row.phase)), claimed_at: null, claimed_by: null })
    .where('workspace_id', '=', row.workspace_id)
    .where('delivery_id', '=', row.delivery_id)
    .where('token', '=', row.token)
    .execute();
}

/** Ends an outstanding prepare/commit job (only the job holding `token`, when one is given). */
export async function finishDeliveryJob(trx: ETrx, workspaceId: string, deliveryId: string, token: string | undefined): Promise<void> {
  let q = trx.deleteFrom('engine_job').where('workspace_id', '=', workspaceId).where('delivery_id', '=', deliveryId);
  if (token) q = q.where('token', '=', token);
  await q.execute();
}
