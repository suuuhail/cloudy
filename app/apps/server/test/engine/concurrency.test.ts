/**
 * Ledger concurrency (engine.md §14.2): N workers race to commit the same part; the fake platform
 * sees exactly one request. Plus the database-enforced invariants (I1-I4) and claim exclusivity.
 *
 * On MariaDB a lost race for "one open attempt per part" is reported as a duplicate key (1062) or
 * as a deadlock (1213). Both mean: nothing was written, someone else holds the part, do not send.
 * A crashed worker's `dispatching` attempt becomes `unknown` after 2 x its deadline (the sweeper).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dbErrno, ERRNO } from '../../src/db/errors';
import { createEngine } from '../../src/engine/index';
import { QUEUE_NAMES } from '../../src/engine/queues';
import { useTestDatabase } from '../helpers/db';
import { attemptsOf, createHarness, deliveryRow, newPiece, ownerWorkspace, partKey, partsOf, sandboxChannel, seeded, target, type Harness } from './harness';

const tdb = useTestDatabase({ queues: true, workerMax: 16, appMax: 4 });
let h: Harness;

beforeAll(async () => {
  h = await createHarness(tdb(), { platform: { slowMs: 30 } });
});
afterAll(async () => {
  await h?.close();
});

function workers(n: number) {
  return Array.from({ length: n }, (_, i) =>
    createEngine(
      { config: h.config, dbs: h.t.dbs, log: h.log, vault: h.vault, media: h.media, http: h.http, connectors: h.connectors, now: h.clock.now },
      { deadlines: { textCreateMs: 2_000 }, random: seeded(100 + i), jobs: h.jobs },
    ),
  );
}

describe('ledger concurrency', () => {
  for (const strategy of ['none', 'lookup', 'native_key'] as const) {
    it(`12 workers racing one part send exactly one request (${strategy})`, async () => {
      const owner = await ownerWorkspace(h.t);
      const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: strategy });
      const { deliveryIds } = await newPiece(h, owner, { text: `race ${strategy}`, targets: [target(ch)], schedule: { mode: 'now' } });
      const id = deliveryIds[0] as string;
      const [first] = await partsOf(h, id);
      // A slow answer widens the race window.
      h.platform.injectFault({ partKey: partKey(first?.id as string) }, 'slow');
      // prepare, then claim the commit (but do not run it)
      await h.engine.tick();
      await h.engine.drain({ queues: [QUEUE_NAMES.prepare] });
      await h.engine.tick();
      expect((await deliveryRow(h, id)).state).toBe('publishing');

      const ws = workers(12);
      await Promise.all(ws.map((w) => w.runJob(QUEUE_NAMES.commit, { deliveryId: id, workspaceId: owner.workspaceId })));
      const [part] = await partsOf(h, id);
      const counters = h.platform.counters();
      expect(counters.requestsByPartKey[partKey(part?.id as string)]).toBe(1);
      expect(counters.postsByPartKey[partKey(part?.id as string)]).toBe(1);
      const attempts = await attemptsOf(h, id);
      expect(attempts).toHaveLength(1);
      expect((await deliveryRow(h, id)).state).toBe('published');
      await h.engine.drain();
    });
  }

  it('concurrent dispatcher ticks claim a delivery once', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId);
    const { deliveryIds } = await newPiece(h, owner, { targets: [target(ch)], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    const ws = workers(6);
    await Promise.all(ws.map((w) => w.tick()));
    const changes = await h.t.dbs.owner.selectFrom('delivery_state_change').select(['to_state']).where('delivery_id', '=', id).execute();
    expect(changes.filter((c) => c.to_state === 'preparing')).toHaveLength(1);
    const jobs = await h.t.dbs.owner.selectFrom('engine_job').selectAll().where('delivery_id', '=', id).execute();
    expect(jobs).toHaveLength(1);
    await h.engine.drain();
    await h.engine.tick();
    await h.engine.drain();
    expect((await deliveryRow(h, id)).state).toBe('published');
  });
});

describe('fairness and caps', () => {
  it('claims round-robin across workspaces and honours the per-channel / per-workspace caps', async () => {
    const a = await ownerWorkspace(h.t);
    const b = await ownerWorkspace(h.t);
    const aChannels = [await sandboxChannel(h, a.workspaceId), await sandboxChannel(h, a.workspaceId), await sandboxChannel(h, a.workspaceId), await sandboxChannel(h, a.workspaceId), await sandboxChannel(h, a.workspaceId)];
    const bChannel = await sandboxChannel(h, b.workspaceId);
    const base = h.clock.t + 3600_000;
    const ids: { ws: 'a' | 'b'; id: string }[] = [];
    for (let i = 0; i < 5; i++) {
      const { deliveryIds } = await newPiece(h, a, { text: `a${i}`, targets: [target(aChannels[i] as string)], schedule: { mode: 'at', at: new Date(base + i * 1000).toISOString() } });
      ids.push({ ws: 'a', id: deliveryIds[0] as string });
    }
    for (let i = 0; i < 2; i++) {
      const { deliveryIds } = await newPiece(h, b, { text: `b${i}`, targets: [target(bChannel)], schedule: { mode: 'at', at: new Date(base + 10_000 + i * 1000).toISOString() } });
      ids.push({ ws: 'b', id: deliveryIds[0] as string });
    }
    // Make them all ready (test setup) and due.
    await h.t.dbs.owner.updateTable('delivery').set({ state: 'ready' }).where('id', 'in', ids.map((x) => x.id)).execute();
    await h.t.dbs.owner.updateTable('part').set({ prepared_ref: '{}' }).where('delivery_id', 'in', ids.map((x) => x.id)).execute();
    h.clock.set(new Date(base + 60_000));
    const e = createEngine(
      { config: h.config, dbs: h.t.dbs, log: h.log, vault: h.vault, media: h.media, http: h.http, connectors: h.connectors, now: h.clock.now },
      { claimBatch: 3, workspaceCommitCap: 4, channelCommitCap: 1, jobs: h.jobs },
    );
    await e.tick();
    const states = await h.t.dbs.owner.selectFrom('delivery').select(['id', 'state']).where('id', 'in', ids.map((x) => x.id)).execute();
    const publishing = ids.filter((x) => states.find((s) => s.id === x.id)?.state === 'publishing');
    // rank 1 of a, rank 1 of b, then rank 2 of a; b's second delivery shares b's only channel.
    expect(publishing.map((x) => x.ws).sort()).toEqual(['a', 'a', 'b']);
    expect(publishing.some((x) => x.id === ids[5]?.id)).toBe(true);
    await e.tick();
    const after = await h.t.dbs.owner.selectFrom('delivery').select(['id', 'state']).where('id', 'in', ids.map((x) => x.id)).execute();
    const aRunning = ids.filter((x) => x.ws === 'a' && after.find((s) => s.id === x.id)?.state === 'publishing');
    expect(aRunning).toHaveLength(4); // per-workspace cap
    expect(after.find((s) => s.id === ids[6]?.id)?.state).toBe('ready'); // per-channel cap
    await h.engine.drain();
    for (let i = 0; i < 6; i++) {
      await h.engine.tick();
      await h.engine.drain();
    }
    const done = await h.t.dbs.owner.selectFrom('delivery').select(['state']).where('id', 'in', ids.map((x) => x.id)).execute();
    expect(done.every((d) => d.state === 'published')).toBe(true);
  });
});

describe('database-enforced ledger invariants', () => {
  async function aPart(): Promise<{ partId: string; workspaceId: string }> {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId);
    const { deliveryIds } = await newPiece(h, owner, { targets: [target(ch)], schedule: { mode: 'draft' } });
    const [part] = await partsOf(h, deliveryIds[0] as string);
    return { partId: part?.id as string, workspaceId: owner.workspaceId };
  }

  function insert(workspaceId: string, partId: string, no: number, outcome = 'dispatching') {
    return h.t.dbs.owner
      .insertInto('attempt')
      .values({ workspace_id: workspaceId, part_id: partId, attempt_no: no, idem_key: `cc:${partId}`, outcome: outcome as 'dispatching', deadline_at: new Date(Date.now() + 1000) })
      .returning('id')
      .executeTakeFirstOrThrow();
  }

  it('I2: concurrent inserts leave one open attempt per part', async () => {
    const { partId, workspaceId } = await aPart();
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => insert(workspaceId, partId, i + 1)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    // The losers are told so by the database, as a duplicate key or as a deadlock; nothing of theirs is stored.
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => dbErrno(r.reason));
    expect(lost).toHaveLength(7);
    expect(lost.filter((n) => n !== ERRNO.duplicateKey && n !== ERRNO.deadlock)).toEqual([]);
    expect(await h.t.dbs.owner.selectFrom('attempt').select(['outcome']).where('part_id', '=', partId).execute()).toEqual([{ outcome: 'dispatching' }]);
  });

  it('I1/I3/I4: attempts start dispatching, one success per part, none after a success', async () => {
    const { partId, workspaceId } = await aPart();
    await expect(insert(workspaceId, partId, 1, 'accepted')).rejects.toThrow(/dispatching/);
    const a = await insert(workspaceId, partId, 1);
    await expect(h.t.dbs.owner.updateTable('attempt').set({ outcome: 'accepted' }).where('id', '=', a.id).execute()).rejects.toThrow();
    await h.t.dbs.owner.updateTable('attempt').set({ outcome: 'accepted', platform_id: 'p1' }).where('id', '=', a.id).execute();
    await expect(insert(workspaceId, partId, 2)).rejects.toThrow(/already has a successful attempt/);
    await expect(h.t.dbs.owner.updateTable('attempt').set({ platform_id: 'p2' }).where('id', '=', a.id).execute()).rejects.toThrow(/immutable/);
    await expect(h.t.dbs.owner.updateTable('attempt').set({ outcome: 'unknown' }).where('id', '=', a.id).execute()).rejects.toThrow(/not allowed/);
    await expect(h.t.dbs.owner.deleteFrom('attempt').where('id', '=', a.id).where('workspace_id', '=', workspaceId).execute()).rejects.toThrow(/never deleted/);
    expect(await h.t.dbs.owner.selectFrom('attempt').select(['outcome', 'platform_id']).where('id', '=', a.id).execute()).toEqual([{ outcome: 'accepted', platform_id: 'p1' }]);
  });
});

describe('the crash case (engine.md §13.5)', () => {
  it('a dispatching attempt older than 2 x its deadline becomes unknown and gets a reconcile timer; a younger one is left alone', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'record_key' });
    const { deliveryIds } = await newPiece(h, owner, { text: 'crash case', targets: [target(ch)], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    await h.engine.tick();
    await h.engine.drain({ queues: [QUEUE_NAMES.prepare] });
    await h.engine.tick();
    expect((await deliveryRow(h, id)).state).toBe('publishing');
    const [part] = await partsOf(h, id);
    const partId = part?.id as string;

    // A worker recorded the attempt (60 s deadline) 90 s ago and died before it could classify the answer.
    const now = h.clock.now();
    await h.t.dbs.owner
      .insertInto('attempt')
      .values({ workspace_id: owner.workspaceId, part_id: partId, attempt_no: 1, idem_key: `cc:${partId}`, outcome: 'dispatching', dispatched_at: new Date(now.getTime() - 90_000), deadline_at: new Date(now.getTime() - 30_000) })
      .execute();
    const outcome = async () => (await h.t.dbs.owner.selectFrom('attempt').select(['outcome', 'error_kind']).where('part_id', '=', partId).executeTakeFirstOrThrow());
    const timers = () => h.t.dbs.owner.selectFrom('engine_timer').select(['kind']).where('delivery_id', '=', id).where('kind', '=', 'reconcile').execute();

    // Past its deadline, but not yet past twice its deadline: its worker may still be classifying.
    expect((await h.engine.sweep()).staleAttempts).toBe(0);
    expect((await outcome()).outcome).toBe('dispatching');
    expect(await timers()).toEqual([]);

    h.clock.advance(31_000);
    expect((await h.engine.sweep()).staleAttempts).toBe(1);
    expect(await outcome()).toEqual({ outcome: 'unknown', error_kind: 'outcome_unknown' });
    expect(await timers()).toEqual([{ kind: 'reconcile' }]);
    // Nothing was sent for it: the sweeper never calls a platform.
    expect(h.platform.counters().requestsByPartKey[partKey(partId)] ?? 0).toBe(0);
    // A second pass finds nothing left to do.
    expect((await h.engine.sweep()).staleAttempts).toBe(0);
  });
});
