/**
 * Shared steps that move a delivery forward after a part resolves (engine.md §8 step 7, §9, §12):
 * finishing, permanent failure, lateness, reconcile and verify timers, retry budgets.
 */
import { sql } from 'kysely';
import { idempotencyKeyForPart, isSafePermalink, type DeliveryState, type ErrorKind, type IdempotencyStrategy } from '@cloudclipp/shared';
import { channelRefFromRow } from '../connectors/context';
import { idempotencyStrategyFor } from '../connectors/sdk';
import type { AttemptRow, DeliveryRow } from '../db/types';
import { redactString } from '../log';
import { addSeconds, backoffSeconds, commitDeadlineMs, type EngineOptions } from './config';
import type { EngineCore } from './core';
import type { ETrx, EQueryable } from './db';
import { requestWake } from './wake';
import { isLiveAttempt, mediaBytes, type DeliveryBundle, type PartBundle } from './load';
import { setTimer } from './timers';
import { transition } from './transition';

export const MESSAGE_MAX = 1000;

export function cleanMessage(m: string | undefined | null): string | null {
  if (!m) return null;
  const r = redactString(m);
  return r.length > MESSAGE_MAX ? `${r.slice(0, MESSAGE_MAX - 3)}...` : r;
}

/** Redacted excerpt capped at 2 KB (attempt.response_excerpt check constraint). */
export function cleanExcerpt(e: string | undefined | null): string | null {
  if (!e) return null;
  const r = redactString(e);
  const buf = Buffer.from(r, 'utf8');
  if (buf.length <= 2048) return r;
  let cut = buf.subarray(0, 2045).toString('utf8');
  if (cut.endsWith('�')) cut = cut.slice(0, -1);
  return `${cut}...`;
}

/** A permalink from a connector or a person, stored only when it is an http(s) URL (rendered as a link). */
export function cleanPermalink(v: string | null | undefined): string | null {
  return isSafePermalink(v) ? v : null;
}

/** Asks the dispatcher to tick soon (a row in `engine_wake`; seen when `db`'s transaction commits). */
export async function wake(db: EQueryable): Promise<void> {
  await requestWake(db);
}

/** Lateness deadline of a part: its own scheduled time (due, or previous acceptance + delay) plus max lateness. */
export function partDeadline(d: Pick<DeliveryRow, 'due_at' | 'max_lateness_minutes'>, prevAcceptedAt: Date | null, delaySeconds: number): Date {
  const scheduled = prevAcceptedAt ? Math.max(d.due_at.getTime(), prevAcceptedAt.getTime() + delaySeconds * 1000) : d.due_at.getTime();
  return new Date(scheduled + d.max_lateness_minutes * 60_000);
}

export function latenessDeadline(d: Pick<DeliveryRow, 'due_at' | 'max_lateness_minutes'>): Date {
  return new Date(d.due_at.getTime() + d.max_lateness_minutes * 60_000);
}

export function acceptedAtOf(p: PartBundle): Date | null {
  return p.row.accepted_at ?? p.attempts.find(isLiveAttempt)?.resolved_at ?? null;
}

/** When the user last chose to publish (publish now / resume / not posted): budgets restart there. */
export async function budgetSince(db: EQueryable, workspaceId: string, deliveryId: string): Promise<Date | null> {
  const r = await db
    .selectFrom('delivery_state_change')
    .select('at')
    .where('workspace_id', '=', workspaceId)
    .where('delivery_id', '=', deliveryId)
    .where('actor', '=', 'user')
    .where('to_state', '=', 'publishing')
    // `seq` is the exact order of a delivery's history (two changes can share one `at`).
    .orderBy('seq', 'desc')
    .limit(1)
    .executeTakeFirst();
  return r?.at ?? null;
}

const BUDGET_KINDS: readonly ErrorKind[] = ['transient', 'platform_down'];

/** engine.md §11.1: not_sent, transient/platform_down rejections and reconciled_absent count. */
export function budgetUsed(attempts: readonly AttemptRow[], since: Date | null): number {
  return attempts.filter((a) => {
    if (since && a.dispatched_at.getTime() < since.getTime()) return false;
    if (a.outcome === 'not_sent' || a.outcome === 'reconciled_absent') return true;
    return a.outcome === 'rejected' && a.error_kind !== null && BUDGET_KINDS.includes(a.error_kind);
  }).length;
}

export function transientRetryAt(core: EngineCore, used: number): Date {
  return addSeconds(core.now(), backoffSeconds(core.opts, core.opts.transientBackoffSeconds, used - 1));
}

/**
 * Lease of a reconcile timer firing (engine.md §6: a job outlives the operation it runs). A
 * native-key reconcile resends the commit, possibly a whole upload, with the commit deadline: its
 * lease covers that deadline plus a margin, or the timer would fire again and a second resend would
 * run alongside the first. Every other strategy only reads (default lease).
 */
export function reconcileLeaseSeconds(opts: EngineOptions, strategy: IdempotencyStrategy, mediaBytesTotal: number): number {
  if (strategy !== 'native_key') return opts.timerLeaseSeconds;
  return Math.max(opts.timerLeaseSeconds, Math.ceil(commitDeadlineMs(opts, mediaBytesTotal) / 1000) + 300);
}

/** Schedules the reconcile timer for an unknown attempt (lookup: first read at dispatch + 60 s). */
export async function ensureReconcileTimer(core: EngineCore, trx: EQueryable, b: DeliveryBundle, attempt: Pick<AttemptRow, 'id' | 'dispatched_at' | 'part_id'>): Promise<void> {
  const existing = await trx.selectFrom('engine_timer').select(['id', 'payload']).where('workspace_id', '=', b.delivery.workspace_id).where('delivery_id', '=', b.delivery.id).where('kind', '=', 'reconcile').executeTakeFirst();
  if (existing && existing.payload.attemptId === attempt.id) return;
  const strategy = idempotencyStrategyFor(b.connector, channelRefFromRow(b.channel));
  const firstRead = strategy === 'lookup' ? addSeconds(attempt.dispatched_at, core.opts.lookupReadDelaysSeconds[0] ?? 60) : core.now();
  const runAt = firstRead.getTime() > core.now().getTime() ? firstRead : core.now();
  const part = b.parts.find((p) => p.row.id === attempt.part_id);
  const leaseSeconds = reconcileLeaseSeconds(core.opts, strategy, part ? mediaBytes(part) : 0);
  await setTimer(trx, {
    workspaceId: b.delivery.workspace_id,
    deliveryId: b.delivery.id,
    kind: 'reconcile',
    runAt,
    payload: { attemptId: attempt.id, absentReads: 0, failures: 0, ...(leaseSeconds > core.opts.timerLeaseSeconds ? { leaseSeconds } : {}) },
  });
  await wake(trx);
}

/** Verify timer (engine.md §12): first read `verifyDelays[0]` after `from`. */
export async function scheduleVerify(core: EngineCore, trx: EQueryable, b: DeliveryBundle, from: Date, mode: 'published' | 'native'): Promise<void> {
  const delays = b.connector.manifest.verifyDelays.length ? b.connector.manifest.verifyDelays : core.opts.defaultVerifyDelaysSeconds;
  await setTimer(trx, {
    workspaceId: b.delivery.workspace_id,
    deliveryId: b.delivery.id,
    kind: 'verify',
    runAt: addSeconds(from, delays[0] ?? 120),
    payload: { index: 0, mode, base: from.toISOString(), retries: 0 },
  });
}

/** Re-reads the parts' current state inside a transaction (after updates). Replaced parts are history. */
export async function partStates(trx: EQueryable, workspaceId: string, deliveryId: string): Promise<{ id: string; seq: number; state: string; live: boolean; accepted_at: Date | null }[]> {
  // MariaDB answers a boolean expression with 0 / 1, so `live` is turned into a real boolean here.
  const rows = await sql<{ id: string; seq: number; state: string; live: number | string | boolean; accepted_at: Date | null }>`
    select p.id, p.seq, p.state, p.accepted_at,
      (p.state = 'live' or exists (select 1 from attempt a where a.workspace_id = ${workspaceId} and a.part_id = p.id and a.outcome in ('accepted', 'reconciled_found'))) as live
    from part p where p.workspace_id = ${workspaceId} and p.delivery_id = ${deliveryId} and p.state <> 'replaced' order by p.seq`.execute(trx);
  return rows.rows.map((r) => ({ id: r.id, seq: r.seq, state: r.state, live: r.live === true || Number(r.live) === 1, accepted_at: r.accepted_at }));
}

/** The delivery's root part (the first part that was not replaced): its platform id and permalink. */
export async function rootPart(trx: EQueryable, workspaceId: string, deliveryId: string): Promise<{ id: string; platform_id: string | null; permalink: string | null } | undefined> {
  return trx
    .selectFrom('part')
    .select(['id', 'platform_id', 'permalink'])
    .where('workspace_id', '=', workspaceId)
    .where('delivery_id', '=', deliveryId)
    .where('state', '<>', 'replaced')
    .orderBy('seq')
    .limit(1)
    .executeTakeFirst();
}

/**
 * Ends a `publishing` delivery whose parts are all live or skipped:
 *   all live                 -> published
 *   some skipped (stop)      -> partially_published, or cancelled when nothing went live
 * Returns false when parts are still pending.
 */
export async function finalizeIfDone(core: EngineCore, trx: ETrx, b: DeliveryBundle, d: Pick<DeliveryRow, 'id' | 'workspace_id' | 'state' | 'piece_id' | 'channel_id'>): Promise<boolean> {
  if (d.state !== 'publishing') return false;
  const parts = await partStates(trx, d.workspace_id, d.id);
  const pending = parts.filter((p) => !p.live && p.state !== 'skipped');
  if (pending.length) return false;
  const now = core.now();
  const anyLive = parts.some((p) => p.live);
  const skipped = parts.filter((p) => p.state === 'skipped').length;
  const root = await rootPart(trx, d.workspace_id, d.id);
  if (skipped === 0) {
    const readBack = b.connector.manifest.capabilities.readBack && typeof b.connector.verify === 'function';
    await transition(trx, {
      delivery: d,
      to: 'published',
      trigger: 'all_parts_live',
      actor: 'engine',
      reason: parts.length > 1 ? `All ${parts.length} parts are live.` : 'Published.',
      anyPartLive: true,
      at: now,
      set: { published_at: now, retry_at: null, verification: readBack ? 'pending' : 'unverifiable' },
      eventPayload: { platformId: root?.platform_id ?? null, permalink: root?.permalink ?? null },
    });
    if (readBack) {
      const last = parts.reduce<Date | null>((m, p) => (p.accepted_at && (!m || p.accepted_at > m) ? p.accepted_at : m), null);
      await scheduleVerify(core, trx, b, last ?? now, 'published');
    }
    return true;
  }
  if (anyLive) {
    await transition(trx, {
      delivery: d,
      to: 'partially_published',
      trigger: 'later_part_failed',
      actor: 'engine',
      reason: `Stopped on request: ${parts.length - skipped} of ${parts.length} parts are live, the rest were not sent.`,
      anyPartLive: true,
      at: now,
      set: { retry_at: null },
      eventPayload: { platformId: root?.platform_id ?? null, permalink: root?.permalink ?? null },
    });
    return true;
  }
  // Nothing went live: stop -> cancelled through listed rows (publishing -> retry_wait -> cancelled).
  await transition(trx, { delivery: d, to: 'retry_wait', trigger: 'retryable_failure', actor: 'engine', reason: 'Stopping on request.', anyPartLive: false, at: now, set: { retry_at: null } });
  await transition(trx, { delivery: d, to: 'cancelled', trigger: 'cancel', actor: 'user', reason: 'Cancelled by you before anything went live.', anyPartLive: false, at: now });
  return true;
}

/**
 * "Stop after the current part" (engine.md §13.2) once the current part has resolved without going
 * live (absent, rejected, not sent, or not attempted yet): every part that is not live is skipped and
 * the delivery ends as partially_published, or cancelled when nothing went live. Never re-sends.
 */
export async function stopAfterCurrentPart(core: EngineCore, trx: ETrx, b: DeliveryBundle, d: Pick<DeliveryRow, 'id' | 'workspace_id' | 'state' | 'piece_id' | 'channel_id'>): Promise<boolean> {
  if (d.state !== 'publishing') return false;
  await trx.updateTable('part').set({ state: 'skipped' }).where('delivery_id', '=', d.id).where('workspace_id', '=', d.workspace_id).where('state', 'in', ['pending', 'failed']).execute();
  return finalizeIfDone(core, trx, b, d);
}

/** A part failed permanently (engine.md §9/§12): failed, or partially_published when an earlier part is live. */
export async function permanentFailure(
  core: EngineCore,
  trx: ETrx,
  d: Pick<DeliveryRow, 'id' | 'workspace_id' | 'state' | 'piece_id' | 'channel_id'>,
  part: Pick<PartBundle['row'], 'id' | 'seq'>,
  reason: string,
  extra: { kind?: ErrorKind; platformCode?: string | null } = {},
): Promise<void> {
  await trx.updateTable('part').set({ state: 'failed' }).where('id', '=', part.id).where('workspace_id', '=', d.workspace_id).execute();
  const live = (await partStates(trx, d.workspace_id, d.id)).some((p) => p.live);
  const now = core.now();
  const payload = { partSeq: part.seq, errorKind: extra.kind ?? null, platformCode: extra.platformCode ?? null };
  if (d.state !== 'publishing') return;
  if (live) {
    await transition(trx, { delivery: d, to: 'partially_published', trigger: 'later_part_failed', actor: 'engine', reason: `Part ${part.seq} failed: ${reason}`, anyPartLive: true, at: now, set: { retry_at: null }, eventPayload: payload });
  } else {
    await transition(trx, { delivery: d, to: 'failed', trigger: 'first_part_failed', actor: 'engine', reason, anyPartLive: false, at: now, set: { retry_at: null }, eventPayload: payload });
  }
}

/**
 * I11: a `publishing` delivery past its lateness deadline stops without sending. There is no direct
 * publishing -> missed row, so it goes publishing -> retry_wait -> missed / partially_published.
 */
export async function stopForLateness(core: EngineCore, trx: ETrx, d: Pick<DeliveryRow, 'id' | 'workspace_id' | 'state' | 'piece_id' | 'channel_id'>, detail: string): Promise<void> {
  const live = (await partStates(trx, d.workspace_id, d.id)).some((p) => p.live);
  const now = core.now();
  if (d.state === 'publishing') {
    await transition(trx, { delivery: d, to: 'retry_wait', trigger: 'retryable_failure', actor: 'engine', reason: detail, anyPartLive: live, at: now, set: { retry_at: null } });
  }
  const to: DeliveryState = live ? 'partially_published' : 'missed';
  await transition(trx, {
    delivery: d,
    to,
    trigger: 'lateness_exceeded',
    actor: 'engine',
    reason: live ? `Lateness ran out before the remaining parts went out (${detail})` : `Missed: lateness ran out before it could be published (${detail})`,
    anyPartLive: live,
    at: now,
    set: { retry_at: null },
  });
  core.stats.missed += live ? 0 : 1;
}

export { idempotencyKeyForPart };
