/**
 * Taking back a post the platform holds for its time (engine.md §13.3, ADR 0014).
 *
 * With native scheduling (§5) the platform holds the post (YouTube: a private video with a publish
 * time) while the delivery waits in `ready` with a live part. "Unschedule" and "cancel" on such a
 * delivery only record a request (actions.ts: a `take_back` timer due now). This job, run from cron
 * like every platform call:
 *
 *   1. re-checks under the delivery lock that the platform still holds the post and that the due
 *      time is at least TAKE_BACK_JOB_CUTOFF_MS away; otherwise drops the request and says why;
 *   2. writes a `take_back` row (outcome dispatching) and COMMITS it before any request leaves
 *      (at most one open row per part; a row left open by a dead worker becomes `unknown` first:
 *      a take-back starts with a read, so a second try is safe);
 *   3. calls `connector.takeBack(platformId)`: read, delete only while not public, read again after
 *      an unclear delete. It never deletes a published post;
 *   4. in one transaction: taken back -> the live part is replaced by a fresh pending one,
 *      platform_scheduled = false, verify and pre-due timers cleared, ready -> draft (unschedule) or
 *      ready -> cancelled (cancel), event delivery.taken_back. Otherwise the delivery stays ready and
 *      natively scheduled (its verify read still settles it), and delivery.take_back_failed tells
 *      the person it will still publish at the due time, and why. The engine never tries again by
 *      itself.
 *
 * Takes no rate tokens (like the verify reads). A take-back is rare, and a quota refusal from the
 * platform is reported as "not taken back".
 */
import type { Logger } from 'pino';
import { TAKE_BACK_JOB_CUTOFF_MS } from '@cloudclipp/shared';
import { ConnectorError, type TakeBackResult } from '../connectors/sdk';
import type { Trx } from '../db/index';
import type { DeliveryRow, JsonObject, TakeBackOutcome, TakeBackThenState } from '../db/types';
import { emitEvent } from '../events/index';
import { replaceNativeParts } from './actions';
import type { EngineCore } from './core';
import { engineCtx } from './ctx';
import { engineTx, type EngineTimerRow, type ETrx } from './db';
import { rethrowCrash } from './hooks';
import { loadBundle, partIsLive, type DeliveryBundle } from './load';
import { cleanMessage } from './progress';
import { claimMatches, clearTimer, payloadString } from './timers';
import { lockDelivery, transition } from './transition';

export interface TakeBackJob {
  deliveryId: string;
  /** The delivery's workspace (the timer row carries it): every statement names it. */
  workspaceId: string;
  timerId?: string;
  /** Claim token of the timer firing (from the dispatcher). */
  claim?: string;
}

/** Two reads and a delete (platforms/youtube.md §3.1): the deadline for the whole take-back. */
export function takeBackDeadlineMs(core: EngineCore): number {
  return 2 * core.opts.deadlines.statusReadMs + 30_000;
}

function thenOf(timer: EngineTimerRow): TakeBackThenState {
  return payloadString(timer.payload, 'then') === 'cancelled' ? 'cancelled' : 'draft';
}

function platformName(b: DeliveryBundle | null): string {
  return b?.connector.manifest.name ?? 'the platform';
}

function at(d: Date): string {
  return d.toISOString();
}

/** Why a request can no longer be acted on, or null when the platform still holds the post. */
function whyNot(d: DeliveryRow | null, b: DeliveryBundle, now: Date): string | null {
  if (!d) return 'The post no longer exists.';
  if (d.state !== 'ready' || !d.platform_scheduled) return `It is no longer waiting on ${platformName(b)} (it is ${d.state.replace(/_/g, ' ')} now).`;
  if (typeof b.connector.takeBack !== 'function') return `Cloudy cannot take posts back from ${platformName(b)}.`;
  if (b.parts.length !== 1 || !b.parts[0] || !partIsLive(b.parts[0])) return 'It is not a single post held by the platform.';
  if (b.parts.some((p) => p.attempts.some((a) => a.outcome === 'dispatching' || a.outcome === 'unknown'))) return 'Its upload is still being checked.';
  if (d.due_at.getTime() - now.getTime() < TAKE_BACK_JOB_CUTOFF_MS) return `It is too close to the post time (${at(d.due_at)}) to take it back.`;
  return null;
}

function platformIdOf(b: DeliveryBundle): string | null {
  const root = b.parts[0];
  if (!root) return null;
  return root.row.platform_id ?? root.attempts.find((a) => a.platform_id && (a.outcome === 'accepted' || a.outcome === 'reconciled_found'))?.platform_id ?? null;
}

async function failed(trx: ETrx, d: DeliveryRow, reason: string, extra: JsonObject = {}): Promise<void> {
  const message = cleanMessage(reason) ?? 'Could not take it back.';
  // The delivery stays where it is; only its reason changes (no transition, no state change row).
  await trx.updateTable('delivery').set({ state_reason: message }).where('workspace_id', '=', d.workspace_id).where('id', '=', d.id).execute();
  await emitEvent(trx as unknown as Trx, {
    type: 'delivery.take_back_failed',
    subjectKind: 'delivery',
    subjectId: d.id,
    workspaceId: d.workspace_id,
    payload: { deliveryId: d.id, pieceId: d.piece_id, channelId: d.channel_id, reason: message, dueAt: at(d.due_at), ...extra },
  });
}

export async function runTakeBack(core: EngineCore, job: TakeBackJob): Promise<void> {
  const log: Logger = core.log.child({ delivery_id: job.deliveryId, phase: 'take_back' });
  const timer = await core.db
    .selectFrom('engine_timer')
    .selectAll()
    .where('workspace_id', '=', job.workspaceId)
    .where('delivery_id', '=', job.deliveryId)
    .where('kind', '=', 'take_back')
    .$if(job.timerId !== undefined, (q) => q.where('id', '=', job.timerId as string))
    .executeTakeFirst();
  if (!timer || !claimMatches(timer, job.claim)) return;
  const then = thenOf(timer);
  const b = await loadBundle(core, job.workspaceId, job.deliveryId);
  if (!b) {
    await clearTimer(core.db, job.workspaceId, job.deliveryId, 'take_back', timer.id);
    return;
  }
  const name = platformName(b);

  // 1-2. Re-check, then open the take-back row and commit it before anything is sent. A plain
  // transaction, not engineTx: a lost race here means someone else holds it (do not send).
  const opened = await core.db.transaction().execute(async (trx) => {
    const now = core.now();
    const d = await lockDelivery(trx, job.deliveryId, job.workspaceId);
    const why = whyNot(d, b, now);
    const platformId = platformIdOf(b);
    const root = b.parts[0];
    if (why || !platformId || !root || !d) {
      await clearTimer(trx, job.workspaceId, job.deliveryId, 'take_back', timer.id);
      if (d && d.state === 'ready' && d.platform_scheduled) {
        await failed(trx, d, `Could not take it back from ${name}: ${why ?? 'no post id was recorded'} It stays scheduled there and publishes at ${at(d.due_at)}.`);
      }
      return null;
    }
    // A row left open by a worker that died: its outcome is not known. A take-back reads first, so
    // trying again is safe.
    await trx
      .updateTable('take_back')
      .set({ outcome: 'unknown', resolved_at: now, message: 'The worker stopped before it finished; trying again.' })
      .where('workspace_id', '=', d.workspace_id)
      .where('part_id', '=', root.row.id)
      .where('outcome', '=', 'dispatching')
      .execute();
    const row = await trx
      .insertInto('take_back')
      .values({
        workspace_id: d.workspace_id,
        delivery_id: d.id,
        part_id: root.row.id,
        platform_id: platformId,
        then_state: then,
        dispatched_at: now,
        deadline_at: new Date(now.getTime() + takeBackDeadlineMs(core)),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { id: row.id, platformId };
  });
  if (!opened) return;

  // 3. The platform call. Any error the connector did not turn into a result: unknown.
  let r: TakeBackResult;
  try {
    const { ctx } = await engineCtx(core, b, takeBackDeadlineMs(core), log);
    const takeBack = b.connector.takeBack;
    if (!takeBack) throw new Error('connector lost takeBack');
    r = await takeBack.call(b.connector, ctx, opened.platformId);
  } catch (err) {
    rethrowCrash(err);
    r = { status: 'unknown', reason: err instanceof ConnectorError ? err.userMessage : err instanceof Error ? err.message : 'error' };
  }
  log.info({ take_back_id: opened.id, status: r.status }, 'take-back finished');

  // 4. Record the result and move the delivery. Database work only: run again after a lost
  // deadlock or lock wait (it re-reads what it decides on).
  await engineTx(core.db, async (trx) => {
    const now = core.now();
    const outcome: TakeBackOutcome = r.status === 'taken_back' ? 'taken_back' : r.status === 'unknown' ? 'unknown' : 'not_taken_back';
    const message = r.status === 'taken_back' ? (r.how === 'deleted' ? `Deleted from ${name}.` : `${name} no longer had it.`) : r.reason;
    await trx
      .updateTable('take_back')
      .set({
        outcome,
        error_kind: r.status === 'not_taken_back' ? r.kind : null,
        message: cleanMessage(message),
        resolved_at: now,
      })
      .where('workspace_id', '=', job.workspaceId)
      .where('id', '=', opened.id)
      .where('outcome', '=', 'dispatching')
      .execute();
    await clearTimer(trx, job.workspaceId, job.deliveryId, 'take_back', timer.id);
    const d = await lockDelivery(trx, job.deliveryId, job.workspaceId);
    if (!d) return;

    if (r.status !== 'taken_back') {
      if (d.state !== 'ready' || !d.platform_scheduled) return;
      const tail = `It stays scheduled on ${name} and publishes at ${at(d.due_at)}.`;
      const reason =
        r.status === 'already_public'
          ? `${name} already shows this post, so Cloudy did not delete it. ${r.reason}`
          : r.status === 'unknown'
            ? `Cloudy could not confirm whether ${name} still has this post: ${r.reason} If it is still there, it publishes at ${at(d.due_at)}; the check after that time will tell.`
            : `Could not take it back from ${name}: ${r.reason} ${tail}`;
      await failed(trx, d, reason, r.status === 'not_taken_back' ? { errorKind: r.kind } : {});
      return;
    }

    // Taken back. The delivery cannot have moved meanwhile (the request is refused within the
    // cutoff and the verify read runs only after the due time), but if it did, it is left alone:
    // the platform no longer has the post, and the verify read reports that.
    if (d.state !== 'ready' || !d.platform_scheduled) {
      log.warn({ state: d.state }, 'take-back succeeded but the delivery moved on; left as it is');
      return;
    }
    await replaceNativeParts(trx as unknown as Trx, d);
    await clearTimer(trx, d.workspace_id, d.id, 'verify');
    await clearTimer(trx, d.workspace_id, d.id, 'precheck');
    const how = r.how === 'deleted' ? `deleted from ${name}` : `no longer on ${name}`;
    await transition(trx, {
      delivery: d,
      to: then,
      trigger: then === 'draft' ? 'unschedule' : 'cancel',
      actor: 'user',
      reason: then === 'draft' ? `Moved back to drafts; the scheduled post was ${how}.` : `Cancelled; the scheduled post was ${how}.`,
      anyPartLive: false,
      at: now,
      set: { retry_at: null, platform_scheduled: false },
      event: { type: 'delivery.taken_back', payload: { then, how: r.how } },
    });
  });
}
