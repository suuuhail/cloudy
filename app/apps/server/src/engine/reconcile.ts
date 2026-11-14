/**
 * Reconcile (engine.md §10): decide whether an `unknown` attempt created the post. Only reconcile or
 * a person may close an unknown attempt (I5).
 *
 *   native_key   resend with the same idempotency key       -> found / (re-)accepted
 *   record_key   read the record id chosen before sending   -> found / absent
 *   container    read the container / upload session        -> found / absent (/ reprepare)
 *   lookup       fingerprint search of recent posts         -> found / absent after TWO absent reads
 *                                                              (+60 s and +5 min after dispatch)
 *   none         no way to check                            -> needs_review
 *
 * reconciled_absent closes the attempt; the next attempt counts against the retry budget.
 * A `found` that names a post already recorded for another part of the channel is refused (a person
 * decides): one platform post never belongs to two deliveries. Lookups are also given those ids.
 * A post found for a part whose earlier absent verdict came from a lookup (the channel's strategy, or
 * a connector's lookup fallback: attempt.absent_by_lookup) raises delivery.possible_duplicate and
 * counts found_after_absent (should stay 0).
 * An undeterminable native-scheduling commit is reported before the due time (needs_review).
 *
 * The platform read (for native_key: the resend) runs with no transaction open. The verdict is then
 * written in one database-only transaction that re-checks `outcome = 'unknown'` under the delivery
 * lock; it is run again after a lost deadlock or lock wait, which sends nothing.
 */
import type { Logger } from 'pino';
import { sql } from 'kysely';
import type { IdempotencyStrategy } from '@cloudclipp/shared';
import { channelRefFromRow } from '../connectors/context';
import { HttpTransportError } from '../connectors/http';
import { ConnectorError, idempotencyStrategyFor, type AttemptInput, type PreparedRef, type ReconcileResult } from '../connectors/sdk';
import type { Trx } from '../db/index';
import type { AttemptRow, JsonObject, JsonValue } from '../db/types';
import { emitEvent } from '../events/index';
import { isSecretKey } from '../log';
import { addSeconds, backoffSeconds, commitDeadlineMs } from './config';
import type { EngineCore } from './core';
import { engineCtx } from './ctx';
import { engineTx, type EngineTimerRow, type EQueryable } from './db';
import { rethrowCrash } from './hooks';
import { cleanPlatformCode, markFound } from './commit';
import { loadBundle, mediaBytes, partInput, type DeliveryBundle, type PartBundle } from './load';
import { acceptedAtOf, cleanMessage, finalizeIfDone, partDeadline, permanentFailure, scheduleVerify, stopAfterCurrentPart, wake } from './progress';
import { clearTimer, payloadNumber, payloadString, setTimer, claimMatches } from './timers';
import { lockDelivery, transition } from './transition';

/** Upper bound for a connector-requested reconcile delay, and how often it may defer. */
const MAX_RECONCILE_DEFER_MS = 6 * 3600_000;
const MAX_RECONCILE_DEFERRALS = 8;

export interface ReconcileJob {
  deliveryId: string;
  /** The delivery's workspace (the timer row carries it): every statement names it. */
  workspaceId: string;
  timerId?: string;
  /** Claim token of the timer firing (from the dispatcher). */
  claim?: string;
}

/** Drops secret-looking keys (event payloads refuse them) and redacts strings. */
export function safeEvidence(v: JsonValue | undefined, depth = 0): JsonValue {
  if (v === undefined) return null;
  if (typeof v === 'string') return cleanMessage(v) ?? '';
  if (v === null || typeof v !== 'object') return v;
  if (depth > 4) return '[…]';
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => safeEvidence(x, depth + 1));
  const out: JsonObject = {};
  for (const [k, val] of Object.entries(v)) if (!isSecretKey(k)) out[k] = safeEvidence(val, depth + 1);
  return out;
}

function attemptInput(a: AttemptRow, claimedPlatformIds: readonly string[]): AttemptInput {
  return { id: a.id, attemptNo: a.attempt_no, idemKey: a.idem_key, outcome: a.outcome, dispatchedAt: a.dispatched_at, deadlineAt: a.deadline_at, platformId: a.platform_id, claimedPlatformIds };
}

/** How far back other parts' platform ids are collected (lookups search from dispatched_at − 2 min). */
const CLAIMED_WINDOW_MS = 6 * 3600_000;

/**
 * Platform post ids already recorded for OTHER parts of the same channel (R-LOOKUP-1). A lookup
 * fingerprint (text, media count, parent) cannot tell two deliveries with identical text apart: a
 * post another delivery already owns is never this part's post.
 */
export async function claimedPlatformIds(db: EQueryable, workspaceId: string, channelId: string, partId: string, since: Date): Promise<string[]> {
  const res = await sql<{ platform_id: string }>`
    select distinct x.platform_id from (
      select p.platform_id from part p
      join delivery d on d.id = p.delivery_id and d.workspace_id = p.workspace_id
      where d.workspace_id = ${workspaceId} and d.channel_id = ${channelId} and p.id <> ${partId} and p.platform_id is not null
        and (p.accepted_at is null or p.accepted_at >= ${since})
      union all
      select a.platform_id from attempt a
      join part p on p.id = a.part_id and p.workspace_id = a.workspace_id
      join delivery d on d.id = p.delivery_id and d.workspace_id = p.workspace_id
      where d.workspace_id = ${workspaceId} and d.channel_id = ${channelId} and a.part_id <> ${partId} and a.platform_id is not null
        and a.outcome in ('accepted', 'reconciled_found') and a.dispatched_at >= ${since}
    ) x
    limit 1000`.execute(db);
  return res.rows.map((r) => r.platform_id);
}

function findAttempt(b: DeliveryBundle, attemptId: string | undefined): { part: PartBundle; attempt: AttemptRow } | null {
  for (const part of b.parts) {
    const attempt = attemptId ? part.attempts.find((a) => a.id === attemptId) : part.attempts.find((a) => a.outcome === 'unknown');
    if (attempt) return { part, attempt };
  }
  return null;
}

export async function runReconcile(core: EngineCore, job: ReconcileJob): Promise<void> {
  const log = core.log.child({ delivery_id: job.deliveryId, phase: 'reconcile' });
  const timer = await core.db
    .selectFrom('engine_timer')
    .selectAll()
    .where('workspace_id', '=', job.workspaceId)
    .where('delivery_id', '=', job.deliveryId)
    .where('kind', '=', 'reconcile')
    .$if(job.timerId !== undefined, (q) => q.where('id', '=', job.timerId as string))
    .executeTakeFirst();
  if (!timer || !claimMatches(timer, job.claim)) return;
  const b = await loadBundle(core, job.workspaceId, job.deliveryId);
  const hit = b ? findAttempt(b, payloadString(timer.payload, 'attemptId')) : null;
  if (!b || !hit || hit.attempt.outcome !== 'unknown' || b.delivery.state === 'needs_review') {
    await clearTimer(core.db, job.workspaceId, job.deliveryId, 'reconcile', timer.id);
    return;
  }
  await reconcileAttempt(core, b, hit.part, hit.attempt, timer, log.child({ part_id: hit.part.row.id, attempt_id: hit.attempt.id }));
}

async function reconcileAttempt(core: EngineCore, b: DeliveryBundle, part: PartBundle, attempt: AttemptRow, timer: EngineTimerRow, log: Logger): Promise<void> {
  const strategy: IdempotencyStrategy = idempotencyStrategyFor(b.connector, channelRefFromRow(b.channel));
  const now = core.now();
  const reads = payloadNumber(timer.payload, 'absentReads');
  const failures = payloadNumber(timer.payload, 'failures');
  const delays = core.opts.lookupReadDelaysSeconds;

  if (strategy === 'lookup') {
    const readAt = addSeconds(attempt.dispatched_at, delays[Math.min(reads, delays.length - 1)] ?? 60);
    if (now.getTime() < readAt.getTime()) {
      await setTimer(core.db, { workspaceId: b.delivery.workspace_id, deliveryId: b.delivery.id, kind: 'reconcile', runAt: readAt, payload: timer.payload });
      return;
    }
  }

  let result: ReconcileResult;
  // I11: a native-key resend can create the post now. Past the part's lateness, only a person decides.
  const prev = b.parts.filter((p) => p.row.seq < part.row.seq && p.row.state !== 'skipped').at(-1);
  const deadline = partDeadline(b.delivery, prev ? acceptedAtOf(prev) : null, part.row.delay_after_prev_seconds);
  if (strategy === 'native_key' && now.getTime() > deadline.getTime()) {
    result = { unknowable: true, evidence: { strategy, note: 'Lateness has passed: resending to check could publish the post late, so a person decides.' } };
  } else if (strategy === 'none') {
    result = { unknowable: true, evidence: { strategy: 'none', note: 'This platform offers no way to check whether the post exists.' } };
  } else {
    // A native-key resend may re-upload everything: it gets the commit deadline, bounded by this
    // timer's lease so the timer never fires a second resend while the first still runs (the lease is
    // sized from the same deadline in ensureReconcileTimer; the reconcile queue's job expiry is the
    // commit job's).
    const leaseMs = Math.max(core.opts.timerLeaseSeconds, payloadNumber(timer.payload, 'leaseSeconds')) * 1000;
    const deadlineMs = strategy === 'native_key' ? Math.min(commitDeadlineMs(core.opts, mediaBytes(part)), Math.max(core.opts.deadlines.statusReadMs, leaseMs - 60_000)) : core.opts.deadlines.statusReadMs;
    try {
      const { ctx } = await engineCtx(core, b, deadlineMs, log);
      const claimed = await claimedPlatformIds(core.db, b.channel.workspace_id, b.channel.id, part.row.id, new Date(attempt.dispatched_at.getTime() - CLAIMED_WINDOW_MS));
      result = await b.connector.reconcile(ctx, attemptInput(attempt, claimed), partInput(b, part), (part.row.prepared_ref ?? null) as PreparedRef | null);
    } catch (err) {
      rethrowCrash(err);
      // A connector that cannot decide yet names when to ask again (e.g. the +5 min lookup read, or
      // a rate-limit reset). Honour it without spending the read-failure budget, a bounded number of times.
      const deferrals = payloadNumber(timer.payload, 'deferrals');
      if (
        err instanceof ConnectorError &&
        (err.kind === 'transient' || err.kind === 'platform_down' || err.kind === 'rate_limited') &&
        err.retryAt !== undefined &&
        err.retryAt.getTime() > now.getTime() &&
        err.retryAt.getTime() - now.getTime() <= MAX_RECONCILE_DEFER_MS &&
        deferrals < MAX_RECONCILE_DEFERRALS
      ) {
        log.info({ retry_at: err.retryAt.toISOString(), deferrals: deferrals + 1 }, 'reconcile deferred by the connector');
        await setTimer(core.db, {
          workspaceId: b.delivery.workspace_id,
          deliveryId: b.delivery.id,
          kind: 'reconcile',
          runAt: err.retryAt,
          payload: { ...timer.payload, deferrals: deferrals + 1 },
        });
        return;
      }
      const n = failures + 1;
      const detail = err instanceof ConnectorError ? err.userMessage : err instanceof HttpTransportError ? `${err.code ?? err.phase}` : 'error';
      log.warn({ err: err instanceof Error ? err.message : String(err), failures: n }, 'reconcile read failed');
      if (n <= core.opts.reconcileRetrySeconds.length && !(err instanceof ConnectorError && err.kind !== 'transient' && err.kind !== 'platform_down' && err.kind !== 'rate_limited')) {
        await setTimer(core.db, {
          workspaceId: b.delivery.workspace_id,
          deliveryId: b.delivery.id,
          kind: 'reconcile',
          runAt: addSeconds(now, backoffSeconds(core.opts, core.opts.reconcileRetrySeconds, n - 1)),
          payload: { ...timer.payload, failures: n },
        });
        return;
      }
      result = { unknowable: true, evidence: { strategy, error: detail, failures: n } };
    }
  }
  await applyResult(core, b, part, attempt, timer, strategy, result, reads, log);
}

async function applyResult(
  core: EngineCore,
  b: DeliveryBundle,
  part: PartBundle,
  attempt: AttemptRow,
  timer: EngineTimerRow,
  strategy: IdempotencyStrategy,
  result: ReconcileResult,
  reads: number,
  log: Logger,
): Promise<void> {
  const now = core.now();
  if ('absent' in result && strategy === 'lookup' && reads + 1 < 2) {
    // engine.md §10: two absent reads (+60 s and +5 min) before concluding absent.
    const next = addSeconds(attempt.dispatched_at, core.opts.lookupReadDelaysSeconds[1] ?? 300);
    await setTimer(core.db, {
      workspaceId: b.delivery.workspace_id,
      deliveryId: b.delivery.id,
      kind: 'reconcile',
      runAt: next.getTime() > now.getTime() ? next : now,
      payload: { ...timer.payload, absentReads: reads + 1 },
    });
    return;
  }

  // Counted after the transaction has committed: a transaction that is run again must not count twice.
  let foundAfterAbsent = false;
  const verdict = result;
  await engineTx(
    core.db,
    async (trx) => {
    foundAfterAbsent = false;
    let result = verdict;
    const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
    if (!d) return;
    const ws = d.workspace_id;
    const current = await trx.selectFrom('attempt').select(['outcome']).where('id', '=', attempt.id).where('workspace_id', '=', ws).forUpdate().executeTakeFirst();
    if (current?.outcome !== 'unknown') {
      await clearTimer(trx, ws, d.id, 'reconcile', timer.id);
      return;
    }
    await clearTimer(trx, ws, d.id, 'reconcile', timer.id);

    // One platform post never belongs to two deliveries: a match already recorded for another part
    // of this channel (identical text posted by another delivery) is not this part's post. A person
    // decides instead of the engine guessing (R-LOOKUP-1; engine.md §10 lookup).
    if ('found' in result && (await platformIdClaimed(trx, ws, d.channel_id, part.row.id, result.found.platformId))) {
      log.warn({ platform_id: result.found.platformId }, 'reconcile matched a post already recorded for another delivery; asking a person');
      result = { unknowable: true, evidence: { strategy, matched: result.found.platformId, note: 'The only matching post is already recorded for another post on this channel.' } };
    }

    if ('found' in result) {
      await markFound(core, trx, attempt, d.workspace_id, { platformId: result.found.platformId, permalink: result.found.permalink ?? null, message: 'Reconcile found the post.' });
      // Found after absent (engine.md §10): an earlier absent verdict that came from a lookup (the
      // channel's strategy, or a connector's lookup fallback) may have caused a duplicate.
      const hadAbsent = part.attempts.some((a) => a.outcome === 'reconciled_absent' && (strategy === 'lookup' || a.absent_by_lookup));
      if (hadAbsent) {
        foundAfterAbsent = true;
        await emitEvent(trx as unknown as Trx, {
          type: 'delivery.possible_duplicate',
          subjectKind: 'delivery',
          subjectId: d.id,
          workspaceId: d.workspace_id,
          payload: { deliveryId: d.id, channelId: d.channel_id, partSeq: part.row.seq, platformId: result.found.platformId, permalink: result.found.permalink ?? null, at: now.toISOString() },
        });
        log.warn('found a post after an earlier absent verdict (possible duplicate)');
      }
      if (d.state === 'publishing') {
        const done = await finalizeIfDone(core, trx, b, d);
        if (!done) {
          await trx.updateTable('delivery').set({ retry_at: now, state_reason: 'The post was confirmed; continuing.' }).where('id', '=', d.id).where('workspace_id', '=', ws).execute();
          await wake(trx);
        }
      } else if (d.state === 'ready' && b.parts.length === 1) {
        // Native scheduling: the platform holds the scheduled post.
        await trx.updateTable('delivery').set({ platform_scheduled: true, state_reason: `Scheduled on the platform for ${d.due_at.toISOString()}.` }).where('id', '=', d.id).where('workspace_id', '=', ws).execute();
        await scheduleVerify(core, trx, b, d.due_at, 'native');
      }
      return;
    }

    if ('absent' in result) {
      const byLookup = strategy === 'lookup' || (result.evidence !== undefined && 'lookup' in result.evidence);
      await trx
        .updateTable('attempt')
        .set({
          outcome: 'reconciled_absent',
          resolved_at: now,
          absent_by_lookup: byLookup,
          message: cleanMessage(`Reconcile (${strategy}${byLookup && strategy !== 'lookup' ? ', by lookup' : ''}) found no post${reads ? ` after ${reads + 1} reads` : ''}.`),
        })
        .where('id', '=', attempt.id)
        .where('workspace_id', '=', ws)
        .execute();
      if (result.reprepare) await trx.updateTable('part').set({ prepared_ref: null, prepared_expires_at: null }).where('id', '=', part.row.id).where('workspace_id', '=', ws).execute();
      if (d.state === 'publishing') {
        await trx.updateTable('delivery').set({ retry_at: now, state_reason: 'The post was not created; trying again.' }).where('id', '=', d.id).where('workspace_id', '=', ws).execute();
        await wake(trx);
      }
      return;
    }

    if ('rejected' in result) {
      await trx
        .updateTable('attempt')
        .set({ outcome: 'reconciled_absent', resolved_at: now, error_kind: result.rejected.kind, platform_code: cleanPlatformCode(result.rejected.platformCode), message: cleanMessage(result.rejected.message) })
        .where('id', '=', attempt.id)
        .where('workspace_id', '=', ws)
        .execute();
      if (d.state === 'publishing') {
        if (d.stop_requested_at) {
          // "Cancel" during publishing (§13.2): the current part did not go live; stop here.
          await stopAfterCurrentPart(core, trx, b, d);
        } else if (result.rejected.kind === 'transient' || result.rejected.kind === 'platform_down' || result.rejected.kind === 'rate_limited') {
          await trx.updateTable('delivery').set({ retry_at: now }).where('id', '=', d.id).where('workspace_id', '=', ws).execute();
          await wake(trx);
        } else {
          await permanentFailure(core, trx, d, part.row, result.rejected.message, { kind: result.rejected.kind, platformCode: cleanPlatformCode(result.rejected.platformCode) });
        }
      }
      return;
    }

    // unknowable -> needs_review with the evidence (engine.md §10).
    const evidence = safeEvidence({
      strategy,
      dispatchedAt: attempt.dispatched_at.toISOString(),
      error: attempt.message ?? null,
      absentReads: reads,
      platform: (result.evidence ?? {}) as JsonValue,
    }) as JsonObject;
    const summary = cleanMessage(`Could not confirm whether the post went out (${strategy}). Request sent ${attempt.dispatched_at.toISOString()}.${attempt.message ? ` ${attempt.message}` : ''}`) ?? 'Could not confirm whether the post went out.';
    await trx.updateTable('attempt').set({ message: summary }).where('id', '=', attempt.id).where('workspace_id', '=', ws).execute();
    const live = (await trx.selectFrom('part').select('id').where('workspace_id', '=', ws).where('delivery_id', '=', d.id).where('state', '=', 'live').execute()).length > 0;
    if (d.state === 'ready') {
      // A native-scheduling commit (engine.md §5) whose outcome cannot be determined, decided before
      // the due time: tell the person NOW, while there is still time to act, instead of at the due
      // time (core promise; G2, G3). The table has no ready -> needs_review row, so this takes the
      // listed path the native verify also takes (ready -> publishing -> needs_review).
      const reason = cleanMessage(`Could not confirm whether the platform accepted the scheduled post (${strategy}); it is due ${d.due_at.toISOString()}. Check the platform and tell us.`) ?? summary;
      await transition(trx, { delivery: d, to: 'publishing', trigger: 'claim_commit', actor: 'engine', reason: 'Checking the post scheduled on the platform.', anyPartLive: live, at: now, event: null });
      await transition(trx, {
        delivery: d,
        to: 'needs_review',
        trigger: 'outcome_undeterminable',
        actor: 'engine',
        reason,
        anyPartLive: live,
        at: now,
        set: { retry_at: null },
        eventPayload: { partSeq: part.row.seq, attemptId: attempt.id, evidence, beforeDue: true },
      });
      return;
    }
    if (d.state === 'publishing') {
      await transition(trx, {
        delivery: d,
        to: 'needs_review',
        trigger: 'outcome_undeterminable',
        actor: 'engine',
        reason: summary,
        anyPartLive: live,
        at: now,
        set: { retry_at: null },
        eventPayload: { partSeq: part.row.seq, attemptId: attempt.id, evidence },
      });
    }
    },
    { tries: 6 },
  );
  if (foundAfterAbsent) {
    core.stats.foundAfterAbsent++;
    core.stats.possibleDuplicates++;
  }
}

/**
 * True when `platformId` is already recorded for another part of the channel (part or ledger).
 * A row or no row: on MariaDB `select exists (...)` gives 1 or 0, never true, so a `=== true` test
 * would switch this guard off without any error.
 */
async function platformIdClaimed(db: EQueryable, workspaceId: string, channelId: string, partId: string, platformId: string): Promise<boolean> {
  const onPart = await sql<{ claimed: number }>`
    select 1 as claimed from part p
    join delivery d on d.id = p.delivery_id and d.workspace_id = p.workspace_id
    where d.workspace_id = ${workspaceId} and d.channel_id = ${channelId} and p.id <> ${partId} and p.platform_id = ${platformId}
    limit 1`.execute(db);
  if (onPart.rows.length > 0) return true;
  const inLedger = await sql<{ claimed: number }>`
    select 1 as claimed from attempt a
    join part p on p.id = a.part_id and p.workspace_id = a.workspace_id
    join delivery d on d.id = p.delivery_id and d.workspace_id = p.workspace_id
    where d.workspace_id = ${workspaceId} and d.channel_id = ${channelId} and a.part_id <> ${partId} and a.platform_id = ${platformId}
      and a.outcome in ('accepted', 'reconciled_found')
    limit 1`.execute(db);
  return inLedger.rows.length > 0;
}
