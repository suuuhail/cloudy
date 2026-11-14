/**
 * Engine timers (`engine_timer`): one pending timer per (delivery, kind). Times use the engine clock.
 * Every statement names the workspace.
 */
import { toJson, upsertInWorkspace } from '../db/index';
import type { JsonObject } from '../db/types';
import type { EngineTimerRow, EQueryable, TimerKind } from './db';

export interface TimerInput {
  workspaceId: string;
  deliveryId: string;
  kind: TimerKind;
  runAt: Date;
  payload?: JsonObject;
}

/**
 * Creates or replaces the delivery's timer of this kind: an insert, and when the delivery already
 * has one, an update of that row in the same workspace (never `ON DUPLICATE KEY UPDATE` on a tenant
 * table: it would change whichever row holds the key).
 */
export async function setTimer(db: EQueryable, t: TimerInput): Promise<void> {
  const payload = toJson(basePayload(t.payload ?? {}));
  await upsertInWorkspace(db, 'engine_timer', {
    values: { workspace_id: t.workspaceId, delivery_id: t.deliveryId, kind: t.kind, run_at: t.runAt, payload },
    key: ['delivery_id', 'kind'],
    update: { run_at: t.runAt, payload },
  });
}

export async function clearTimer(db: EQueryable, workspaceId: string, deliveryId: string, kind: TimerKind, timerId?: string): Promise<void> {
  let q = db.deleteFrom('engine_timer').where('workspace_id', '=', workspaceId).where('delivery_id', '=', deliveryId).where('kind', '=', kind);
  if (timerId) q = q.where('id', '=', timerId);
  await q.execute();
}

export async function getTimer(db: EQueryable, workspaceId: string, deliveryId: string, kind: TimerKind): Promise<EngineTimerRow | undefined> {
  return db.selectFrom('engine_timer').selectAll().where('workspace_id', '=', workspaceId).where('delivery_id', '=', deliveryId).where('kind', '=', kind).executeTakeFirst();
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
  // A JSON column arrives parsed. If it ever arrived as text, no claim would match and no timer would
  // run, silently: fail loudly instead.
  if (typeof timer.payload !== 'object' || timer.payload === null) throw new Error('engine_timer.payload did not arrive as a JSON object');
  if (claim === undefined) return true;
  return timer.payload.claim === claim;
}
