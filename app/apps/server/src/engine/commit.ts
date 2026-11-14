/**
 * The commit protocol (engine.md §8), one part at a time in `seq` order:
 *
 *   1. check     delivery is publishing; the part has no success (I4) and no open attempt (I5);
 *                the previous part is live and its delay has passed; still within lateness (I11);
 *                retry budget left (§11.1); prepared refs present and unexpired (§7)
 *   2. tokens    all-or-nothing from every bucket, else retry_wait at the earliest refill (§11.2)
 *   3. token     fresh credential, single-flight refresh (§11.4)
 *   4. record    insert attempt(dispatching) and COMMIT before sending (I1); a unique violation on
 *                "one open attempt per part" (I2) means another worker owns the part: stop
 *   5. send      the irreversible call with a hard deadline and the idempotency key cc:{part_id}
 *   6. classify  one transaction: attempt outcome, part, delivery state, buckets, events (§9)
 *   7. continue  next part (honouring delay_after_prev), or published
 *
 * Native scheduling (engine.md §5) runs the same steps 2-6 from prepare with `nativeSchedule()`.
 *
 * Transactions (MariaDB): no transaction is open while a platform is called. The database-only
 * transactions around the send (`engineTx`) are run again when they lose a deadlock or a lock wait:
 * they re-read what they decide on, and running them again sends nothing. Opening the attempt
 * (`insertAttempt`) is the one transaction that is never run again: a lost race there means
 * someone else holds the part.
 */
import type { Logger } from 'pino';
import { idempotencyKeyForPart, isSafePermalink } from '@cloudclipp/shared';
import { HttpTransportError } from '../connectors/http';
import { ConnectorError, outcomes, type Outcome, type PreparedRef } from '../connectors/sdk';
import { isDeadlock, isDuplicateKey, isLockTimeout, isSignal } from '../db/errors';
import type { AttemptRow } from '../db/types';
import { emitEvent } from '../events/index';
import { toJson, type Trx } from '../db/index';
import { addMs, addSeconds, commitDeadlineMs, backoffSeconds } from './config';
import { usesNativeSchedule } from './connector-extras';
import type { EngineCore } from './core';
import { getAccessToken, markNeedsReconnect, refreshCredential } from './credentials';
import { engineCtx } from './ctx';
import { engineTx, type ETrx } from './db';
import { rethrowCrash } from './hooks';
import { finishDeliveryJob } from './jobs';
import { bundleAnyPartLive, loadBundle, mediaBytes, openAttemptOf, partInput, partIsLive, type DeliveryBundle, type PartBundle } from './load';
import { prepareOnePart, type PrepareFailure } from './prepare-part';
import {
  acceptedAtOf,
  budgetSince,
  budgetUsed,
  cleanExcerpt,
  cleanMessage,
  cleanPermalink,
  ensureReconcileTimer,
  finalizeIfDone,
  partDeadline,
  permanentFailure,
  scheduleVerify,
  stopAfterCurrentPart,
  stopForLateness,
  transientRetryAt,
} from './progress';
import { blockBuckets, bucketsFor, takeTokens } from './rate';
import { blockDelivery } from './precheck';
import { clearTimer } from './timers';
import { lockDelivery, transition } from './transition';

export type CommitMode = 'commit' | 'native';

type StepResult = 'continue' | 'done';

export interface CommitJob {
  deliveryId: string;
  /** The delivery's workspace (the engine_job row carries it): every statement names it. */
  workspaceId: string;
  token?: string;
}

/**
 * The attempt was not opened and nothing was written: someone else holds the part. Never retried.
 *   1062  duplicate key: one open attempt per part (I2), one success per part (I3), or the same
 *         attempt_no;
 *   1213  this insert lost a deadlock: on MariaDB a lost unique-key race can be reported that way
 *         instead of as 1062, and the transaction is already rolled back;
 *   1644  SIGNAL from the ledger trigger: the part already has a successful attempt (I4).
 * Anything else (a lock wait timeout, a lost connection) is thrown: nothing is sent either, and the
 * commit job tries again in 60 s.
 */
function attemptNotOpened(err: unknown): boolean {
  return isDuplicateKey(err) || isDeadlock(err) || isSignal(err);
}

/** A platform error code as stored on the attempt (`platform_code` holds at most 255 characters). */
export function cleanPlatformCode(code: string | null | undefined): string | null {
  if (code === null || code === undefined) return null;
  return code.length > 255 ? code.slice(0, 255) : code;
}

export function pendingParts(b: DeliveryBundle): PartBundle[] {
  return b.parts.filter((p) => p.row.state !== 'skipped' && !partIsLive(p));
}

/** Runs the commit protocol for a delivery until it leaves `publishing` or has to wait. */
export async function runCommit(core: EngineCore, job: CommitJob): Promise<void> {
  const log = core.log.child({ delivery_id: job.deliveryId, phase: 'commit' });
  try {
    for (let i = 0; i < 64; i++) {
      const b = await loadBundle(core, job.workspaceId, job.deliveryId);
      if (!b) break;
      if (b.delivery.state === 'preparing') {
        // A native-scheduling commit (engine.md §5). It runs as a commit-phase job, so the per-channel
        // and per-workspace commit caps and the commit job timeout apply to it like any commit (§6).
        await nativeCommitStep(core, b, log);
        break;
      }
      if (b.delivery.state !== 'publishing') break;
      const r = await commitStep(core, b, log);
      if (r === 'done') break;
    }
  } catch (err) {
    rethrowCrash(err);
    log.error({ err }, 'commit job failed; retrying in 60 s');
    await core.db
      .updateTable('delivery')
      .set({ retry_at: addSeconds(core.now(), 60) })
      .where('id', '=', job.deliveryId)
      .where('workspace_id', '=', job.workspaceId)
      .where('state', 'in', ['publishing', 'preparing'])
      .execute();
  }
  await engineTx(core.db, (trx) => finishDeliveryJob(trx, job.workspaceId, job.deliveryId, job.token));
}

async function setRetryAt(core: EngineCore, b: DeliveryBundle, at: Date | null): Promise<void> {
  await core.db.updateTable('delivery').set({ retry_at: at }).where('id', '=', b.delivery.id).where('workspace_id', '=', b.delivery.workspace_id).where('state', '=', 'publishing').execute();
}

/** One step of the protocol for the lowest pending part. */
async function commitStep(core: EngineCore, b: DeliveryBundle, log: Logger): Promise<StepResult> {
  const now = core.now();
  const pending = pendingParts(b);
  if (!pending.length) {
    await engineTx(core.db, async (trx) => {
      const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
      if (d) await finalizeIfDone(core, trx, b, d);
    });
    return 'done';
  }
  const part = pending[0] as PartBundle;
  const plog = log.child({ part_id: part.row.id });

  // I5: an open attempt blocks the part. Unknown -> reconcile decides; dispatching -> its owner (or the sweeper).
  const open = openAttemptOf(part);
  if (open) {
    if (open.outcome === 'unknown') {
      await engineTx(core.db, async (trx) => {
        // The delivery row first, then the timer: one lock order everywhere.
        await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
        await ensureReconcileTimer(core, trx, b, open);
      });
    }
    await setRetryAt(core, b, null);
    return 'done';
  }

  // "Cancel" during publishing (engine.md §13.2): the current part resolved without going live, so
  // nothing more is sent. partially_published, or cancelled when nothing went live.
  if (b.delivery.stop_requested_at) {
    await engineTx(core.db, async (trx) => {
      const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
      if (d?.state === 'publishing') await stopAfterCurrentPart(core, trx, b, d);
    });
    return 'done';
  }

  // Previous part live and its delay passed (engine.md §12).
  const prev = b.parts.filter((p) => p.row.seq < part.row.seq && p.row.state !== 'skipped').at(-1);
  let prevAcceptedAt: Date | null = null;
  if (prev) {
    if (!partIsLive(prev)) {
      plog.warn('previous part is not live; waiting');
      await setRetryAt(core, b, null);
      return 'done';
    }
    prevAcceptedAt = acceptedAtOf(prev);
    const delayEnd = prevAcceptedAt ? addSeconds(prevAcceptedAt, part.row.delay_after_prev_seconds) : now;
    if (delayEnd.getTime() > now.getTime()) {
      await setRetryAt(core, b, delayEnd);
      return 'done';
    }
  }

  // I11: never start an attempt past the part's lateness deadline.
  const deadline = partDeadline(b.delivery, prevAcceptedAt, part.row.delay_after_prev_seconds);
  if (now.getTime() > deadline.getTime()) {
    await engineTx(core.db, async (trx) => {
      const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
      if (d?.state === 'publishing') await stopForLateness(core, trx, d, `due ${b.delivery.due_at.toISOString()}, lateness ${b.delivery.max_lateness_minutes} min`);
    });
    return 'done';
  }

  // Retry budget (engine.md §11.1).
  const since = await budgetSince(core.db, b.delivery.workspace_id, b.delivery.id);
  const used = budgetUsed(part.attempts, since);
  if (used >= core.opts.maxTransientAttempts) {
    await engineTx(core.db, async (trx) => {
      const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
      if (d?.state === 'publishing') await permanentFailure(core, trx, d, part.row, `Gave up after ${used} attempts that could not be completed.`);
    });
    return 'done';
  }

  // Prepared refs must exist and be unexpired (engine.md §7: expired refs re-prepare first).
  if (part.row.prepared_ref === null || (part.row.prepared_expires_at && part.row.prepared_expires_at.getTime() <= now.getTime())) {
    const r = await prepareOnePart(core, b, part, plog, { reuse: part.row.prepared_expires_at === null || part.row.prepared_expires_at.getTime() > now.getTime() });
    // `superseded`: the delivery moved on or another worker is sending the part. The next step
    // re-reads the delivery and ends on what it finds (an open attempt, another state, a live part).
    if (r.status === 'prepared' || r.status === 'superseded') return 'continue';
    await handlePrepareFailureWhilePublishing(core, b, part, r);
    return 'done';
  }

  return attemptPart(core, b, part, 'commit', plog);
}

async function handlePrepareFailureWhilePublishing(
  core: EngineCore,
  b: DeliveryBundle,
  part: PartBundle,
  r: PrepareFailure,
): Promise<void> {
  await engineTx(core.db, async (trx) => {
    const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
    if (!d || d.state !== 'publishing') return;
    const live = bundleAnyPartLive(b);
    if (r.kind === 'validation' || r.kind === 'media_rejected' || r.kind === 'policy_blocked') {
      await permanentFailure(core, trx, d, part.row, r.message, { kind: r.kind, platformCode: r.platformCode ?? null });
    } else if (r.kind === 'auth_revoked' || r.kind === 'permission_missing' || r.kind === 'auth_expired') {
      await markNeedsReconnect(core, trx, b.channel, r.message);
      await transition(trx, { delivery: d, to: 'paused', trigger: 'auth_failure', actor: 'engine', reason: r.message, anyPartLive: live, at: core.now(), set: { retry_at: null } });
    } else {
      const retryAt = r.retryAt ?? addSeconds(core.now(), backoffSeconds(core.opts, core.opts.transientBackoffSeconds, 0));
      await transition(trx, { delivery: d, to: 'retry_wait', trigger: 'retryable_failure', actor: 'engine', reason: `Preparing failed, retrying: ${r.message}`, anyPartLive: live, at: core.now(), set: { retry_at: retryAt } });
    }
  });
}

/**
 * Inserts the attempt and commits it (I1). Null when another worker owns the part or the state moved.
 *
 * Under the same delivery lock it reads the part's `prepared_ref` again and puts it on `part.row`:
 * what is sent is the reference stored at the moment the attempt was opened, and from then on
 * prepare cannot replace it (prepare-part.ts). So the reference reconcile later reads from the
 * part is the one this attempt sent.
 *
 * A plain transaction, on purpose not `engineTx`: opening an attempt is never tried again here. The
 * insert stays a plain INSERT that fails loudly (never INSERT IGNORE or ON DUPLICATE KEY UPDATE),
 * and the error is caught outside the transaction callback, after the rollback.
 */
async function insertAttempt(core: EngineCore, b: DeliveryBundle, part: PartBundle, deadlineMs: number, mode: CommitMode): Promise<AttemptRow | null> {
  const now = core.now();
  const workspaceId = b.delivery.workspace_id;
  try {
    return await core.db.transaction().execute(async (trx) => {
      const d = await lockDelivery(trx, b.delivery.id, workspaceId);
      const expected = mode === 'native' ? 'preparing' : 'publishing';
      if (!d || d.state !== expected) return null;
      const p = await trx
        .selectFrom('part')
        .select(['state', 'prepared_ref', 'prepared_expires_at'])
        .where('id', '=', part.row.id)
        .where('workspace_id', '=', workspaceId)
        .executeTakeFirst();
      if (!p || p.state === 'skipped' || p.state === 'live') return null;
      // The reference was cleared since this job read the part (an edit, a reconcile): nothing to send.
      if (p.prepared_ref === null) return null;
      part.row.prepared_ref = p.prepared_ref;
      part.row.prepared_expires_at = p.prepared_expires_at;
      const max = await trx
        .selectFrom('attempt')
        .select((eb) => eb.fn.max<number>('attempt_no').as('n'))
        .where('part_id', '=', part.row.id)
        .where('workspace_id', '=', workspaceId)
        .executeTakeFirst();
      // INSERT … RETURNING: the row comes back from the insert itself, inside this transaction.
      return trx
        .insertInto('attempt')
        .values({
          workspace_id: b.delivery.workspace_id,
          part_id: part.row.id,
          attempt_no: Number(max?.n ?? 0) + 1,
          idem_key: idempotencyKeyForPart(part.row.id),
          outcome: 'dispatching',
          dispatched_at: now,
          deadline_at: addMs(now, deadlineMs),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  } catch (err) {
    if (attemptNotOpened(err)) return null; // I2 / I4: another worker owns this part; nothing written, do not send
    throw err;
  }
}

/** Sends the irreversible request and maps every failure to an Outcome (engine.md §9 mapping order). */
async function send(core: EngineCore, b: DeliveryBundle, part: PartBundle, attempt: AttemptRow, deadlineMs: number, mode: CommitMode, log: Logger): Promise<Outcome> {
  // Connectors with a resumable session (YouTube) store it on the part before sending any bytes, so
  // reconcile can probe the session after a crash or an unknown outcome (platforms/youtube.md §3).
  // One statement outside any transaction, committed before the connector sends any bytes. A lost
  // deadlock or lock wait wrote nothing, so the statement is simply run again: thrown from inside
  // the connector it would be taken for an unknown outcome. `numUpdatedRows` counts matched rows, so
  // storing the same ref twice still counts 1.
  const checkpoint = async (next: PreparedRef): Promise<void> => {
    const json = toJson(next);
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await core.db
          .updateTable('part')
          .set({ prepared_ref: json })
          .where('id', '=', part.row.id)
          .where('workspace_id', '=', b.delivery.workspace_id)
          .where('state', 'not in', ['live', 'skipped'])
          .executeTakeFirst();
        if (Number(res.numUpdatedRows) !== 1) throw new Error('The part changed while sending; nothing was sent.');
        break;
      } catch (err) {
        if (attempt >= 4 || !(isDeadlock(err) || isLockTimeout(err))) throw err;
      }
    }
    part.row.prepared_ref = next;
  };
  const { ctx } = await engineCtx(core, b, deadlineMs, log.child({ attempt_id: attempt.id }), { checkpoint });
  const input = partInput(b, part);
  const ref = (part.row.prepared_ref ?? null) as PreparedRef | null;
  try {
    if (mode === 'native') {
      if (!b.connector.nativeSchedule) return outcomes.notSent('validation', 'This platform does not support native scheduling.');
      return await b.connector.nativeSchedule(ctx, input, b.settings, ref, b.delivery.due_at, attempt.idem_key);
    }
    return await b.connector.commit(ctx, input, b.settings, ref, attempt.idem_key);
  } catch (err) {
    rethrowCrash(err);
    if (err instanceof HttpTransportError) {
      return err.sent === 'no' ? outcomes.notSent('transient', `Could not reach the platform (${err.code ?? err.phase}).`) : outcomes.unknown(`The request may have been processed (${err.code ?? err.phase}).`);
    }
    if (err instanceof ConnectorError) {
      // Auth errors are raised before anything is sent (token refresh); anything else might be after.
      if (err.kind === 'auth_expired' || err.kind === 'auth_revoked' || err.kind === 'permission_missing') return outcomes.notSent(err.kind, err.userMessage);
      if (err.kind === 'outcome_unknown') return outcomes.unknown(err.userMessage);
      return outcomes.unknown(`Connector error after the request may have been sent: ${err.userMessage}`);
    }
    log.error({ err }, 'connector threw during commit; treating the outcome as unknown');
    return outcomes.unknown('The connector failed while sending; the outcome is unknown.');
  }
}

/** Steps 2-6 for one part. */
export async function attemptPart(core: EngineCore, b: DeliveryBundle, part: PartBundle, mode: CommitMode, log: Logger): Promise<StepResult> {
  const now = core.now();
  const hooks = core.opts.hooks;
  const deadlineMs = commitDeadlineMs(core.opts, mediaBytes(part));
  const buckets = bucketsFor(b.connector, b.channel);
  const expected = mode === 'native' ? 'preparing' : 'publishing';

  // 2. rate tokens, all or nothing (before anything is recorded or sent: a lost lock race runs it again)
  const take = await engineTx(core.db, (trx) => takeTokens(trx, buckets, now));
  if (!take.ok) {
    await engineTx(core.db, async (trx) => {
      const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
      if (!d || d.state !== expected) return;
      if (mode === 'native') {
        await transition(trx, { delivery: d, to: 'scheduled', trigger: 'prepare_transient_failure', actor: 'engine', reason: take.reason, anyPartLive: false, at: now, set: { retry_at: take.retryAt } });
      } else {
        await transition(trx, { delivery: d, to: 'retry_wait', trigger: 'retryable_failure', actor: 'engine', reason: take.reason, anyPartLive: bundleAnyPartLive(b), at: now, set: { retry_at: take.retryAt } });
      }
    });
    return 'done';
  }

  // 3. fresh credential (single-flight refresh)
  try {
    await getAccessToken(core, b.channel, b.connector, deadlineMs + core.opts.tokenFreshMarginSeconds * 1000);
  } catch (err) {
    rethrowCrash(err);
    const ce = err instanceof ConnectorError ? err : new ConnectorError('transient', 'Could not read the channel credential.');
    await applyPreSendFailure(core, b, part, mode, ce);
    return 'done';
  }

  // 4. record the attempt, COMMIT before sending (I1)
  await hooks.killPoint?.('before_attempt_insert', { deliveryId: b.delivery.id, partId: part.row.id });
  const attempt = await insertAttempt(core, b, part, deadlineMs, mode);
  if (!attempt) return 'done';
  // Never send without the committed row in hand (its id and idempotency key).
  if (!attempt.id || !attempt.idem_key || attempt.outcome !== 'dispatching') throw new Error('The attempt row was not read back; nothing was sent.');
  core.stats.attempts++;
  const alog = log.child({ attempt_id: attempt.id });
  await hooks.killPoint?.('after_attempt_insert', { deliveryId: b.delivery.id, partId: part.row.id, attemptId: attempt.id });

  // 5. send
  const outcome = await send(core, b, part, attempt, deadlineMs, mode, alog);
  await hooks.killPoint?.('after_send', { deliveryId: b.delivery.id, partId: part.row.id, attemptId: attempt.id });

  // 6. classify
  return recordOutcome(core, b, part, attempt, outcome, mode, alog);
}

/**
 * Native scheduling (engine.md §5), run by a COMMIT-phase job while the delivery is `preparing`: the
 * prepare job prepared the part and handed over (retry_at set); the dispatcher claimed it under the
 * commit caps. Re-checks everything, then runs the commit protocol with the platform's schedule
 * parameter. Whenever native scheduling no longer applies (the due time is too close, the part is
 * already live or not prepared), the delivery simply becomes `ready` and commits at its due time.
 */
export async function nativeCommitStep(core: EngineCore, b: DeliveryBundle, log: Logger): Promise<void> {
  const now = core.now();
  const toReady = async (reason: string, open?: AttemptRow) => {
    await engineTx(core.db, async (trx) => {
      // The delivery row first, then the timer (inserting a timer share-locks the delivery row
      // through its foreign key; taking the row lock afterwards is a deadlock between two sessions).
      const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
      if (open?.outcome === 'unknown') await ensureReconcileTimer(core, trx, b, open);
      if (d?.state === 'preparing') await transition(trx, { delivery: d, to: 'ready', trigger: 'prepare_succeeded', actor: 'engine', reason, anyPartLive: false, at: now, set: { retry_at: null } });
    });
  };
  const root = b.parts[0];
  if (!root || b.parts.length !== 1 || partIsLive(root)) return toReady('Prepared and waiting for the due time.');
  const open = openAttemptOf(root);
  if (open) return toReady('Prepared; confirming the scheduled post with the platform.', open);
  const refOk = root.row.prepared_ref !== null && (root.row.prepared_expires_at === null || root.row.prepared_expires_at.getTime() > now.getTime());
  if (!refOk || !usesNativeSchedule(b.connector, partInput(b, root), b.settings, { dueAt: b.delivery.due_at, now })) {
    return toReady('Prepared and waiting for the due time.');
  }
  const since = await budgetSince(core.db, b.delivery.workspace_id, b.delivery.id);
  if (budgetUsed(root.attempts, since) >= core.opts.maxTransientAttempts) {
    await engineTx(core.db, async (trx) => {
      const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
      if (d?.state === 'preparing') await blockDelivery(core, trx, d, 'Scheduling on the platform failed too many times.');
    });
    return;
  }
  await attemptPart(core, b, root, 'native', log.child({ part_id: root.row.id }));
}

/** A failure before anything was recorded (credential): no attempt row exists. */
async function applyPreSendFailure(core: EngineCore, b: DeliveryBundle, part: PartBundle, mode: CommitMode, err: ConnectorError): Promise<void> {
  const now = core.now();
  await engineTx(core.db, async (trx) => {
    const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
    if (!d) return;
    const live = bundleAnyPartLive(b);
    const auth = err.kind === 'auth_revoked' || err.kind === 'permission_missing' || err.kind === 'auth_expired';
    if (auth) await markNeedsReconnect(core, trx, b.channel, err.userMessage);
    if (mode === 'native') {
      if (d.state !== 'preparing') return;
      if (auth) await blockDelivery(core, trx, d, err.userMessage);
      else await transition(trx, { delivery: d, to: 'scheduled', trigger: 'prepare_transient_failure', actor: 'engine', reason: err.userMessage, anyPartLive: false, at: now, set: { retry_at: addSeconds(now, backoffSeconds(core.opts, core.opts.transientBackoffSeconds, 0)) } });
      return;
    }
    if (d.state !== 'publishing') return;
    if (auth) await transition(trx, { delivery: d, to: 'paused', trigger: 'auth_failure', actor: 'engine', reason: err.userMessage, anyPartLive: live, at: now, set: { retry_at: null } });
    else await transition(trx, { delivery: d, to: 'retry_wait', trigger: 'retryable_failure', actor: 'engine', reason: err.userMessage, anyPartLive: live, at: now, set: { retry_at: err.retryAt ?? addSeconds(now, backoffSeconds(core.opts, core.opts.transientBackoffSeconds, 0)) } });
  });
  void part;
}

interface ClassifyState {
  refreshAfter: boolean;
  result: StepResult;
  /**
   * The connector's new count of consecutive platform_down failures, when this outcome changes it.
   * Written to the in-process counter only after the classify transaction has committed, so a
   * transaction that is run again after a lost lock race does not count twice.
   */
  platformDownStreak?: number;
  /** I6: accepted without the permalink the manifest requires: read it back right away. */
  fillPermalink?: string;
}

/**
 * I6 (engine.md §8): `accepted` needs a permalink unless the manifest says the platform has none or
 * gives it later (`deferred`). When a `required` connector's answer had none, read the post back once
 * (a status read, bounded by its own deadline) and record the permalink on the attempt and the part.
 * If the read fails the post is still live and recorded; the verify read fills it later.
 */
async function fillPermalink(core: EngineCore, b: DeliveryBundle, part: PartBundle, attemptId: string, platformId: string, log: Logger): Promise<void> {
  if (!b.connector.verify) {
    log.warn('accepted without a permalink and the connector has no read-back');
    return;
  }
  try {
    const { ctx } = await engineCtx(core, b, core.opts.deadlines.statusReadMs, log);
    const r = await b.connector.verify(ctx, platformId);
    if (!r.permalink || !isSafePermalink(r.permalink)) {
      log.warn('accepted without a permalink; the read-back gave none either (verify will retry)');
      return;
    }
    const permalink = r.permalink;
    const workspaceId = b.delivery.workspace_id;
    await engineTx(core.db, async (trx) => {
      await trx.updateTable('attempt').set({ permalink }).where('id', '=', attemptId).where('workspace_id', '=', workspaceId).where('permalink', 'is', null).execute();
      await trx.updateTable('part').set({ permalink }).where('id', '=', part.row.id).where('workspace_id', '=', workspaceId).where('permalink', 'is', null).execute();
    });
  } catch (err) {
    rethrowCrash(err);
    log.warn({ err: err instanceof Error ? err.message : String(err) }, 'accepted without a permalink; reading it back failed (verify will retry)');
  }
}

/** Step 6: one transaction for the attempt, the part, the delivery and buckets (engine.md §9). */
async function recordOutcome(core: EngineCore, b: DeliveryBundle, part: PartBundle, attempt: AttemptRow, outcome: Outcome, mode: CommitMode, log: Logger): Promise<StepResult> {
  const now = core.now();
  const buckets = bucketsFor(b.connector, b.channel);
  const connectorId = b.channel.connector_id;
  const since = await budgetSince(core.db, b.delivery.workspace_id, b.delivery.id);
  const streakBefore = core.stats.platformDownStreak.get(connectorId) ?? 0;

  // The request has left, but this transaction is database work only: after a lost deadlock or lock
  // wait (the whole transaction was rolled back) it runs again and sends nothing. It re-reads the
  // attempt under the delivery lock, so it records the answer once. Dropping a definite answer
  // instead would leave the attempt `dispatching` for the sweeper and a reconcile.
  const state: ClassifyState = await engineTx(
    core.db,
    async (trx) => {
    const out: ClassifyState = { refreshAfter: false, result: 'done' };
    const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
    if (!d) return out;
    const live = bundleAnyPartLive(b);

    // The attempt must still be `dispatching`. If this worker stalled past 2 x the deadline, the
    // sweeper already turned it into `unknown` (engine.md §13.5) and a reconcile is pending: a
    // definite `accepted` answer then closes it as `reconciled_found` (the ledger allows only
    // unknown -> reconciled_*), and any other answer is left to the reconcile. Anything else means the
    // attempt was already resolved: nothing to record.
    const current = await trx.selectFrom('attempt').select(['outcome']).where('id', '=', attempt.id).where('workspace_id', '=', d.workspace_id).forUpdate().executeTakeFirst();
    if (current?.outcome !== 'dispatching' && current?.outcome !== 'unknown') return out;
    const late = current.outcome === 'unknown';
    if (late && outcome.outcome !== 'accepted') {
      log.warn({ outcome: outcome.outcome }, 'the platform answered after the attempt was marked unknown; the reconcile decides');
      await trx.updateTable('attempt').set({ message: cleanMessage(`The platform answered after the attempt was marked unknown (${outcome.outcome}): ${outcome.message}`) }).where('id', '=', attempt.id).where('workspace_id', '=', d.workspace_id).execute();
      await ensureReconcileTimer(core, trx, b, attempt);
      if (mode === 'native' && d.state === 'preparing') {
        await transition(trx, { delivery: d, to: 'ready', trigger: 'prepare_succeeded', actor: 'engine', reason: 'Prepared; confirming whether the platform accepted the scheduled post.', anyPartLive: false, at: now, set: { retry_at: null } });
      }
      return out;
    }

    if (outcome.outcome === 'accepted') {
      if (late) {
        await markFound(core, trx, attempt, d.workspace_id, { platformId: outcome.platformId, permalink: cleanPermalink(outcome.permalink), message: 'The platform confirmed the post after the attempt was marked unknown.' });
        await clearTimer(trx, d.workspace_id, d.id, 'reconcile');
      } else {
        await trx
          .updateTable('attempt')
          .set({ outcome: 'accepted', platform_id: outcome.platformId, permalink: cleanPermalink(outcome.permalink), resolved_at: now, error_kind: null })
          .where('id', '=', attempt.id)
          .where('workspace_id', '=', d.workspace_id)
          .where('outcome', '=', 'dispatching')
          .execute();
        await trx
          .updateTable('part')
          .set({ state: 'live', platform_id: outcome.platformId, permalink: cleanPermalink(outcome.permalink), accepted_at: now })
          .where('id', '=', part.row.id)
          .where('workspace_id', '=', d.workspace_id)
          .execute();
      }
      out.platformDownStreak = 0;
      if (!cleanPermalink(outcome.permalink) && b.connector.manifest.permalink === 'required') out.fillPermalink = outcome.platformId;
      if (mode === 'native') {
        if (d.state === 'preparing') {
          await transition(trx, {
            delivery: d,
            to: 'ready',
            trigger: 'prepare_succeeded',
            actor: 'engine',
            reason: `Scheduled on the platform for ${b.delivery.due_at.toISOString()}.`,
            anyPartLive: false,
            at: now,
            set: { platform_scheduled: true, retry_at: null },
          });
          await scheduleVerify(core, trx, b, b.delivery.due_at, 'native');
        }
      } else {
        const done = await finalizeIfDone(core, trx, b, d);
        if (!done && d.state === 'publishing') {
          const next = pendingParts(b).find((p) => p.row.id !== part.row.id);
          if (next && next.row.delay_after_prev_seconds > 0) {
            await trx.updateTable('delivery').set({ retry_at: addSeconds(now, next.row.delay_after_prev_seconds) }).where('id', '=', d.id).where('workspace_id', '=', d.workspace_id).execute();
          } else out.result = 'continue';
        }
      }
    } else if (outcome.outcome === 'unknown') {
      await trx
        .updateTable('attempt')
        .set({ outcome: 'unknown', error_kind: 'outcome_unknown', message: cleanMessage(outcome.message), response_excerpt: cleanExcerpt(outcome.excerpt) })
        .where('id', '=', attempt.id)
        .where('workspace_id', '=', d.workspace_id)
        .execute();
      await ensureReconcileTimer(core, trx, b, attempt);
      if (mode === 'native') {
        // Prepared; the reconcile decides whether the platform holds the scheduled post.
        if (d.state === 'preparing') {
          await transition(trx, { delivery: d, to: 'ready', trigger: 'prepare_succeeded', actor: 'engine', reason: 'Prepared; confirming whether the platform accepted the scheduled post.', anyPartLive: false, at: now, set: { retry_at: null } });
        }
      } else {
        await trx.updateTable('delivery').set({ retry_at: null, state_reason: 'Checking whether the post went out (the platform did not confirm).' }).where('id', '=', d.id).where('workspace_id', '=', d.workspace_id).where('state', '=', 'publishing').execute();
      }
    } else {
      const kind = outcome.kind;
      const message = outcome.message;
      const platformCode = outcome.outcome === 'rejected' ? cleanPlatformCode(outcome.platformCode) : null;
      await trx
        .updateTable('attempt')
        .set({
          outcome: outcome.outcome,
          error_kind: kind,
          platform_code: platformCode,
          message: cleanMessage(message),
          response_excerpt: outcome.outcome === 'rejected' ? cleanExcerpt(outcome.excerpt) : null,
          resolved_at: now,
        })
        .where('id', '=', attempt.id)
        .where('workspace_id', '=', d.workspace_id)
        .execute();
      const expected = mode === 'native' ? 'preparing' : 'publishing';
      if (d.state === expected) await applyFailure(core, trx, b, d, part, attempt, outcome, since, buckets, out, mode, streakBefore);
    }

    await core.opts.hooks.killPoint?.('after_classify', { deliveryId: b.delivery.id, partId: part.row.id, attemptId: attempt.id });
    void live;
    return out;
    },
    { tries: 6 },
  );
  if (state.platformDownStreak !== undefined) core.stats.platformDownStreak.set(connectorId, state.platformDownStreak);

  if (state.fillPermalink) await fillPermalink(core, b, part, attempt.id, state.fillPermalink, log);

  if (state.refreshAfter) {
    try {
      await refreshCredential(core, b.channel, b.connector);
      if (mode === 'commit') return 'continue';
      // Native scheduling: prepare again right away with the fresh token.
      await engineTx(core.db, async (trx) => {
        const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
        if (d?.state !== 'preparing') return;
        await transition(trx, { delivery: d, to: 'scheduled', trigger: 'prepare_transient_failure', actor: 'engine', reason: 'The token was refreshed; preparing again.', anyPartLive: false, at: core.now(), set: { retry_at: null } });
      });
      return 'done';
    } catch (err) {
      rethrowCrash(err);
      const ce = err instanceof ConnectorError ? err : new ConnectorError('transient', 'Token refresh failed.');
      await applyPreSendFailure(core, b, part, mode, ce.kind === 'transient' ? ce : new ConnectorError('auth_revoked', ce.userMessage));
      return 'done';
    }
  }
  return state.result;
}

type FailureOutcome = Extract<Outcome, { outcome: 'rejected' | 'not_sent' }>;

async function applyFailure(
  core: EngineCore,
  trx: ETrx,
  b: DeliveryBundle,
  d: NonNullable<Awaited<ReturnType<typeof lockDelivery>>>,
  part: PartBundle,
  attempt: AttemptRow,
  outcome: FailureOutcome,
  since: Date | null,
  buckets: ReturnType<typeof bucketsFor>,
  out: ClassifyState,
  mode: CommitMode,
  /** The connector's consecutive platform_down failures before this outcome. */
  streakBefore: number,
): Promise<void> {
  const now = core.now();
  const live = bundleAnyPartLive(b);
  const kind = outcome.kind;
  const platformCode = outcome.outcome === 'rejected' ? cleanPlatformCode(outcome.platformCode) : null;
  const toRetry = async (retryAt: Date, reason: string) => {
    if (mode === 'native') {
      await transition(trx, { delivery: d, to: 'scheduled', trigger: 'prepare_transient_failure', actor: 'engine', reason, anyPartLive: false, at: now, set: { retry_at: retryAt } });
    } else {
      await transition(trx, { delivery: d, to: 'retry_wait', trigger: 'retryable_failure', actor: 'engine', reason, anyPartLive: live, at: now, set: { retry_at: retryAt } });
    }
  };
  const toPermanent = async (reason: string) => {
    if (mode === 'native') {
      await blockDelivery(core, trx, d, reason, { platformRejected: kind === 'validation' || kind === 'media_rejected' || kind === 'policy_blocked' });
    } else {
      await permanentFailure(core, trx, d, part.row, reason, { kind, platformCode });
    }
  };

  // "Cancel" during publishing (engine.md §13.2): the current part did not go live, so stop here
  // instead of retrying it. partially_published, or cancelled when nothing went live.
  if (mode === 'commit' && d.stop_requested_at) {
    if (kind === 'auth_revoked' || kind === 'permission_missing') await markNeedsReconnect(core, trx, b.channel, outcome.message);
    await stopAfterCurrentPart(core, trx, b, d);
    return;
  }

  switch (kind) {
    case 'auth_expired': {
      const since2 = since?.getTime() ?? 0;
      const prior = part.attempts.filter((a) => a.id !== attempt.id && a.error_kind === 'auth_expired' && a.dispatched_at.getTime() >= since2).length;
      if (prior === 0) {
        out.refreshAfter = true; // refresh once, then a new attempt
        return;
      }
      await markNeedsReconnect(core, trx, b.channel, outcome.message);
      if (mode === 'native') await toPermanent(outcome.message);
      else await transition(trx, { delivery: d, to: 'paused', trigger: 'auth_failure', actor: 'engine', reason: outcome.message, anyPartLive: live, at: now, set: { retry_at: null } });
      return;
    }
    case 'auth_revoked':
    case 'permission_missing': {
      await markNeedsReconnect(core, trx, b.channel, outcome.message);
      if (mode === 'native') await toPermanent(outcome.message);
      else await transition(trx, { delivery: d, to: 'paused', trigger: 'auth_failure', actor: 'engine', reason: outcome.message, anyPartLive: live, at: now, set: { retry_at: null } });
      return;
    }
    case 'rate_limited': {
      const retryAt = outcome.retryAt && outcome.retryAt.getTime() > now.getTime() ? outcome.retryAt : addSeconds(now, core.opts.rateLimitFallbackSeconds);
      await blockBuckets(trx, buckets, retryAt, now);
      await toRetry(retryAt, `Rate limited by the platform; retrying at ${retryAt.toISOString()}.`);
      return;
    }
    case 'quota_exhausted': {
      const retryAt = outcome.retryAt && outcome.retryAt.getTime() > now.getTime() ? outcome.retryAt : addSeconds(now, 3600);
      await blockBuckets(trx, buckets, retryAt, now);
      await emitEvent(trx as unknown as Trx, {
        type: 'channel.unhealthy',
        subjectKind: 'channel',
        subjectId: b.channel.id,
        workspaceId: b.channel.workspace_id,
        payload: { channelId: b.channel.id, deliveryId: b.delivery.id, reason: 'quota_exhausted', message: outcome.message, resetAt: retryAt.toISOString(), at: now.toISOString() },
      });
      await toRetry(retryAt, `Platform quota used up (${outcome.message}); waiting for the reset at ${retryAt.toISOString()}.`);
      return;
    }
    case 'validation':
    case 'media_rejected':
    case 'policy_blocked': {
      if (kind === 'media_rejected') core.log.warn({ delivery_id: b.delivery.id, rule: outcome.outcome === 'rejected' ? outcome.rule : undefined }, 'platform rejected media that pre-flight passed (pre-flight rules gap)');
      await toPermanent(outcome.message);
      return;
    }
    case 'transient':
    case 'platform_down':
    default: {
      if (kind === 'platform_down') {
        const streak = streakBefore + 1;
        out.platformDownStreak = streak;
        if (streak === core.opts.platformDownAlertAfter) {
          await emitEvent(trx as unknown as Trx, {
            type: 'channel.unhealthy',
            subjectKind: 'channel',
            subjectId: b.channel.id,
            workspaceId: b.channel.workspace_id,
            payload: { channelId: b.channel.id, reason: 'platform_down', failures: streak, at: now.toISOString() },
          });
        }
      }
      const refreshed: AttemptRow = { ...attempt, outcome: outcome.outcome, error_kind: kind };
      const used = budgetUsed([...part.attempts.filter((a) => a.id !== attempt.id), refreshed], since);
      if (used >= core.opts.maxTransientAttempts) {
        await toPermanent(`Gave up after ${used} failed attempts: ${outcome.message}`);
        return;
      }
      const retryAt = outcome.outcome === 'not_sent' && outcome.retryAt ? outcome.retryAt : transientRetryAt(core, used);
      await toRetry(retryAt, `${outcome.message} Retrying (attempt ${used + 1} of ${core.opts.maxTransientAttempts}).`);
      return;
    }
  }
}

/** Resolves an unknown attempt as found (reconcile or a person). Returns the platform id written. */
export async function markFound(
  core: EngineCore,
  trx: ETrx,
  attempt: Pick<AttemptRow, 'id' | 'part_id'>,
  workspaceId: string,
  found: { platformId: string | null; permalink: string | null; message?: string },
): Promise<void> {
  const now = core.now();
  await trx
    .updateTable('attempt')
    .set({
      outcome: 'reconciled_found',
      ...(found.platformId ? { platform_id: found.platformId } : {}),
      permalink: cleanPermalink(found.permalink),
      resolved_at: now,
      ...(found.message ? { message: cleanMessage(found.message) } : {}),
    })
    .where('id', '=', attempt.id)
    .where('workspace_id', '=', workspaceId)
    .where('outcome', '=', 'unknown')
    .execute();
  await trx
    .updateTable('part')
    .set({ state: 'live', platform_id: found.platformId, permalink: cleanPermalink(found.permalink), accepted_at: now })
    .where('id', '=', attempt.part_id)
    .where('workspace_id', '=', workspaceId)
    .execute();
}
