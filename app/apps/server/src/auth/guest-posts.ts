/**
 * A guest's posts (ADR 0023 §3, §5): the two examples a demo starts with, the place a new post
 * needs, and deleting one. Only guests can delete a post; the record of a real one is never deleted.
 */
import { sql, type Kysely } from 'kysely';
import { GUEST_POSTS_MAX, textToDoc } from '@cloudclipp/shared';
import { isDeadlock, isLockTimeout } from '../db/errors';
import { withWorkspaceOn, type DB, type Trx } from '../db/index';
import { databaseInfoOf, type DedicatedConnection } from '../db/pool';
import type { DeliveryRow } from '../db/types';
import type { EngineCore } from '../engine/core';
import { createPiece } from '../engine/pieces';
import { isInFlight } from '../engine/views';
import { PROJECTOR_CURSOR } from '../events/projector';

/** Marks the examples: they do not count towards a guest's posts. */
export const EXAMPLE_SOURCE = 'sandbox_test';

/** By the name of the channel each one is for (auth/guest-workspace.ts). */
const EXAMPLES: readonly { channel: string; text: string }[] = [
  { channel: 'Demo: reliable', text: 'Hello from the Cloudy demo! Change this text, then publish it. It lands in the Sandbox feed.' },
  {
    channel: 'Demo: unreliable',
    text: 'This platform saves the post and then loses its reply. Publish it and open the Sandbox feed: Cloudy checks what happened, and the post is there once.',
  },
];

/** Two drafts to start from. Called once, right after a demo has started. */
export async function addGuestExamples(core: EngineCore, db: Kysely<DB>, guest: { workspaceId: string; userId: string }): Promise<void> {
  const { workspaceId, userId } = guest;
  await withWorkspaceOn(db, workspaceId, async (trx) => {
    const channels = await trx.selectFrom('channel').select(['id', 'display_name']).where('workspace_id', '=', workspaceId).where('deleted_at', 'is', null).execute();
    for (const example of EXAMPLES) {
      const channel = channels.find((ch) => ch.display_name === example.channel);
      if (!channel) continue;
      await createPiece(core, trx, { workspaceId, userId, source: EXAMPLE_SOURCE }, {
        text: example.text,
        doc: textToDoc(example.text),
        assets: [],
        targets: [{ channelId: channel.id, overrides: {}, settings: {} }],
        schedule: { mode: 'draft' },
      });
    }
  });
}

/**
 * May this guest make one more post? Asked in the transaction that makes it: the lock on the
 * guest's own row makes their requests take turns, so ten at once never make 21 posts. It also
 * closes the last moment: nothing is added to a demo that has ended meanwhile. The time is read
 * after the lock is held, in a statement of its own: now() is the moment a statement started, and
 * this one may have waited.
 */
export async function guestPostPlace(trx: Trx, guest: { workspaceId: string; email: string }): Promise<'free' | 'full' | 'ended'> {
  await trx.selectFrom('guest').select('email').where('email', '=', guest.email).forUpdate().executeTakeFirst();
  const demo = await trx.selectFrom('guest').select(sql<number>`expires_at > now(3)`.as('running')).where('email', '=', guest.email).executeTakeFirst();
  if (Number(demo?.running) !== 1) return 'ended';
  const posts = await trx
    .selectFrom('piece')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .where('workspace_id', '=', guest.workspaceId)
    .where('source', '<>', EXAMPLE_SOURCE)
    .executeTakeFirstOrThrow();
  return Number(posts.n) >= GUEST_POSTS_MAX ? 'full' : 'free';
}

export type DeleteGuestPostResult = 'deleted' | 'not_found' | 'in_flight' | 'busy';

/**
 * A delete needs a database connection of its own (see below), and the host allows only so many,
 * the publisher's included. However many guests press Delete at once, no more than this are open.
 */
const DELETES_AT_ONCE = 2;
let deleting = 0;

/**
 * Deletes one post of a guest: its content, deliveries and history, its notifications, and its copy
 * on the pretend platform. Refused while the publisher has it in hand, by the rule edits have
 * (engine.md I7). The locks are taken in the order an edit takes them (post, then deliveries), and
 * from then on the publisher cannot start on it: it locks a delivery before it does anything.
 */
export async function deleteGuestPost(db: Kysely<DB>, post: { workspaceId: string; pieceId: string }): Promise<DeleteGuestPostResult> {
  const { workspaceId, pieceId } = post;
  const known = await withWorkspaceOn(db, workspaceId, (trx) => trx.selectFrom('piece').select('id').where('workspace_id', '=', workspaceId).where('id', '=', pieceId).executeTakeFirst());
  if (!known) return 'not_found';
  if (deleting >= DELETES_AT_ONCE) return 'busy';
  deleting++;
  try {
    return await deletePost(db, workspaceId, pieceId);
  } finally {
    deleting--;
  }
}

const marks = (list: readonly unknown[]): string => list.map(() => '?').join(', ');

async function deletePost(db: Kysely<DB>, workspaceId: string, pieceId: string): Promise<DeleteGuestPostResult> {
  // The history tables refuse deletes unless the maintenance switch is on, which only ever happens
  // on a connection of its own, closed afterwards.
  for (let attempt = 1; ; attempt++) {
    const conn = await databaseInfoOf(db).openDedicated({ applicationName: 'cloudy-guest-post' });
    try {
      await conn.run("SET @cloudy_maintenance = 'on'");
      await conn.run('START TRANSACTION');
      const result = await deleteRows(conn, workspaceId, pieceId);
      await conn.run(result === 'deleted' ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (err) {
      await conn.run('ROLLBACK').catch(() => undefined);
      if (attempt < 3 && (isDeadlock(err) || isLockTimeout(err))) continue;
      throw err;
    } finally {
      await conn.close();
    }
  }
}

async function deleteRows(conn: DedicatedConnection, ws: string, pieceId: string): Promise<'deleted' | 'not_found' | 'in_flight'> {
  const rows = async <T>(statement: string, params: readonly unknown[]): Promise<T[]> => (await conn.run(statement, params)).rows as T[];

  if ((await rows('SELECT id FROM piece WHERE workspace_id = ? AND id = ? FOR UPDATE', [ws, pieceId])).length === 0) return 'not_found';
  const deliveries = await rows<Pick<DeliveryRow, 'id' | 'state'>>('SELECT id, state FROM delivery WHERE workspace_id = ? AND piece_id = ? ORDER BY id FOR UPDATE', [ws, pieceId]);
  const ids = deliveries.map((d) => d.id);
  if (ids.length > 0) {
    const parts = await rows<{ id: string; delivery_id: string }>(`SELECT id, delivery_id FROM part WHERE workspace_id = ? AND delivery_id IN (${marks(ids)})`, [ws, ...ids]);
    const partIds = parts.map((p) => p.id);
    const open = partIds.length
      ? await rows<{ part_id: string }>(`SELECT part_id FROM attempt WHERE workspace_id = ? AND part_id IN (${marks(partIds)}) AND outcome IN ('dispatching', 'unknown') FOR UPDATE`, [ws, ...partIds])
      : [];
    const openOf = (deliveryId: string): number => open.filter((a) => parts.some((p) => p.id === a.part_id && p.delivery_id === deliveryId)).length;
    if (deliveries.some((d) => isInFlight(d.state, openOf(d.id)))) return 'in_flight';

    if (partIds.length > 0) {
      for (const table of ['attempt', 'take_back', 'part_asset']) await conn.run(`DELETE FROM ${table} WHERE workspace_id = ? AND part_id IN (${marks(partIds)})`, [ws, ...partIds]);
    }
    // An event the notifications have not read yet stays until the demo is deleted: a missing one
    // would make them wait for it, for every user (events/projector.ts).
    const events = await rows<{ id: string }>(
      `SELECT id FROM event WHERE workspace_id = ? AND subject_id IN (${marks(ids)}) AND seq <= (SELECT last_seq FROM outbox_cursor WHERE name = ?)`,
      [ws, ...ids, PROJECTOR_CURSOR],
    );
    const eventIds = events.map((e) => e.id);
    if (eventIds.length > 0) {
      await conn.run(`DELETE FROM notification WHERE workspace_id = ? AND event_id IN (${marks(eventIds)})`, [ws, ...eventIds]);
      await conn.run(`DELETE FROM event WHERE workspace_id = ? AND id IN (${marks(eventIds)})`, [ws, ...eventIds]);
    }
    for (const table of ['engine_timer', 'engine_job', 'delivery_state_change', 'clip_submission', 'part']) {
      await conn.run(`DELETE FROM ${table} WHERE workspace_id = ? AND delivery_id IN (${marks(ids)})`, [ws, ...ids]);
    }
    // The pretend platform's copy: a post there carries the id of the delivery it came from.
    for (const table of ['sandbox_post', 'sandbox_part']) await conn.run(`DELETE FROM ${table} WHERE workspace_id = ? AND post_key IN (${marks(ids)})`, [ws, ...ids]);
  }
  for (const table of ['piece_asset', 'delivery', 'variant', 'piece_client_ref']) await conn.run(`DELETE FROM ${table} WHERE workspace_id = ? AND piece_id = ?`, [ws, pieceId]);
  await conn.run('DELETE FROM piece WHERE workspace_id = ? AND id = ?', [ws, pieceId]);
  return 'deleted';
}
