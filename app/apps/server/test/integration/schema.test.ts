/**
 * Schema guarantees: RLS isolation (first-run.md §13.3 "the app role cannot read another workspace's
 * rows"), composite foreign keys, the attempt-ledger indexes and guard (engine.md §8 I1-I4, I6, I10),
 * the single-owner trigger, the outbox writer and role privileges.
 */
import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import { toJson, withWorkspaceOn } from '../../src/db/index';
import type { DB } from '../../src/db/types';
import { emitEvent, EventPayloadError } from '../../src/events/index';
import { useTestDatabase } from '../helpers/db';
import { createUser, createWorkspace } from '../helpers/fixtures';

const tdb = useTestDatabase();

async function seedDelivery(owner: Kysely<DB>, workspaceId: string) {
  const channel = await owner
    .insertInto('channel')
    .values({ workspace_id: workspaceId, connector_id: 'sandbox', external_id: randomUUID(), display_name: 'Sandbox' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const piece = await owner.insertInto('piece').values({ workspace_id: workspaceId, base_text: 'hello' }).returning('id').executeTakeFirstOrThrow();
  const now = new Date();
  const delivery = await owner
    .insertInto('delivery')
    .values({ workspace_id: workspaceId, piece_id: piece.id, channel_id: channel.id, occurrence_at: now, prepare_at: now, due_at: now, state: 'scheduled' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const part = await owner.insertInto('part').values({ workspace_id: workspaceId, delivery_id: delivery.id, seq: 1 }).returning('id').executeTakeFirstOrThrow();
  return { channelId: channel.id, pieceId: piece.id, deliveryId: delivery.id, partId: part.id };
}

function attemptValues(workspaceId: string, partId: string, attemptNo: number) {
  return {
    workspace_id: workspaceId,
    part_id: partId,
    attempt_no: attemptNo,
    idem_key: `cc:${partId}`,
    deadline_at: new Date(Date.now() + 30_000),
  };
}

describe('row-level security', () => {
  it('the app role only sees the current workspace, and nothing without one', async () => {
    const { dbs } = tdb();
    const a = await createWorkspace(dbs.owner, { name: 'A' });
    const b = await createWorkspace(dbs.owner, { name: 'B' });
    const sa = await seedDelivery(dbs.owner, a);
    const sb = await seedDelivery(dbs.owner, b);

    const seenByA = await withWorkspaceOn(dbs.app, a, (trx) => trx.selectFrom('channel').select('id').execute());
    expect(seenByA.map((r) => r.id)).toContain(sa.channelId);
    expect(seenByA.map((r) => r.id)).not.toContain(sb.channelId);

    for (const table of ['delivery', 'part', 'piece', 'workspace'] as const) {
      const rows = await withWorkspaceOn(dbs.app, a, (trx) => trx.selectFrom(table).select('id').execute());
      expect(rows.length, table).toBeGreaterThan(0);
      const ids = rows.map((r) => r.id);
      expect(ids).not.toContain(sb.deliveryId);
      expect(ids).not.toContain(b);
    }

    // Unscoped app-role queries see nothing (cc_current_workspace_id() is NULL, not an error).
    const unscoped = await dbs.app.selectFrom('delivery').select('id').execute();
    expect(unscoped).toEqual([]);

    // The worker role bypasses RLS.
    const all = await dbs.worker.selectFrom('delivery').select('id').where('id', 'in', [sa.deliveryId, sb.deliveryId]).execute();
    expect(all).toHaveLength(2);
  });

  it('refuses writes into another workspace', async () => {
    const { dbs } = tdb();
    const a = await createWorkspace(dbs.owner);
    const b = await createWorkspace(dbs.owner);
    await expect(
      withWorkspaceOn(dbs.app, a, (trx) =>
        trx.insertInto('piece').values({ workspace_id: b, base_text: 'sneaky' }).execute(),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('composite foreign keys stop cross-tenant references', async () => {
    const { dbs } = tdb();
    const a = await createWorkspace(dbs.owner);
    const b = await createWorkspace(dbs.owner);
    const sb = await seedDelivery(dbs.owner, b);
    const pieceA = await dbs.owner.insertInto('piece').values({ workspace_id: a }).returning('id').executeTakeFirstOrThrow();
    const now = new Date();
    await expect(
      dbs.owner
        .insertInto('delivery')
        .values({ workspace_id: a, piece_id: pieceA.id, channel_id: sb.channelId, occurrence_at: now, prepare_at: now, due_at: now })
        .execute(),
    ).rejects.toThrow(/foreign key/);
  });

  it('members see their workspace through app.user_id', async () => {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner, { name: 'Mine' });
    const user = await createUser(dbs.owner);
    await dbs.owner.insertInto('member').values({ workspace_id: ws, user_id: user, role: 'owner' }).execute();
    const seen = await dbs.app.transaction().execute(async (trx) => {
      await sql`select set_config('app.user_id', ${user}, true)`.execute(trx);
      return trx.selectFrom('workspace').innerJoin('member', 'member.workspace_id', 'workspace.id').select(['workspace.id', 'workspace.name']).execute();
    });
    expect(seen).toEqual([{ id: ws, name: 'Mine' }]);
  });
});

describe('attempt ledger', () => {
  it('allows one open attempt per part (I2) and one success (I3, I4, I6)', async () => {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner);
    const { partId } = await seedDelivery(dbs.owner, ws);
    const w = dbs.worker;

    const first = await w.insertInto('attempt').values(attemptValues(ws, partId, 1)).returning('id').executeTakeFirstOrThrow();
    await expect(w.insertInto('attempt').values(attemptValues(ws, partId, 2)).execute()).rejects.toThrow(/attempt_one_open_per_part_uq/);

    // I6: accepted needs a platform id
    await expect(w.updateTable('attempt').set({ outcome: 'accepted' }).where('id', '=', first.id).execute()).rejects.toThrow(/check constraint/);
    await w.updateTable('attempt').set({ outcome: 'accepted', platform_id: 'p-1', resolved_at: new Date() }).where('id', '=', first.id).execute();

    // I4: nothing is committed again after a success
    await expect(w.insertInto('attempt').values(attemptValues(ws, partId, 2)).execute()).rejects.toThrow(/I4/);
    // closed outcomes never change; platform ids never change (I10)
    await expect(w.updateTable('attempt').set({ outcome: 'rejected' }).where('id', '=', first.id).execute()).rejects.toThrow(/not allowed/);
    await expect(w.updateTable('attempt').set({ platform_id: 'p-2' }).where('id', '=', first.id).execute()).rejects.toThrow(/immutable/);
    // a missing permalink may be filled later
    await w.updateTable('attempt').set({ permalink: 'https://example.com/p-1' }).where('id', '=', first.id).execute();
  });

  it('only lets unknown attempts be reconciled, and new attempts start as dispatching (I1, I5)', async () => {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner);
    const { partId } = await seedDelivery(dbs.owner, ws);
    const w = dbs.worker;
    await expect(w.insertInto('attempt').values({ ...attemptValues(ws, partId, 1), outcome: 'accepted', platform_id: 'x' }).execute()).rejects.toThrow(/I1/);

    const a1 = await w.insertInto('attempt').values(attemptValues(ws, partId, 1)).returning('id').executeTakeFirstOrThrow();
    await expect(w.updateTable('attempt').set({ outcome: 'reconciled_absent' }).where('id', '=', a1.id).execute()).rejects.toThrow(/not allowed/);
    await w.updateTable('attempt').set({ outcome: 'unknown', error_kind: 'outcome_unknown' }).where('id', '=', a1.id).execute();
    // I5: still open, so no new attempt
    await expect(w.insertInto('attempt').values(attemptValues(ws, partId, 2)).execute()).rejects.toThrow(/attempt_one_open_per_part_uq/);
    await w.updateTable('attempt').set({ outcome: 'reconciled_absent', resolved_at: new Date() }).where('id', '=', a1.id).execute();
    const a2 = await w.insertInto('attempt').values(attemptValues(ws, partId, 2)).returning('attempt_no').executeTakeFirstOrThrow();
    expect(a2.attempt_no).toBe(2);
  });

  it('is never deleted by the runtime roles', async () => {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner);
    const { partId } = await seedDelivery(dbs.owner, ws);
    await dbs.worker.insertInto('attempt').values(attemptValues(ws, partId, 1)).execute();
    await expect(dbs.worker.deleteFrom('attempt').where('part_id', '=', partId).execute()).rejects.toThrow(/permission denied/);
    await expect(withWorkspaceOn(dbs.app, ws, (trx) => trx.deleteFrom('attempt').where('part_id', '=', partId).execute())).rejects.toThrow(/permission denied/);
  });
});

describe('events (outbox)', () => {
  it('writes events in the caller transaction with the current workspace', async () => {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner);
    const deliveryId = randomUUID();
    const ev = await withWorkspaceOn(dbs.app, ws, (trx) =>
      emitEvent(trx, { type: 'delivery.scheduled', subjectKind: 'delivery', subjectId: deliveryId, payload: { state: 'scheduled' } }),
    );
    const row = await dbs.owner.selectFrom('event').selectAll().where('id', '=', ev.id).executeTakeFirstOrThrow();
    expect(row.workspace_id).toBe(ws);
    expect(row.payload).toEqual({ state: 'scheduled' });
    expect(row.seq).toBe(ev.seq);

    // worker role: explicit workspace id
    const ev2 = await dbs.worker.transaction().execute((trx) =>
      emitEvent(trx, { workspaceId: ws, type: 'delivery.published', subjectKind: 'delivery', subjectId: deliveryId }),
    );
    expect(ev2.seq).toBeGreaterThan(ev.seq);
  });

  it('refuses secrets in payloads and keeps the outbox append-only', async () => {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner);
    await expect(
      withWorkspaceOn(dbs.app, ws, (trx) =>
        emitEvent(trx, { type: 'channel.unhealthy', subjectKind: 'channel', subjectId: null, payload: { nested: { access_token: 'x' } } }),
      ),
    ).rejects.toBeInstanceOf(EventPayloadError);
    await expect(
      withWorkspaceOn(dbs.app, ws, (trx) => trx.updateTable('event').set({ payload: toJson({}) }).where('workspace_id', '=', ws).execute()),
    ).rejects.toThrow(/permission denied/);
  });
});

describe('single owner (M1)', () => {
  it('refuses a second user unless the test override is set', async () => {
    const { dbs } = tdb();
    await createUser(dbs.owner); // first or additional user, override on
    await expect(
      dbs.owner
        .insertInto('user')
        .values({ id: randomUUID(), name: 'x', email: `${randomUUID()}@example.com`, emailVerified: false, image: null })
        .execute(),
    ).rejects.toThrow(/already has an owner/);
  });
});
