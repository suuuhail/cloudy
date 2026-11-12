/**
 * Engine timers (migration 0100): one pending timer per (delivery, kind). Times use the engine clock.
 */
import { toJson } from '../db/index';
import type { JsonObject } from '../db/types';
import type { EngineTimerRow, EQueryable, TimerKind } from './db';

export interface TimerInput {
  workspaceId: string;
  deliveryId: string;
  kind: TimerKind;
  runAt: Date;
  payload?: JsonObject;
}

/** Creates or replaces the delivery's timer of this kind. */
export async function setTimer(db: EQueryable, t: TimerInput): Promise<void> {
  await db
    .insertInto('engine_timer')
    .values({
      workspace_id: t.workspaceId,
      delivery_id: t.deliveryId,
      kind: t.kind,
      run_at: t.runAt,
      payload: toJson(basePayload(t.payload ?? {})),
    })
    .onConflict((oc) =>
      oc.columns(['delivery_id', 'kind']).doUpdateSet({
        run_at: t.runAt,
        payload: toJson(basePayload(t.payload ?? {})),
      }),
    )
    .execute();
}

export async function clearTimer(db: EQueryable, deliveryId: string, kind: TimerKind, timerId?: string): Promise<void> {
  let q = db.deleteFrom('engine_timer').where('delivery_id', '=', deliveryId).where('kind', '=', kind);
  if (timerId) q = q.where('id', '=', timerId);
  await q.execute();
}

export async function getTimer(db: EQueryable, deliveryId: string, kind: TimerKind): Promise<EngineTimerRow | undefined> {
  return db.selectFrom('engine_timer').selectAll().where('delivery_id', '=', deliveryId).where('kind', '=', kind).executeTakeFirst();
}

export function payloadNumber(p: JsonObject, key: string, fallback = 0): number {
  const v = p[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export function payloadString(p: JsonObject, key: string): string | undefined {
  const v = p[key];
  return typeof v === 'string' ? v : undefined;
}

/** The timer payload without the dispatcher's claim (for re-arming). */
export function basePayload(p: JsonObject): JsonObject {
  const { claim: _claim, ...rest } = p;
  return rest;
}

/** True when the job firing matches the timer's current claim (stale duplicates do nothing). */
export function claimMatches(timer: { payload: JsonObject }, claim: string | undefined): boolean {
  if (claim === undefined) return true;
  return timer.payload.claim === claim;
}
