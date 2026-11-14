/**
 * The outbox writer on MariaDB. On Postgres an event written inside `withWorkspace()` took its
 * workspace from the session, and the app role had no right to change the outbox. Now every
 * writer names the workspace, and a trigger keeps the outbox append-only.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isSignal } from '../../src/db/errors';
import { toJson, withWorkspaceOn } from '../../src/db/index';
import { emitEvent, EventPayloadError } from '../../src/events/index';
import { useTestDatabase } from '../helpers/db';
import { createWorkspace } from '../helpers/rows';

const tdb = useTestDatabase();

describe('events (outbox)', () => {
  it('writes events in the caller transaction, for the workspace the caller names', async () => {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner);
    const deliveryId = randomUUID();
    const ev = await withWorkspaceOn(dbs.app, ws, (trx) =>
      emitEvent(trx, { workspaceId: ws, type: 'delivery.scheduled', subjectKind: 'delivery', subjectId: deliveryId, payload: { state: 'scheduled' } }),
    );
    const row = await dbs.owner.selectFrom('event').selectAll().where('id', '=', ev.id).executeTakeFirstOrThrow();
    expect(row.workspace_id).toBe(ws);
    // JSON columns come back parsed.
    expect(row.payload).toEqual({ state: 'scheduled' });
    expect(row.seq).toBe(ev.seq);

    const ev2 = await dbs.worker.transaction().execute((trx) => emitEvent(trx, { workspaceId: ws, type: 'delivery.published', subjectKind: 'delivery', subjectId: deliveryId }));
    expect(ev2.seq).toBeGreaterThan(ev.seq);

    // An event rolled back with its transaction leaves no row.
    await expect(
      withWorkspaceOn(dbs.app, ws, async (trx) => {
        await emitEvent(trx, { workspaceId: ws, type: 'delivery.failed', subjectKind: 'delivery', subjectId: deliveryId });
        throw new Error('undo');
      }),
    ).rejects.toThrow('undo');
    const types = await dbs.owner.selectFrom('event').select('type').where('workspace_id', '=', ws).orderBy('seq').execute();
    expect(types.map((r) => r.type)).toEqual(['delivery.scheduled', 'delivery.published']);
  });

  it('refuses secrets in payloads and keeps the outbox append-only', async () => {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner);
    await expect(
      withWorkspaceOn(dbs.app, ws, (trx) =>
        emitEvent(trx, { workspaceId: ws, type: 'channel.unhealthy', subjectKind: 'channel', subjectId: null, payload: { nested: { access_token: 'x' } } }),
      ),
    ).rejects.toBeInstanceOf(EventPayloadError);
    await emitEvent(dbs.app, { workspaceId: ws, type: 'channel.unhealthy', subjectKind: 'channel', subjectId: null });
    const update = await withWorkspaceOn(dbs.app, ws, (trx) => trx.updateTable('event').set({ payload: toJson({}) }).where('workspace_id', '=', ws).execute()).then(
      () => null,
      (err: unknown) => err,
    );
    expect(isSignal(update)).toBe(true);
    expect((update as Error).message).toMatch(/append-only/);
  });
});
