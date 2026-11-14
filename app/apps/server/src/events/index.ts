/**
 * Transactional outbox writer (engine.md §15, first-run.md §7).
 *
 * Call `emitEvent(trx, …)` inside the same transaction as the state change that causes the event.
 * Payloads carry ids, states, reasons, platform ids/URLs and timestamps, never secrets: a payload
 * with a secret-looking key is refused.
 *
 * Every caller names the workspace of the event: on MariaDB there is no session workspace the
 * column could fall back on. Nothing is signalled when an event is written; the projector
 * (./projector.ts) reads the outbox at the end of every engine tick.
 */
import { randomUUID } from 'node:crypto';
import { EVENT_SUBJECT_KINDS, EVENT_TYPES, type EventSubjectKind, type EventType } from '@cloudclipp/shared';
import { isUuid, toJson, type Queryable } from '../db/index';
import type { JsonObject } from '../db/types';
import { isSecretKey } from '../log';

export interface EmitEventInput {
  /** One of EVENT_TYPES (engine.md §15). Other `area.name` types are accepted for later milestones. */
  type: EventType | (string & {});
  subjectKind: EventSubjectKind;
  subjectId: string | null;
  payload?: JsonObject;
  /** The workspace the event belongs to. Required. */
  workspaceId: string;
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
  if (!isUuid(input.workspaceId)) throw new EventPayloadError('emitEvent needs the workspace id of the event');
  // INSERT … RETURNING: `seq` is the table's AUTO_INCREMENT column, read back with the row.
  const row = await trx
    .insertInto('event')
    .values({
      id: randomUUID(),
      workspace_id: input.workspaceId,
      type: input.type,
      subject_kind: input.subjectKind,
      subject_id: input.subjectId,
      payload: toJson(payload),
    })
    .returning(['id', 'seq'])
    .executeTakeFirstOrThrow();
  return { id: row.id, seq: Number(row.seq) };
}

export function isKnownEventType(t: string): t is EventType {
  return (EVENT_TYPES as readonly string[]).includes(t);
}
