/**
 * The one place delivery states change (engine.md §4). Every change:
 *   1. goes through the shared guard (`assertTransition`, TransitionError -> 409 in the API);
 *   2. is a compare-and-set on the current state (a lost race changes nothing and returns false);
 *   3. writes a `delivery_state_change` row (from, to, reason, actor, at);
 *   4. emits the matching event in the same transaction (engine.md §15).
 */
import { sql } from 'kysely';
import {
  assertTransition,
  type DeliveryState,
  type EventType,
  type TransitionActor,
  type TransitionTrigger,
} from '@cloudclipp/shared';
import type { Trx } from '../db/index';
import type { DeliveryRow, JsonObject } from '../db/types';
import { emitEvent } from '../events/index';
import { cleanReason } from '../log';
import type { EQueryable } from './db';

export interface TransitionInput {
  delivery: Pick<DeliveryRow, 'id' | 'workspace_id' | 'state' | 'piece_id' | 'channel_id'>;
  to: DeliveryState;
  trigger: TransitionTrigger;
  actor: TransitionActor;
  /** Human-readable, typed reason (G3). Stored as state_reason and in the state-change row. */
  reason: string;
  anyPartLive: boolean;
  at: Date;
  /** Extra delivery columns to set with the state change. */
  set?: {
    retry_at?: Date | null;
    published_at?: Date | null;
    platform_scheduled?: boolean;
    verification?: DeliveryRow['verification'];
    due_at?: Date;
    prepare_at?: Date;
    /** "Stop after the current part" request (engine.md §13.2); null clears it. */
    stop_requested_at?: Date | null;
  };
  /** Event override: `null` for none; default by target state (eventFor). */
  event?: { type: EventType; payload?: JsonObject } | null;
  /** Extra non-secret event payload fields (platform ids, permalinks, evidence summary). */
  eventPayload?: JsonObject;
}

/** Default event for a transition (engine.md §15). */
export function eventFor(to: DeliveryState, trigger: TransitionTrigger): EventType | null {
  switch (to) {
    case 'scheduled':
      return trigger === 'schedule' || trigger === 'approve' ? 'delivery.scheduled' : null;
    case 'blocked':
      return 'delivery.blocked';
    case 'publishing':
      return trigger === 'retry_due' ? null : 'delivery.publishing';
    case 'published':
      return 'delivery.published';
    case 'partially_published':
      return 'delivery.partially_published';
    case 'failed':
      return 'delivery.failed';
    case 'missed':
      return 'delivery.missed';
    case 'needs_review':
      return 'delivery.needs_review';
    default:
      return null;
  }
}

/**
 * Applies a guarded transition. Returns false (and writes nothing) when the delivery is no longer in
 * `input.delivery.state` (another worker moved it first). Throws TransitionError for unlisted pairs.
 */
export async function transition(trx: EQueryable, input: TransitionInput): Promise<boolean> {
  const from = input.delivery.state;
  assertTransition(from, input.to, { anyPartLive: input.anyPartLive, actor: input.actor, trigger: input.trigger });
  // Stored on the delivery, in its history and in the event: masked and bounded once, here.
  const reason = cleanReason(input.reason);
  const set = input.set ?? {};
  const res = await trx
    .updateTable('delivery')
    .set((eb) => ({
      state: input.to,
      state_reason: reason,
      version: eb('version', '+', 1),
      ...(set.retry_at !== undefined ? { retry_at: set.retry_at } : {}),
      ...(set.published_at !== undefined ? { published_at: set.published_at } : {}),
      ...(set.platform_scheduled !== undefined ? { platform_scheduled: set.platform_scheduled } : {}),
      ...(set.verification !== undefined ? { verification: set.verification } : {}),
      ...(set.due_at !== undefined ? { due_at: set.due_at } : {}),
      ...(set.prepare_at !== undefined ? { prepare_at: set.prepare_at } : {}),
      ...(set.stop_requested_at !== undefined ? { stop_requested_at: set.stop_requested_at } : {}),
    }))
    .where('id', '=', input.delivery.id)
    .where('workspace_id', '=', input.delivery.workspace_id)
    .where('state', '=', from)
    .executeTakeFirst();
  if (Number(res.numUpdatedRows) !== 1) return false;

  await trx
    .insertInto('delivery_state_change')
    .values({
      workspace_id: input.delivery.workspace_id,
      delivery_id: input.delivery.id,
      from_state: from,
      to_state: input.to,
      reason,
      actor: input.actor,
      at: input.at,
    })
    .execute();

  const ev = input.event === undefined ? (eventFor(input.to, input.trigger) ? { type: eventFor(input.to, input.trigger) as EventType } : null) : input.event;
  if (ev) {
    await emitEvent(trx as unknown as Trx, {
      type: ev.type,
      subjectKind: 'delivery',
      subjectId: input.delivery.id,
      workspaceId: input.delivery.workspace_id,
      payload: {
        deliveryId: input.delivery.id,
        pieceId: input.delivery.piece_id,
        channelId: input.delivery.channel_id,
        from,
        to: input.to,
        reason,
        at: input.at.toISOString(),
        ...(input.eventPayload ?? {}),
        ...(ev.payload ?? {}),
      },
    });
  }
  // Keep state in the caller's object in step (callers chain transitions in one transaction).
  (input.delivery as { state: DeliveryState }).state = input.to;
  return true;
}

/** Records a state-change row without changing state (e.g. a same-state edit listed in §4). */
export async function recordSameState(
  trx: EQueryable,
  d: Pick<DeliveryRow, 'id' | 'workspace_id' | 'state'>,
  input: { trigger: TransitionTrigger; actor: TransitionActor; reason: string; anyPartLive: boolean; at: Date },
): Promise<void> {
  assertTransition(d.state, d.state, { anyPartLive: input.anyPartLive, actor: input.actor, trigger: input.trigger });
  await trx
    .insertInto('delivery_state_change')
    .values({ workspace_id: d.workspace_id, delivery_id: d.id, from_state: d.state, to_state: d.state, reason: input.reason, actor: input.actor, at: input.at })
    .execute();
}

/** Locks the delivery row for the rest of the transaction and returns it (null when gone). */
export async function lockDelivery(trx: EQueryable, deliveryId: string, workspaceId: string): Promise<DeliveryRow | null> {
  const row = await trx.selectFrom('delivery').selectAll().where('id', '=', deliveryId).where('workspace_id', '=', workspaceId).forUpdate().executeTakeFirst();
  return row ?? null;
}

/** True when any part of the delivery has a successful attempt (accepted / reconciled_found). */
export async function anyPartLive(trx: EQueryable, workspaceId: string, deliveryId: string): Promise<boolean> {
  // A row or no row: on MariaDB `select exists (...)` gives 1 or 0, never true.
  const r = await sql<{ live: number }>`
    select 1 as live from part p
    where p.workspace_id = ${workspaceId} and p.delivery_id = ${deliveryId}
      and p.state <> 'replaced'
      and (p.state = 'live' or exists (
        select 1 from attempt a
        where a.workspace_id = ${workspaceId} and a.part_id = p.id and a.outcome in ('accepted', 'reconciled_found')))
    limit 1`.execute(trx);
  return r.rows.length > 0;
}
