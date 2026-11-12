/**
 * Transactional outbox writer (engine.md §15, first-run.md §7).
 *
 * Call `emitEvent(trx, …)` inside the same transaction as the state change that causes the event.
 * Payloads carry ids, states, reasons, platform ids/URLs and timestamps, never secrets: a payload
 * with a secret-looking key is refused.
 *
 * - In an API `withWorkspace()` transaction, `workspaceId` may be omitted (the column defaults to the
 *   transaction's app.workspace_id).
 * - On the worker role (engine), pass `workspaceId` explicitly.
 *
 * A NOTIFY on channel `cc_events` (payload = event seq) is sent on commit so consumers wake up.
 */
import { sql } from 'kysely';
import { EVENT_SUBJECT_KINDS, EVENT_TYPES, type EventSubjectKind, type EventType } from '@cloudclipp/shared';
import { toJson, type Queryable } from '../db/index';
import type { JsonObject } from '../db/types';
import { isSecretKey } from '../log';

export const EVENTS_NOTIFY_CHANNEL = 'cc_events';

export interface EmitEventInput {
  /** One of EVENT_TYPES (engine.md §15). Other `area.name` types are accepted for later milestones. */
  type: EventType | (string & {});
  subjectKind: EventSubjectKind;
  subjectId: string | null;
  payload?: JsonObject;
  workspaceId?: string;
}

export interface EmittedEvent {
  id: string;
  seq: number;
}

export class EventPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EventPayloadError';
  }
}

function findSecretKey(value: unknown, path: string): string | null {
  if (value === null || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findSecretKey(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(value)) {
    if (isSecretKey(k)) return path ? `${path}.${k}` : k;
    const hit = findSecretKey(v, path ? `${path}.${k}` : k);
    if (hit) return hit;
  }
  return null;
}

export function assertEventPayloadSafe(payload: unknown): void {
  const hit = findSecretKey(payload, '');
  if (hit) throw new EventPayloadError(`event payloads must not carry secrets (field "${hit}") (I9)`);
}

export async function emitEvent(trx: Queryable, input: EmitEventInput): Promise<EmittedEvent> {
  if (!/^[a-z_]+\.[a-z_]+$/.test(input.type)) throw new EventPayloadError(`bad event type ${input.type}`);
  if (!(EVENT_SUBJECT_KINDS as readonly string[]).includes(input.subjectKind)) throw new EventPayloadError(`bad subject kind ${input.subjectKind}`);
  const payload = input.payload ?? {};
  assertEventPayloadSafe(payload);
  const row = await trx
    .insertInto('event')
    .values({
      ...(input.workspaceId ? { workspace_id: input.workspaceId } : {}),
      type: input.type,
      subject_kind: input.subjectKind,
      subject_id: input.subjectId,
      payload: toJson(payload),
    })
    .returning(['id', 'seq'])
    .executeTakeFirstOrThrow();
  await sql`select pg_notify(${EVENTS_NOTIFY_CHANNEL}, ${String(row.seq)})`.execute(trx);
  return { id: row.id, seq: row.seq };
}

export function isKnownEventType(t: string): t is EventType {
  return (EVENT_TYPES as readonly string[]).includes(t);
}
