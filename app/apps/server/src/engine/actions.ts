/**
 * POST /api/deliveries/:id/actions (first-run.md §8; engine.md §4, §10, §12, §13). Every action
 * goes through the transition guard. Actions that publish ("publish now", "not posted", "resume")
 * move the due time to now: lateness and retry budgets restart from the person's decision (I11).
 *
 * "cancel" during `publishing` means "stop after the current part" (engine.md §13.2): the parts
 * not yet started are marked skipped and `stop_requested_at` is stored; when the current part
 * resolves, only an accepted or found result makes it live (absent / rejected / not sent -> skipped),
 * and the commit protocol ends the delivery as partially_published, or cancelled when nothing went
 * live (publishing -> retry_wait -> cancelled).
 *
 * "cancel" and "unschedule" of a post the platform holds for its time (native scheduling, a live
 * part) first take it back from the platform (engine.md §13.3, ADR 0014): the action only records
 * the request; the engine's take-back job (take-back.ts) calls the platform from cron.
 */
import { assertTransition, EDITABLE_STATES, TAKE_BACK_REQUEST_CUTOFF_MS, type DeliveryActionBody } from '@cloudclipp/shared';
import type { Trx } from '../db/index';
import type { DeliveryRow, TakeBackThenState } from '../db/types';
import type { EngineCore } from './core';
import { edb, type ETrx } from './db';
import { markFound } from './commit';
import { loadBundle } from './load';
import { schedulePrecheck } from './precheck';
import { cleanMessage, rootPart, scheduleVerify, wake } from './progress';
import { ServiceError, publishingInProgress } from './service';
import { clearTimer, getTimer, setTimer } from './timers';
import { lockDelivery, transition } from './transition';
import { isInFlight } from './views';

interface Facts {
  live: boolean;
  open: number;
  unknownAttempt: { id: string; part_id: string } | null;
}

async function facts(trx: Trx, d: DeliveryRow): Promise<Facts> {
  const parts = await trx.selectFrom('part').select(['id', 'state']).where('workspace_id', '=', d.workspace_id).where('delivery_id', '=', d.id).where('state', '<>', 'replaced').execute();
  const attempts = parts.length
    ? await trx.selectFrom('attempt').select(['id', 'part_id', 'outcome']).where('workspace_id', '=', d.workspace_id).where('part_id', 'in', parts.map((p) => p.id)).execute()
    : [];
  const unknown = attempts.find((a) => a.outcome === 'unknown');
  return {
    live: parts.some((p) => p.state === 'live') || attempts.some((a) => a.outcome === 'accepted' || a.outcome === 'reconciled_found'),
    open: attempts.filter((a) => a.outcome === 'dispatching' || a.outcome === 'unknown').length,
    unknownAttempt: unknown ? { id: unknown.id, part_id: unknown.part_id } : null,
  };
}

function minDate(a: Date, b: Date): Date {
  return a.getTime() <= b.getTime() ? a : b;
}

/**
 * "It's not there, publish now" after a failed native schedule: every live part (native scheduling
 * only ever covers a single-part delivery) becomes `replaced` and a fresh pending part with the same
 * kind and media takes its place at the end of the sequence. The replaced part keeps its accepted
 * attempt as history; the new part gets its own attempts and idempotency key (I3, I4 per part).
 */
export async function replaceNativeParts(trx: Trx, d: DeliveryRow): Promise<void> {
  const parts = await trx.selectFrom('part').selectAll().where('workspace_id', '=', d.workspace_id).where('delivery_id', '=', d.id).where('state', '<>', 'replaced').orderBy('seq').execute();
  if (parts.length !== 1) {
    throw new ServiceError(409, 'invalid_transition', 'Not allowed in this state', 'Only a single-part post scheduled on the platform can be published again this way.');
  }
  const max = await trx.selectFrom('part').select((eb) => eb.fn.max<number>('seq').as('n')).where('workspace_id', '=', d.workspace_id).where('delivery_id', '=', d.id).executeTakeFirst();
  let seq = Number(max?.n ?? 0);
  for (const old of parts) {
    await trx.updateTable('part').set({ state: 'replaced', prepared_ref: null, prepared_expires_at: null }).where('workspace_id', '=', d.workspace_id).where('id', '=', old.id).execute();
    seq += 1;
    const fresh = await trx
      .insertInto('part')
      .values({ workspace_id: d.workspace_id, delivery_id: d.id, seq, kind: old.kind, delay_after_prev_seconds: old.delay_after_prev_seconds })
      .returning('id')
      .executeTakeFirstOrThrow();
    const media = await trx.selectFrom('part_asset').select(['asset_id', 'rendition_id', 'position']).where('workspace_id', '=', d.workspace_id).where('part_id', '=', old.id).orderBy('position').execute();
    if (media.length) {
      await trx
        .insertInto('part_asset')
        .values(media.map((m) => ({ workspace_id: d.workspace_id, part_id: fresh.id, asset_id: m.asset_id, rendition_id: m.rendition_id, position: m.position })))
        .execute();
    }
  }
}

/** True when the post's only part is on the platform through native scheduling, waiting for its time. */
function heldByPlatform(d: DeliveryRow, f: Facts): boolean {
  return f.live && d.platform_scheduled && d.state === 'ready';
}

/**
 * Unschedule or cancel of a post the platform holds for its time (engine.md §13.3): records a
 * take-back request (a `take_back` timer due now, and a wake-up). It calls no platform; the delivery
 * stays `ready` until the engine's take-back job is done. Asking again while one waits changes nothing.
 */
async function requestTakeBack(core: EngineCore, etrx: ETrx, d: DeliveryRow, then: TakeBackThenState, now: Date): Promise<void> {
  const b = await loadBundle(core, d.workspace_id, d.id, etrx);
  const name = b?.connector.manifest.name ?? 'the platform';
  if (!b || typeof b.connector.takeBack !== 'function' || b.parts.length !== 1) {
    throw new ServiceError(409, 'part_live', 'Already on the platform', `This post is already scheduled on ${name}, and Cloudy cannot take it back from there.`);
  }
  if (d.due_at.getTime() - now.getTime() < TAKE_BACK_REQUEST_CUTOFF_MS) {
    throw new ServiceError(
      409,
      'too_late_to_take_back',
      'Too close to the post time',
      `${name} publishes this post in less than ${TAKE_BACK_REQUEST_CUTOFF_MS / 60_000} minutes, so it is too late to take it back.`,
    );
  }
  if (await getTimer(etrx, d.workspace_id, d.id, 'take_back')) return;
  await setTimer(etrx, { workspaceId: d.workspace_id, deliveryId: d.id, kind: 'take_back', runAt: now, payload: { then } });
  await etrx
    .updateTable('delivery')
    .set({ state_reason: `Taking it back from ${name}, then ${then === 'draft' ? 'moving it to drafts' : 'cancelling it'}.` })
    .where('workspace_id', '=', d.workspace_id)
    .where('id', '=', d.id)
    .execute();
  await wake(etrx);
}

export async function applyDeliveryAction(core: EngineCore, trx: Trx, ctx: { workspaceId: string }, deliveryId: string, body: DeliveryActionBody): Promise<DeliveryRow> {
  const etrx = edb(trx);
  const now = core.now();
  const d = await lockDelivery(etrx, deliveryId, ctx.workspaceId);
  if (!d) throw new ServiceError(404, 'not_found', 'Not found', 'Delivery not found.');
  const f = await facts(trx, d);
  const inFlight = isInFlight(d.state, f.open);
  const reload = async () => (await trx.selectFrom('delivery').selectAll().where('workspace_id', '=', d.workspace_id).where('id', '=', d.id).executeTakeFirstOrThrow()) as DeliveryRow;

  switch (body.action) {
    case 'publish_now': {
      if (d.state === 'missed') {
        assertTransition('missed', 'publishing', { anyPartLive: f.live, actor: 'user', trigger: 'publish_now' });
        await trx.updateTable('part').set({ state: 'pending' }).where('workspace_id', '=', d.workspace_id).where('delivery_id', '=', d.id).where('state', '=', 'failed').execute();
        await transition(etrx, {
          delivery: d,
          to: 'publishing',
          trigger: 'publish_now',
          actor: 'user',
          reason: 'Publishing now (your choice after it was missed).',
          anyPartLive: f.live,
          at: now,
          set: { due_at: now, prepare_at: minDate(d.prepare_at, now), retry_at: now, stop_requested_at: null },
        });
        break;
      }
      if (inFlight) throw publishingInProgress();
      if (f.live || !['draft', 'scheduled', 'ready', 'blocked', 'retry_wait'].includes(d.state)) {
        throw new ServiceError(409, 'invalid_transition', 'Not allowed in this state', `A ${d.state} delivery cannot be published now.`);
      }
      await trx.updateTable('delivery').set({ due_at: now, prepare_at: minDate(d.prepare_at, now), state_reason: 'Publishing now (requested by you).', ...(d.state === 'retry_wait' ? { retry_at: now } : {}) }).where('workspace_id', '=', d.workspace_id).where('id', '=', d.id).execute();
      const moved = { ...d, due_at: now, prepare_at: minDate(d.prepare_at, now) };
      if (d.state === 'draft') {
        await transition(etrx, { delivery: moved, to: 'scheduled', trigger: 'schedule', actor: 'user', reason: 'Publishing now.', anyPartLive: false, at: now });
      }
      if (d.state === 'blocked') await etrx.updateTable('engine_timer').set({ run_at: now }).where('workspace_id', '=', d.workspace_id).where('delivery_id', '=', d.id).where('kind', '=', 'precheck').execute();
      else await clearTimer(etrx, d.workspace_id, d.id, 'precheck');
      break;
    }

    case 'reschedule': {
      const at = new Date(body.at);
      if (at.getTime() < now.getTime() - 60_000) throw new ServiceError(400, 'schedule_in_past', 'Invalid schedule', 'Pick a time in the future.', { fieldErrors: [{ path: 'at', message: 'Pick a time in the future.' }] });
      if (inFlight) throw publishingInProgress();
      if (f.live || !EDITABLE_STATES.includes(d.state)) throw new ServiceError(409, 'invalid_transition', 'Not allowed in this state', `A ${d.state} delivery cannot be rescheduled.`);
      const b = await loadBundle(core, d.workspace_id, d.id, etrx);
      if (!b) throw new ServiceError(404, 'not_found', 'Not found', 'Delivery not found.');
      const lead = Math.max(0, d.due_at.getTime() - d.prepare_at.getTime());
      const due = at.getTime() < now.getTime() ? now : at;
      const prepareAt = new Date(due.getTime() - lead);
      await trx
        .updateTable('delivery')
        .set({ due_at: due, prepare_at: prepareAt, ...(d.state === 'retry_wait' ? { retry_at: due } : {}), state_reason: `Rescheduled for ${due.toISOString()}.` })
        .where('workspace_id', '=', d.workspace_id)
        .where('id', '=', d.id)
        .execute();
      const moved = { ...d, due_at: due, prepare_at: prepareAt };
      if (d.state === 'ready') {
        await trx.updateTable('part').set({ prepared_ref: null, prepared_expires_at: null }).where('workspace_id', '=', d.workspace_id).where('delivery_id', '=', d.id).where('state', '<>', 'live').execute();
        await transition(etrx, { delivery: moved, to: 'scheduled', trigger: 'content_edited', actor: 'user', reason: `Rescheduled for ${due.toISOString()}; preparing again.`, anyPartLive: false, at: now });
      }
      if (d.state !== 'draft' && d.state !== 'blocked') await schedulePrecheck(etrx, moved, now);
      break;
    }

    case 'cancel': {
      if (d.state === 'publishing') {
        // Stop after the current part (engine.md §13.2). The request is stored on the delivery: if the
        // current part then resolves as absent, rejected or not sent, the engine skips it instead of
        // sending it again; only an accepted or found result makes it live.
        const open = await trx
          .selectFrom('attempt')
          .innerJoin('part', 'part.id', 'attempt.part_id')
          .select(['part.seq'])
          .where('attempt.workspace_id', '=', d.workspace_id)
          .where('part.workspace_id', '=', d.workspace_id)
          .where('part.delivery_id', '=', d.id)
          .where('part.state', '<>', 'replaced')
          .where('attempt.outcome', 'in', ['dispatching', 'unknown'])
          .executeTakeFirst();
        let q = trx.updateTable('part').set({ state: 'skipped' }).where('workspace_id', '=', d.workspace_id).where('delivery_id', '=', d.id).where('state', 'in', ['pending', 'failed']);
        if (open) q = q.where('seq', '>', open.seq);
        await q.execute();
        await trx
          .updateTable('delivery')
          .set({ stop_requested_at: now, state_reason: 'Stopping after the current part (cancelled by you).', ...(open ? {} : { retry_at: now }) })
          .where('workspace_id', '=', d.workspace_id)
          .where('id', '=', d.id)
          .execute();
        break;
      }
      if (inFlight) throw publishingInProgress();
      if (heldByPlatform(d, f)) {
        await requestTakeBack(core, etrx, d, 'cancelled', now);
        break;
      }
      assertTransition(d.state, 'cancelled', { anyPartLive: f.live, actor: 'user', trigger: 'cancel' });
      await transition(etrx, { delivery: d, to: 'cancelled', trigger: 'cancel', actor: 'user', reason: 'Cancelled by you.', anyPartLive: f.live, at: now, set: { retry_at: null } });
      await clearTimer(etrx, d.workspace_id, d.id, 'precheck');
      break;
    }

    case 'unschedule': {
      if (inFlight) throw publishingInProgress();
      if (heldByPlatform(d, f)) {
        // The platform holds it for its time: take it back first (engine.md §13.3). It is never
        // parked in draft while the platform still has it: nothing would track it any more (G3).
        await requestTakeBack(core, etrx, d, 'draft', now);
        break;
      }
      if (f.live) {
        // A live part (part 1 of a thread) can never be parked in draft (engine.md §13.1, G3).
        throw new ServiceError(409, 'part_live', 'Already on the platform', 'Part of this post is already live, so it cannot go back to drafts.');
      }
      assertTransition(d.state, 'draft', { anyPartLive: f.live, actor: 'user', trigger: 'unschedule' });
      await trx.updateTable('part').set({ prepared_ref: null, prepared_expires_at: null }).where('workspace_id', '=', d.workspace_id).where('delivery_id', '=', d.id).where('state', '<>', 'live').execute();
      await transition(etrx, { delivery: d, to: 'draft', trigger: 'unschedule', actor: 'user', reason: 'Moved back to drafts.', anyPartLive: f.live, at: now, set: { retry_at: null } });
      await clearTimer(etrx, d.workspace_id, d.id, 'precheck');
      break;
    }

    case 'resolve_live': {
      assertTransition(d.state, 'published', { anyPartLive: true, actor: 'user', trigger: 'resolve_live' });
      if (f.unknownAttempt) {
        await markFound(core, etrx, f.unknownAttempt, d.workspace_id, { platformId: null, permalink: body.permalink ?? null, message: 'Marked live by you.' });
      }
      const remaining = await trx.updateTable('part').set({ state: 'skipped' }).where('workspace_id', '=', d.workspace_id).where('delivery_id', '=', d.id).where('state', 'in', ['pending', 'failed']).executeTakeFirst();
      const skipped = Number(remaining.numUpdatedRows);
      const root = await rootPart(etrx, d.workspace_id, d.id);
      await transition(etrx, {
        delivery: d,
        to: 'published',
        trigger: 'resolve_live',
        actor: 'user',
        reason: skipped ? `Marked live by you; ${skipped} remaining part${skipped === 1 ? '' : 's'} skipped.` : 'Marked live by you.',
        anyPartLive: true,
        at: now,
        set: { published_at: now, retry_at: null, verification: root?.platform_id ? 'pending' : 'unverifiable' },
        eventPayload: { platformId: root?.platform_id ?? null, permalink: root?.permalink ?? body.permalink ?? null },
      });
      await clearTimer(etrx, d.workspace_id, d.id, 'reconcile');
      if (root?.platform_id) {
        const b = await loadBundle(core, d.workspace_id, d.id, etrx);
        if (b?.connector.verify && b.connector.manifest.capabilities.readBack) await scheduleVerify(core, etrx, b, now, 'published');
      }
      break;
    }

    case 'resolve_not_posted': {
      assertTransition(d.state, 'publishing', { anyPartLive: f.live, actor: 'user', trigger: 'resolve_not_posted' });
      let live = f.live;
      let reason = 'Not posted; publishing now (your choice).';
      if (f.unknownAttempt) {
        await trx
          .updateTable('attempt')
          .set({ outcome: 'reconciled_absent', resolved_at: now, message: cleanMessage('Marked as not posted by you.') })
          .where('workspace_id', '=', d.workspace_id)
          .where('id', '=', f.unknownAttempt.id)
          .where('outcome', '=', 'unknown')
          .execute();
      } else if (d.platform_scheduled && f.live) {
        // The platform accepted a scheduled post but did not publish it (verify at due + delay found it
        // missing or not public). engine.md §10: "It's not there, publish now" means a NEW attempt.
        // The native attempt is `accepted` and can never be committed again (I3, I4), and its
        // idempotency key would replay the old result, so a fresh part replaces the native one.
        await replaceNativeParts(trx, d);
        live = false;
        reason = 'The platform did not publish the scheduled post; publishing it now as a new post (your choice).';
      }
      await clearTimer(etrx, d.workspace_id, d.id, 'reconcile');
      await clearTimer(etrx, d.workspace_id, d.id, 'verify');
      await transition(etrx, {
        delivery: d,
        to: 'publishing',
        trigger: 'resolve_not_posted',
        actor: 'user',
        reason,
        anyPartLive: live,
        at: now,
        set: { due_at: now, prepare_at: minDate(d.prepare_at, now), retry_at: now, stop_requested_at: null, ...(d.platform_scheduled && !f.unknownAttempt ? { platform_scheduled: false } : {}) },
      });
      break;
    }

    case 'resume': {
      assertTransition(d.state, 'publishing', { anyPartLive: f.live, actor: 'user', trigger: 'resume' });
      await trx.updateTable('part').set({ state: 'pending' }).where('workspace_id', '=', d.workspace_id).where('delivery_id', '=', d.id).where('state', 'in', ['failed', 'skipped']).execute();
      await transition(etrx, {
        delivery: d,
        to: 'publishing',
        trigger: 'resume',
        actor: 'user',
        reason: 'Resumed by you.',
        anyPartLive: f.live,
        at: now,
        set: { due_at: now, prepare_at: minDate(d.prepare_at, now), retry_at: now, stop_requested_at: null },
      });
      break;
    }

    case 'skip_remaining': {
      assertTransition(d.state, 'published', { anyPartLive: f.live, actor: 'user', trigger: 'skip_remaining' });
      await trx.updateTable('part').set({ state: 'skipped' }).where('workspace_id', '=', d.workspace_id).where('delivery_id', '=', d.id).where('state', 'in', ['pending', 'failed']).execute();
      const b = await loadBundle(core, d.workspace_id, d.id, etrx);
      const readBack = !!b && !!b.connector.verify && b.connector.manifest.capabilities.readBack;
      await transition(etrx, {
        delivery: d,
        to: 'published',
        trigger: 'skip_remaining',
        actor: 'user',
        reason: 'Published; the remaining parts were skipped by you.',
        anyPartLive: f.live,
        at: now,
        set: { published_at: d.published_at ?? now, retry_at: null, verification: readBack ? 'pending' : 'unverifiable' },
      });
      if (b && readBack) await scheduleVerify(core, etrx, b, now, 'published');
      break;
    }
  }
  await wake(etrx);
  return reload();
}
