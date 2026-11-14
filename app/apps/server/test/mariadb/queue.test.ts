/**
 * The job queue on MariaDB (src/engine/queues.ts, jobs.ts, wake.ts; engine.md §6).
 *
 * What is proved here, on the real server and through the app's own pool (`dbs.worker`, which
 * the workspace-filter check reads; `dbs.owner` is used for setup and assertions only):
 * - a job is a row; a claim takes it with SELECT ... FOR UPDATE SKIP LOCKED;
 * - with several workers claiming at once, every job is claimed exactly once;
 * - a worker that holds rows does not make another worker wait, or go away empty-handed;
 * - queue retries are off: a taken `queue_job` row is gone whatever its handler does, and a
 *   claimed `engine_job` row comes back only when the sweeper's resend clears the claim;
 * - the worker runs what is due until a deadline and then returns (the cron shape);
 * - a wake-up request is seen when its transaction commits, by exactly one consumer.
 */
import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import { isCheckViolation } from '../../src/db/errors';
import type { DB } from '../../src/db/index';
import type { EngineCore } from '../../src/engine/core';
import type { EKysely } from '../../src/engine/db';
import { enqueueDeliveryJob, finishDeliveryJob, resendDeliveryJob, tableJobSink, type EngineJobData } from '../../src/engine/jobs';
import {
  claimDeliveryJobs,
  claimJobs,
  claimTasks,
  dueQueues,
  enqueueTask,
  newWorkerId,
  QUEUE_DEFINITIONS,
  QUEUE_NAMES,
  QueueWorker,
  type ClaimedJob,
  type QueueName,
} from '../../src/engine/queues';
import { consumeWakes, requestWake } from '../../src/engine/wake';
import { useTestDatabase } from '../helpers/db';
import { createWorkspace } from '../helpers/rows';

const tdb = useTestDatabase({ max: 10 });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Waits until `done()` holds, for at most `maxMs` (a busy database server can take seconds to answer one claim). */
async function until(done: () => boolean, maxMs = 10_000): Promise<void> {
  const end = Date.now() + maxMs;
  while (!done() && Date.now() < end) await sleep(20);
}
const T0 = new Date('2026-06-01T10:00:00.000Z');
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);

/** The code under test gets the checked handle; it is the same pool for `app` and `worker`. */
const worker = (): Kysely<DB> => tdb().dbs.worker;
const owner = (): Kysely<DB> => tdb().dbs.owner;

/** The parts of the engine core that jobs.ts reads. */
function fakeCore(now: Date): EngineCore {
  return { now: () => now, opts: { prepareJobTimeoutSeconds: 3600, commitJobTimeoutSeconds: 3 * 3600 } } as unknown as EngineCore;
}

async function channel(ws: string): Promise<string> {
  const id = randomUUID();
  await sql`insert into channel (id, workspace_id, connector_id, external_id, display_name) values (${id}, ${ws}, 'sandbox', ${`ext-${id}`}, 'Chan')`.execute(owner());
  return id;
}

async function delivery(ws: string, channelId: string): Promise<{ id: string; workspace_id: string; channel_id: string }> {
  const piece = randomUUID();
  const id = randomUUID();
  await sql`insert into piece (id, workspace_id) values (${piece}, ${ws})`.execute(owner());
  await sql`insert into delivery (id, workspace_id, piece_id, channel_id, occurrence_at, prepare_at, due_at)
            values (${id}, ${ws}, ${piece}, ${channelId}, ${at(600)}, ${at(0)}, ${at(600)})`.execute(owner());
  return { id, workspace_id: ws, channel_id: channelId };
}

/** Queues a prepare/commit job the way the dispatcher does: in a transaction on the engine's handle. */
async function queueDelivery(d: { id: string; workspace_id: string; channel_id: string }, phase: 'prepare' | 'commit', now: Date, token?: string): Promise<boolean> {
  return (worker() as unknown as EKysely).transaction().execute((trx) => enqueueDeliveryJob(fakeCore(now), trx, d, phase, token ? { token } : {}));
}

async function clearQueues(): Promise<void> {
  await owner().deleteFrom('queue_job').execute();
  await owner().deleteFrom('engine_job').execute();
  await owner().deleteFrom('engine_wake').execute();
}

/** A promise and the function that settles it. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

describe('queue_job: enqueue', () => {
  it('inserts a row with the ids as JSON, and drops a second job with the same key while the first waits', async () => {
    await clearQueues();
    const ws = await createWorkspace(owner());
    const other = await createWorkspace(owner());
    const data = { credentialId: randomUUID(), workspaceId: ws };
    const first = await enqueueTask(worker(), QUEUE_NAMES.refresh, { workspaceId: ws, dedupeKey: 'credential:1:refresh', data, runAt: T0 });
    expect(first).toMatch(/^\d+$/);
    expect(await enqueueTask(worker(), QUEUE_NAMES.refresh, { workspaceId: ws, dedupeKey: 'credential:1:refresh', data, runAt: T0 })).toBeNull();
    // The key is per workspace and per queue.
    expect(await enqueueTask(worker(), QUEUE_NAMES.refresh, { workspaceId: other, dedupeKey: 'credential:1:refresh', data: { workspaceId: other }, runAt: T0 })).not.toBeNull();
    expect(await enqueueTask(worker(), QUEUE_NAMES.verify, { workspaceId: ws, dedupeKey: 'credential:1:refresh', data, runAt: T0 })).not.toBeNull();
    const rows = await owner().selectFrom('queue_job').select(['queue', 'workspace_id', 'payload', 'run_at']).where('id', '=', Number(first)).execute();
    expect(rows).toEqual([{ queue: 'cc.refresh', workspace_id: ws, payload: data, run_at: T0 }]);
    // Once the job was taken, the key is free again: the next firing is a new job.
    await claimTasks(worker(), QUEUE_NAMES.refresh, { limit: 10, now: T0 });
    expect(await enqueueTask(worker(), QUEUE_NAMES.refresh, { workspaceId: ws, dedupeKey: 'credential:1:refresh', data, runAt: T0 })).not.toBeNull();
  });

  it('commits or rolls back with the transaction that sent it, and a duplicate does not end that transaction', async () => {
    await clearQueues();
    const ws = await createWorkspace(owner());
    const sink = tableJobSink(() => T0);
    const edb = worker() as unknown as EKysely;
    const boom = new Error('state change failed');
    await expect(
      edb.transaction().execute(async (trx) => {
        await sink.send(trx, QUEUE_NAMES.reconcile, { deliveryId: 'd1', timerId: 't1', workspaceId: ws, claim: 'c1' }, { singletonKey: 'delivery:d1:reconcile:c1' });
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(await owner().selectFrom('queue_job').select('id').execute()).toEqual([]);

    const sent = await edb.transaction().execute(async (trx) => {
      const a = await sink.send(trx, QUEUE_NAMES.reconcile, { deliveryId: 'd1', timerId: 't1', workspaceId: ws, claim: 'c1' }, { singletonKey: 'delivery:d1:reconcile:c1' });
      const b = await sink.send(trx, QUEUE_NAMES.reconcile, { deliveryId: 'd1', timerId: 't1', workspaceId: ws, claim: 'c1' }, { singletonKey: 'delivery:d1:reconcile:c1' });
      // The transaction is still usable after the refused duplicate.
      const c = await sink.send(trx, QUEUE_NAMES.verify, { deliveryId: 'd1', timerId: 't2', workspaceId: ws, claim: 'c2' }, { singletonKey: 'delivery:d1:verify:c2' });
      return [a, b, c];
    });
    expect(sent[0]).not.toBeNull();
    expect(sent[1]).toBeNull();
    expect(sent[2]).not.toBeNull();
    const rows = await owner().selectFrom('queue_job').select(['queue', 'payload', 'run_at']).orderBy('id').execute();
    expect(rows).toEqual([
      { queue: 'cc.reconcile', payload: { deliveryId: 'd1', timerId: 't1', workspaceId: ws, claim: 'c1' }, run_at: T0 },
      { queue: 'cc.verify', payload: { deliveryId: 'd1', timerId: 't2', workspaceId: ws, claim: 'c2' }, run_at: T0 },
    ]);
  });

  it('takes ids only, a clean key, and only its own queues', async () => {
    await clearQueues();
    const ws = await createWorkspace(owner());
    const task = { workspaceId: ws, dedupeKey: 'k', data: { workspaceId: ws }, runAt: T0 };
    await expect(enqueueTask(worker(), QUEUE_NAMES.refresh, { ...task, data: { workspaceId: ws, secret: { token: 'x' } } })).rejects.toThrow(/ids only/);
    await expect(enqueueTask(worker(), QUEUE_NAMES.refresh, { ...task, data: { n: 1 } })).rejects.toThrow(/ids only/);
    await expect(enqueueTask(worker(), QUEUE_NAMES.refresh, { ...task, dedupeKey: 'k ' })).rejects.toThrow(/dedupe key/);
    await expect(enqueueTask(worker(), QUEUE_NAMES.refresh, { ...task, dedupeKey: '' })).rejects.toThrow(/dedupe key/);
    await expect(enqueueTask(worker(), QUEUE_NAMES.refresh, { ...task, dedupeKey: 'x'.repeat(129) })).rejects.toThrow(/dedupe key/);
    await expect(enqueueTask(worker(), QUEUE_NAMES.commit as never, task)).rejects.toThrow(/engine_job/);
    const sink = tableJobSink(() => T0);
    await expect((worker() as unknown as EKysely).transaction().execute((trx) => sink.send(trx, QUEUE_NAMES.commit, { deliveryId: 'd', workspaceId: ws }, { singletonKey: 'k' }))).rejects.toThrow(/enqueueDeliveryJob/);
    await expect((worker() as unknown as EKysely).transaction().execute((trx) => sink.send(trx, QUEUE_NAMES.refresh, { credentialId: 'c' }, { singletonKey: 'k' }))).rejects.toThrow(/workspace/);
    expect(await owner().selectFrom('queue_job').select('id').execute()).toEqual([]);
    // The database itself knows the queue names too.
    const refused = await owner()
      .insertInto('queue_job')
      .values({ workspace_id: ws, queue: 'cc.outbox' as never, dedupe_key: 'k', payload: '{}', run_at: T0 })
      .execute()
      .then(() => null, (err: unknown) => err);
    expect(isCheckViolation(refused)).toBe(true);
  });

  it('has no column a queue-level retry could live in', async () => {
    // Queue retries are off (engine.md §6) because there is nowhere to count them.
    for (const def of Object.values(QUEUE_DEFINITIONS)) expect(def.retryLimit).toBe(0);
    const cols = await sql<{ t: string; c: string }>`
      select table_name as t, column_name as c from information_schema.columns
      where table_schema = database() and table_name in ('queue_job', 'engine_job', 'engine_wake')`.execute(owner());
    expect(cols.rows.filter((r) => r.t === 'queue_job').map((r) => r.c).sort()).toEqual(['created_at', 'dedupe_key', 'id', 'payload', 'queue', 'run_at', 'updated_at', 'workspace_id']);
    expect(cols.rows.map((r) => r.c).filter((c) => /retry|attempt|fail|tries/i.test(c))).toEqual([]);
  });
});

describe('queue_job: claim', () => {
  it('takes the due jobs of one queue, oldest first, and their rows are gone', async () => {
    await clearQueues();
    const ws = await createWorkspace(owner());
    const add = (queue: 'cc.verify' | 'cc.precheck', key: string, runAt: Date): Promise<string | null> => enqueueTask(worker(), queue, { workspaceId: ws, dedupeKey: key, data: { deliveryId: key, workspaceId: ws }, runAt });
    await add('cc.verify', 'late', at(30));
    await add('cc.verify', 'second', at(10));
    await add('cc.verify', 'first', at(5));
    await add('cc.verify', 'also-second', at(10));
    await add('cc.verify', 'not-due', at(120));
    await add('cc.precheck', 'other-queue', at(0));

    expect([...(await dueQueues(worker(), at(60)))].sort()).toEqual(['cc.precheck', 'cc.verify']);
    expect([...(await dueQueues(worker(), at(-1)))]).toEqual([]);

    const two = await claimTasks(worker(), QUEUE_NAMES.verify, { limit: 2, now: at(60) });
    expect(two.map((j) => j.data.deliveryId)).toEqual(['first', 'second']);
    expect(two[0]).toMatchObject({ queue: 'cc.verify', workspaceId: ws, queuedAt: at(5), data: { deliveryId: 'first', workspaceId: ws } });
    const rest = await claimTasks(worker(), QUEUE_NAMES.verify, { limit: 50, now: at(60) });
    expect(rest.map((j) => j.data.deliveryId)).toEqual(['also-second', 'late']);
    expect(await claimTasks(worker(), QUEUE_NAMES.verify, { limit: 50, now: at(60) })).toEqual([]);
    expect(await claimTasks(worker(), QUEUE_NAMES.verify, { limit: 0, now: at(60) })).toEqual([]);
    const left = await owner().selectFrom('queue_job').select(['queue', 'dedupe_key']).orderBy('id').execute();
    expect(left).toEqual([
      { queue: 'cc.verify', dedupe_key: 'not-due' },
      { queue: 'cc.precheck', dedupe_key: 'other-queue' },
    ]);
  });

  it('walks the claim index: the plan reads queue_job_claim_idx and does not sort', async () => {
    const plan = await sql<{ key: string | null; Extra: string | null }>`
      explain select id, workspace_id, payload, run_at from queue_job force index (queue_job_claim_idx)
      where queue = 'cc.verify' and run_at <= ${T0} order by run_at, id limit 3`.execute(owner());
    expect(plan.rows[0]?.key).toBe('queue_job_claim_idx');
    expect(plan.rows[0]?.Extra ?? '').not.toMatch(/filesort/i);
    const jobs = await sql<{ key: string | null; Extra: string | null }>`
      explain select delivery_id from engine_job force index (engine_job_phase_claim_idx)
      where phase = 'commit' and claimed_at is null and run_at <= ${T0} order by run_at limit 3`.execute(owner());
    expect(jobs.rows[0]?.key).toBe('engine_job_phase_claim_idx');
    expect(jobs.rows[0]?.Extra ?? '').not.toMatch(/filesort/i);
  });

  it('eight workers claiming at once: every job is claimed exactly once', async () => {
    await clearQueues();
    const wsA = await createWorkspace(owner());
    const wsB = await createWorkspace(owner());
    const keys: string[] = [];
    for (let i = 0; i < 60; i++) {
      const key = `job-${String(i).padStart(2, '0')}`;
      keys.push(key);
      await enqueueTask(worker(), QUEUE_NAMES.reconcile, { workspaceId: i % 2 ? wsA : wsB, dedupeKey: key, data: { deliveryId: key, workspaceId: i % 2 ? wsA : wsB }, runAt: at(i % 7) });
    }
    const claimer = async (): Promise<string[]> => {
      const mine: string[] = [];
      for (;;) {
        const got = await claimTasks(worker(), QUEUE_NAMES.reconcile, { limit: 3, now: at(60) });
        // SKIP LOCKED: an empty answer can mean "the others hold what is left", so look in the table.
        if (got.length === 0) {
          const left = await owner().selectFrom('queue_job').select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
          if (Number(left.n) === 0) return mine;
          continue;
        }
        for (const j of got) mine.push(j.data.deliveryId as string);
      }
    };
    const per = await Promise.all(Array.from({ length: 8 }, claimer));
    const all = per.flat();
    expect(all).toHaveLength(60);
    expect([...new Set(all)].sort()).toEqual(keys);
    // The work was really shared, not done by one worker while the others waited.
    expect(per.filter((p) => p.length > 0).length).toBeGreaterThan(1);
    expect(await owner().selectFrom('queue_job').select('id').execute()).toEqual([]);
  });

  it('a worker holding jobs in an open claim does not block a second worker, which gets the next ones at once', async () => {
    await clearQueues();
    const ws = await createWorkspace(owner());
    for (const key of ['a', 'b', 'c', 'd']) await enqueueTask(worker(), QUEUE_NAMES.precheck, { workspaceId: ws, dedupeKey: key, data: { deliveryId: key, workspaceId: ws }, runAt: T0 });
    const holding = gate();
    const release = gate();
    // The first worker's claim, stopped between its SELECT and its COMMIT.
    const first = owner().transaction().execute(async (trx) => {
      const got = await sql<{ id: number }>`
        select id from queue_job force index (queue_job_claim_idx)
        where queue = 'cc.precheck' and run_at <= ${T0} order by run_at, id limit 2 for update skip locked`.execute(trx);
      holding.open();
      await release.wait;
      return got.rows.length;
    });
    await holding.wait;
    try {
      const started = Date.now();
      const second = await claimTasks(worker(), QUEUE_NAMES.precheck, { limit: 2, now: T0 });
      const third = await claimTasks(worker(), QUEUE_NAMES.precheck, { limit: 2, now: T0 });
      expect(Date.now() - started).toBeLessThan(2000);
      expect(second.map((j) => j.data.deliveryId)).toEqual(['c', 'd']);
      // Nothing free is left, and the third worker learns that at once instead of waiting.
      expect(third).toEqual([]);
    } finally {
      release.open();
    }
    expect(await first).toBe(2);
    // The first worker let go without taking them (it rolled nothing back, it just did not delete): still there.
    expect((await claimTasks(worker(), QUEUE_NAMES.precheck, { limit: 10, now: T0 })).map((j) => j.data.deliveryId)).toEqual(['a', 'b']);
  });
});

describe('engine_job: prepare and commit jobs', () => {
  it('a queued job is its row; a claim marks it and leaves it; nobody else gets it', async () => {
    await clearQueues();
    const ws = await createWorkspace(owner());
    const ch = await channel(ws);
    const d = await delivery(ws, ch);
    expect(await queueDelivery(d, 'commit', T0, 'token-1')).toBe(true);
    // One outstanding job per delivery, and the refused insert leaves the transaction usable.
    const again = await (worker() as unknown as EKysely).transaction().execute(async (trx) => {
      const second = await enqueueDeliveryJob(fakeCore(T0), trx, d, 'commit');
      const still = await trx.selectFrom('engine_job').select('token').where('workspace_id', '=', ws).where('delivery_id', '=', d.id).executeTakeFirstOrThrow();
      return { second, token: still.token };
    });
    expect(again).toEqual({ second: false, token: 'token-1' });

    const before = await owner().selectFrom('engine_job').selectAll().where('delivery_id', '=', d.id).executeTakeFirstOrThrow();
    expect(before).toMatchObject({ phase: 'commit', enqueued_at: T0, run_at: T0, claimed_at: null, claimed_by: null, stale_at: at(2 * 3 * 3600) });

    // Not before it is due, and not as a prepare job.
    expect(await claimDeliveryJobs(worker(), { phase: 'commit', limit: 5, now: at(-1), workerId: 'w1' })).toEqual([]);
    expect(await claimDeliveryJobs(worker(), { phase: 'prepare', limit: 5, now: at(5), workerId: 'w1' })).toEqual([]);
    const got = await claimDeliveryJobs(worker(), { phase: 'commit', limit: 5, now: at(5), workerId: 'w1' });
    expect(got).toEqual([{ queue: 'cc.commit', data: { deliveryId: d.id, token: 'token-1', workspaceId: ws }, workspaceId: ws, channelId: ch, queuedAt: T0, id: d.id }]);
    expect(await claimDeliveryJobs(worker(), { phase: 'commit', limit: 5, now: at(6), workerId: 'w2' })).toEqual([]);
    const after = await owner().selectFrom('engine_job').selectAll().where('delivery_id', '=', d.id).executeTakeFirstOrThrow();
    // The row stays (the commit caps count it) and its lease is untouched.
    expect(after).toMatchObject({ claimed_at: at(5), claimed_by: 'w1', stale_at: before.stale_at, token: 'token-1', enqueued_at: T0 });
  });

  it('retries are off: a claimed job comes back only when the sweeper resends it, with the same token', async () => {
    await clearQueues();
    const ws = await createWorkspace(owner());
    const ch = await channel(ws);
    const d = await delivery(ws, ch);
    await queueDelivery(d, 'prepare', T0, 'tok');
    const [job] = await claimDeliveryJobs(worker(), { phase: 'prepare', limit: 1, now: T0, workerId: newWorkerId('tick') });
    expect(job?.data.token).toBe('tok');
    // The worker dies here. However long anyone waits, no claim returns the job by itself.
    expect(await claimDeliveryJobs(worker(), { phase: 'prepare', limit: 5, now: at(10 * 24 * 3600), workerId: 'w2' })).toEqual([]);
    expect([...(await dueQueues(worker(), at(10 * 24 * 3600)))]).toEqual([]);

    // The sweeper's resend (engine.md §13.5) is what brings it back.
    const edb = worker() as unknown as EKysely;
    await edb.transaction().execute((trx) => resendDeliveryJob(fakeCore(at(7300)), trx, { delivery_id: d.id, workspace_id: ws, channel_id: ch, phase: 'prepare', token: 'tok' }));
    const row = await owner().selectFrom('engine_job').selectAll().where('delivery_id', '=', d.id).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ claimed_at: null, claimed_by: null, token: 'tok', enqueued_at: at(7300), run_at: at(7300), stale_at: at(7300 + 2 * 3600) });
    const [second] = await claimDeliveryJobs(worker(), { phase: 'prepare', limit: 5, now: at(7300), workerId: 'w2' });
    expect(second?.data).toEqual({ deliveryId: d.id, token: 'tok', workspaceId: ws });

    // A resend with another token, or for another workspace, changes nothing.
    const other = await createWorkspace(owner());
    await edb.transaction().execute((trx) => resendDeliveryJob(fakeCore(at(9000)), trx, { delivery_id: d.id, workspace_id: ws, channel_id: ch, phase: 'prepare', token: 'stale-token' }));
    await edb.transaction().execute((trx) => resendDeliveryJob(fakeCore(at(9000)), trx, { delivery_id: d.id, workspace_id: other, channel_id: ch, phase: 'prepare', token: 'tok' }));
    expect((await owner().selectFrom('engine_job').select('claimed_by').where('delivery_id', '=', d.id).executeTakeFirstOrThrow()).claimed_by).toBe('w2');

    // The handler ends the job: only the holder of the token, only in its workspace.
    await edb.transaction().execute((trx) => finishDeliveryJob(trx, ws, d.id, 'someone-else'));
    await edb.transaction().execute((trx) => finishDeliveryJob(trx, other, d.id, 'tok'));
    expect(await owner().selectFrom('engine_job').select('delivery_id').where('delivery_id', '=', d.id).execute()).toHaveLength(1);
    await edb.transaction().execute((trx) => finishDeliveryJob(trx, ws, d.id, 'tok'));
    expect(await owner().selectFrom('engine_job').select('delivery_id').where('delivery_id', '=', d.id).execute()).toEqual([]);
    // Without a token (a caller that never had one) the delivery's job is ended whatever its token.
    await queueDelivery(d, 'commit', T0);
    await edb.transaction().execute((trx) => finishDeliveryJob(trx, ws, d.id, undefined));
    expect(await owner().selectFrom('engine_job').select('delivery_id').where('delivery_id', '=', d.id).execute()).toEqual([]);
  });

  it('claims oldest first, leaves busy channels alone, and can take one job per channel', async () => {
    await clearQueues();
    const ws = await createWorkspace(owner());
    const chA = await channel(ws);
    const chB = await channel(ws);
    const chC = await channel(ws);
    const a1 = await delivery(ws, chA);
    const a2 = await delivery(ws, chA);
    const b1 = await delivery(ws, chB);
    const c1 = await delivery(ws, chC);
    await queueDelivery(a1, 'commit', at(1));
    await queueDelivery(a2, 'commit', at(2));
    await queueDelivery(b1, 'commit', at(3));
    await queueDelivery(c1, 'commit', at(4));

    const one = await claimDeliveryJobs(worker(), { phase: 'commit', limit: 4, now: at(60), workerId: 'w', onePerChannel: true, excludeChannelIds: [chB] });
    expect(one.map((j) => j.id)).toEqual([a1.id, c1.id]);
    // a2 was read and let go again: it is free, and so is the job of the busy channel.
    const free = await owner().selectFrom('engine_job').select('delivery_id').where('claimed_at', 'is', null).orderBy('run_at').execute();
    expect(free.map((r) => r.delivery_id)).toEqual([a2.id, b1.id]);
    const rest = await claimJobs(worker(), QUEUE_NAMES.commit, { limit: 10, now: at(60), workerId: 'w' });
    expect(rest.map((j) => j.id)).toEqual([a2.id, b1.id]);
  });

  it('six workers claiming at once: every delivery job is claimed exactly once, by one worker', async () => {
    await clearQueues();
    const wsA = await createWorkspace(owner());
    const wsB = await createWorkspace(owner());
    const ids: string[] = [];
    for (const ws of [wsA, wsB]) {
      const ch1 = await channel(ws);
      const ch2 = await channel(ws);
      for (let i = 0; i < 12; i++) {
        const d = await delivery(ws, i % 2 ? ch1 : ch2);
        await queueDelivery(d, i % 3 === 0 ? 'prepare' : 'commit', at(i));
        ids.push(d.id);
      }
    }
    const claimer = async (n: number): Promise<string[]> => {
      const mine: string[] = [];
      for (;;) {
        const got = [
          ...(await claimDeliveryJobs(worker(), { phase: 'commit', limit: 2, now: at(60), workerId: `w${n}` })),
          ...(await claimDeliveryJobs(worker(), { phase: 'prepare', limit: 2, now: at(60), workerId: `w${n}` })),
        ];
        if (got.length === 0) {
          const left = await owner().selectFrom('engine_job').select((eb) => eb.fn.countAll<number>().as('n')).where('claimed_at', 'is', null).executeTakeFirstOrThrow();
          if (Number(left.n) === 0) return mine;
          continue;
        }
        for (const j of got) mine.push(j.id);
      }
    };
    const per = await Promise.all(Array.from({ length: 6 }, (_, n) => claimer(n)));
    const all = per.flat();
    expect(all).toHaveLength(ids.length);
    expect([...new Set(all)].sort()).toEqual([...ids].sort());
    expect(per.filter((p) => p.length > 0).length).toBeGreaterThan(1);
    // What each worker believes it holds is what the rows say.
    const rows = await owner().selectFrom('engine_job').select(['delivery_id', 'claimed_by']).execute();
    const held = new Map(rows.map((r) => [r.delivery_id, r.claimed_by]));
    per.forEach((mine, n) => {
      for (const id of mine) expect(held.get(id)).toBe(`w${n}`);
    });
  });

  it('a worker in the middle of a claim does not block a second worker, also across phases', async () => {
    await clearQueues();
    const ws = await createWorkspace(owner());
    const ch = await channel(ws);
    const p1 = await delivery(ws, ch);
    const c1 = await delivery(ws, ch);
    const c2 = await delivery(ws, ch);
    await queueDelivery(p1, 'prepare', at(1));
    await queueDelivery(c1, 'commit', at(2));
    await queueDelivery(c2, 'commit', at(3));
    const holding = gate();
    const release = gate();
    // Worker one: has locked the prepare job and the first commit job, and has not committed yet.
    const first = owner().transaction().execute(async (trx) => {
      const got = await sql<{ delivery_id: string }>`
        select delivery_id from engine_job force index (engine_job_claim_idx)
        where claimed_at is null and run_at <= ${at(60)} order by run_at limit 2 for update skip locked`.execute(trx);
      holding.open();
      await release.wait;
      return got.rows.map((r) => r.delivery_id);
    });
    await holding.wait;
    try {
      const started = Date.now();
      const second = await claimDeliveryJobs(worker(), { phase: 'commit', limit: 5, now: at(60), workerId: 'w2' });
      const none = await claimDeliveryJobs(worker(), { phase: 'prepare', limit: 5, now: at(60), workerId: 'w2' });
      expect(Date.now() - started).toBeLessThan(2000);
      expect(second.map((j) => j.id)).toEqual([c2.id]);
      expect(none).toEqual([]);
    } finally {
      release.open();
    }
    expect(await first).toEqual([p1.id, c1.id]);
  });

  it('a prepare claim that is still open hides no commit job: a claim passes rows of its own phase only', async () => {
    await clearQueues();
    const ws = await createWorkspace(owner());
    const commits: string[] = [];
    // Five commit jobs that are older than the one prepare job: a prepare claim that reads free
    // rows in run_at order, whatever their phase, passes all five before it finds its own.
    for (let i = 0; i < 5; i++) {
      const d = await delivery(ws, await channel(ws));
      await queueDelivery(d, 'commit', at(i));
      commits.push(d.id);
    }
    const p = await delivery(ws, await channel(ws));
    await queueDelivery(p, 'prepare', at(10));

    const claimWhileOpen = async (index: string): Promise<{ prepare: string[]; commit: string[] }> => {
      const holding = gate();
      const release = gate();
      const first = owner().transaction().execute(async (trx) => {
        const got = await sql<{ delivery_id: string }>`
          select delivery_id from engine_job force index (${sql.raw(index)})
          where phase = 'prepare' and claimed_at is null and run_at <= ${at(60)} order by run_at limit 1 for update skip locked`.execute(trx);
        holding.open();
        await release.wait;
        return got.rows.map((r) => r.delivery_id);
      });
      await holding.wait;
      try {
        const second = await owner().transaction().execute(async (trx) => {
          const got = await sql<{ delivery_id: string }>`
            select delivery_id from engine_job force index (${sql.raw(index)})
            where phase = 'commit' and claimed_at is null and run_at <= ${at(60)} order by run_at limit 5 for update skip locked`.execute(trx);
          return got.rows.map((r) => r.delivery_id);
        });
        return { prepare: [], commit: second };
      } finally {
        release.open();
        await first;
      }
    };
    // The fact the repair rests on: through (claimed_at, run_at) the open prepare claim keeps
    // every commit row it passed locked, and the commit claim finds nothing although five are due.
    expect((await claimWhileOpen('engine_job_claim_idx')).commit).toEqual([]);
    // Through (phase, claimed_at, run_at) it finds all five.
    expect((await claimWhileOpen('engine_job_phase_claim_idx')).commit.sort()).toEqual([...commits].sort());

    // And the real claim, next to a prepare claim held open on the index it uses.
    const holding = gate();
    const release = gate();
    const first = owner().transaction().execute(async (trx) => {
      await sql`
        select delivery_id from engine_job force index (engine_job_phase_claim_idx)
        where phase = 'prepare' and claimed_at is null and run_at <= ${at(60)} order by run_at limit 1 for update skip locked`.execute(trx);
      holding.open();
      await release.wait;
    });
    await holding.wait;
    try {
      const got = await claimDeliveryJobs(worker(), { phase: 'commit', limit: 5, now: at(60), workerId: 'w2' });
      expect(got.map((j) => j.id).sort()).toEqual([...commits].sort());
    } finally {
      release.open();
      await first;
    }
  });
});

describe('QueueWorker', () => {
  interface Ran {
    queue: QueueName;
    id: string;
  }

  it('runs what is due once and returns: every job once, within the concurrency, one commit per channel at a time', async () => {
    await clearQueues();
    const ws = await createWorkspace(owner());
    const chA = await channel(ws);
    const chB = await channel(ws);
    const commits: string[] = [];
    for (let i = 0; i < 6; i++) {
      const d = await delivery(ws, i % 2 ? chA : chB);
      await queueDelivery(d, 'commit', at(i));
      commits.push(d.id);
    }
    for (let i = 0; i < 7; i++) await enqueueTask(worker(), QUEUE_NAMES.verify, { workspaceId: ws, dedupeKey: `v${i}`, data: { deliveryId: `v${i}`, workspaceId: ws }, runAt: at(i) });
    await enqueueTask(worker(), QUEUE_NAMES.verify, { workspaceId: ws, dedupeKey: 'future', data: { deliveryId: 'future', workspaceId: ws }, runAt: at(3600) });

    const ran: Ran[] = [];
    const running = new Map<string, number>();
    const peak = new Map<string, number>();
    const enter = (k: string): void => {
      running.set(k, (running.get(k) ?? 0) + 1);
      peak.set(k, Math.max(peak.get(k) ?? 0, running.get(k) ?? 0));
    };
    const failures: string[] = [];
    const settled: string[] = [];
    const edb = worker() as unknown as EKysely;
    const w = new QueueWorker({
      db: worker(),
      queues: [QUEUE_NAMES.commit, QUEUE_NAMES.verify],
      concurrency: { 'cc.commit': 4, 'cc.verify': 2 },
      now: () => at(60),
      pollMs: 50,
      handler: async (queue, data, job) => {
        ran.push({ queue, id: job.id });
        enter(queue);
        if (job.channelId) enter(`${queue}:${job.channelId}`);
        await sleep(30);
        running.set(queue, (running.get(queue) ?? 1) - 1);
        if (job.channelId) running.set(`${queue}:${job.channelId}`, (running.get(`${queue}:${job.channelId}`) ?? 1) - 1);
        if (data.deliveryId === 'v3') throw new Error('handler failed');
        // A commit handler ends its job by deleting the row.
        if (queue === QUEUE_NAMES.commit) await edb.transaction().execute((trx) => finishDeliveryJob(trx, data.workspaceId as string, data.deliveryId as string, data.token));
      },
      onError: (_err, job) => failures.push(job.id),
      onSettled: (job) => settled.push(job.id),
    });
    const summary = await w.runUntil(Date.now() + 30_000);
    expect(summary).toEqual({ started: 13, failed: 1, stoppedBy: 'idle', stillRunning: 0 });
    expect(w.inFlight).toBe(0);
    expect(ran.filter((r) => r.queue === 'cc.commit').map((r) => r.id).sort()).toEqual([...commits].sort());
    expect(ran.filter((r) => r.queue === 'cc.verify')).toHaveLength(7);
    expect(new Set(ran.map((r) => `${r.queue}:${r.id}`)).size).toBe(13);
    expect(settled).toHaveLength(13);
    expect(failures).toHaveLength(1);
    // Within the limits: 2 verify jobs at once; one commit per channel, so 2 commits at once here.
    expect(peak.get('cc.verify')).toBe(2);
    expect(peak.get(`cc.commit:${chA}`)).toBe(1);
    expect(peak.get(`cc.commit:${chB}`)).toBe(1);
    expect(peak.get('cc.commit')).toBe(2);
    // The failed job was not handed out again (retries off); the job that is not due is still waiting.
    expect((await owner().selectFrom('queue_job').select('dedupe_key').execute()).map((r) => r.dedupe_key)).toEqual(['future']);
    expect(await owner().selectFrom('engine_job').select('delivery_id').execute()).toEqual([]);
    // A second run finds nothing to do and says so at once.
    expect(await w.runUntil(Date.now() + 30_000)).toEqual({ started: 0, failed: 0, stoppedBy: 'idle', stillRunning: 0 });
  });

  it('claims nothing after the deadline, waits for the job that is running, and leaves the rest queued', async () => {
    await clearQueues();
    const ws = await createWorkspace(owner());
    for (let i = 0; i < 5; i++) await enqueueTask(worker(), QUEUE_NAMES.media, { workspaceId: ws, dedupeKey: `rendition:${i}`, data: { workspaceId: ws, renditionId: `r${i}` }, runAt: T0 });
    const done: string[] = [];
    const w = new QueueWorker<{ workspaceId: string; renditionId: string }>({
      db: worker(),
      queues: [QUEUE_NAMES.media],
      now: () => T0,
      pollMs: 50,
      handler: async (_queue, data) => {
        await sleep(1500);
        done.push(data.renditionId);
      },
    });
    const started = Date.now();
    const summary = await w.runUntil(started + 2000);
    // One at a time, 1.5 s each: the second was claimed before the deadline and is finished.
    // (The first claim has 500 ms to happen, which a busy database server needs.)
    expect(summary).toEqual({ started: 2, failed: 0, stoppedBy: 'deadline', stillRunning: 0 });
    expect(done).toEqual(['r0', 'r1']);
    expect(Date.now() - started).toBeGreaterThanOrEqual(2990);
    const left = await owner().selectFrom('queue_job').select('dedupe_key').orderBy('id').execute();
    expect(left.map((r) => r.dedupe_key)).toEqual(['rendition:2', 'rendition:3', 'rendition:4']);

    // With a grace period it returns while a handler still runs, and says so.
    const short = await w.runUntil(Date.now() + 1000, { graceMs: 50 });
    expect(short).toMatchObject({ started: 1, stoppedBy: 'deadline', stillRunning: 1 });
    await until(() => done.length > 2);
    await sleep(50);
    expect(done).toEqual(['r0', 'r1', 'r2']);
    expect(w.inFlight).toBe(0);
  });

  it('does not stop as idle while a job is due and another worker holds its row for a moment', async () => {
    await clearQueues();
    const ws = await createWorkspace(owner());
    const d = await delivery(ws, await channel(ws));
    await queueDelivery(d, 'commit', T0);
    const ran: string[] = [];
    const w = new QueueWorker({
      db: worker(),
      queues: [QUEUE_NAMES.commit],
      now: () => at(60),
      pollMs: 50,
      handler: async (_queue, data) => {
        ran.push(data.deliveryId as string);
        await owner().deleteFrom('engine_job').where('delivery_id', '=', data.deliveryId as string).execute();
      },
    });
    // Another worker's claim transaction holds the row for 600 ms and then lets it go unclaimed.
    const holding = gate();
    const other = owner().transaction().execute(async (trx) => {
      await sql`select delivery_id from engine_job where delivery_id = ${d.id} for update`.execute(trx);
      holding.open();
      await sleep(600);
    });
    await holding.wait;
    const summary = await w.runUntil(Date.now() + 20_000);
    await other;
    // It waited for the row instead of returning { started: 0, stoppedBy: 'idle' } with the job due.
    expect(summary).toEqual({ started: 1, failed: 0, stoppedBy: 'idle', stillRunning: 0 });
    expect(ran).toEqual([d.id]);
  });

  it('two workers (two processes) on the same queues: each job is run by exactly one of them', async () => {
    await clearQueues();
    const ws = await createWorkspace(owner());
    const ch = [await channel(ws), await channel(ws), await channel(ws)];
    const expected: string[] = [];
    for (let i = 0; i < 12; i++) {
      const d = await delivery(ws, ch[i % 3] as string);
      await queueDelivery(d, 'prepare', at(i));
      expected.push(`cc.prepare:${d.id}`);
    }
    for (let i = 0; i < 20; i++) {
      await enqueueTask(worker(), QUEUE_NAMES.reconcile, { workspaceId: ws, dedupeKey: `t${i}`, data: { deliveryId: `t${i}`, workspaceId: ws }, runAt: at(i) });
      expected.push(`cc.reconcile:t${i}`);
    }
    const edb = worker() as unknown as EKysely;
    const ran: string[][] = [[], []];
    const make = (n: number): QueueWorker =>
      new QueueWorker({
        db: worker(),
        queues: [QUEUE_NAMES.prepare, QUEUE_NAMES.reconcile],
        concurrency: { 'cc.prepare': 2, 'cc.reconcile': 2 },
        now: () => at(60),
        pollMs: 20,
        workerId: `proc${n}`,
        handler: async (queue, data: EngineJobData) => {
          (ran[n] as string[]).push(`${queue}:${data.deliveryId}`);
          await sleep(10);
          if (queue === QUEUE_NAMES.prepare) await edb.transaction().execute((trx) => finishDeliveryJob(trx, data.workspaceId as string, data.deliveryId as string, data.token));
        },
      });
    const [a, b] = await Promise.all([make(0).runUntil(Date.now() + 30_000), make(1).runUntil(Date.now() + 30_000)]);
    const all = ran.flat();
    expect(all).toHaveLength(expected.length);
    expect([...all].sort()).toEqual([...expected].sort());
    expect((a?.started ?? 0) + (b?.started ?? 0)).toBe(expected.length);
    expect(ran[0]?.length).toBeGreaterThan(0);
    expect(ran[1]?.length).toBeGreaterThan(0);
  });

  it('as a loop: start() picks up jobs that arrive later, poke() shortcuts the poll, stop() waits for the running job', async () => {
    await clearQueues();
    const ws = await createWorkspace(owner());
    const seen: string[] = [];
    const finished: string[] = [];
    const claimErrors: unknown[] = [];
    const w = new QueueWorker({
      db: worker(),
      queues: [QUEUE_NAMES.refresh],
      now: () => T0,
      pollMs: 60_000, // only a poke can make it look
      handler: async (_q, data: EngineJobData) => {
        seen.push(data.credentialId as string);
        await sleep(200);
        finished.push(data.credentialId as string);
      },
      onClaimError: (err) => claimErrors.push(err),
    });
    w.start();
    expect(w.started).toBe(true);
    await sleep(100);
    await enqueueTask(worker(), QUEUE_NAMES.refresh, { workspaceId: ws, dedupeKey: 'c1', data: { credentialId: 'c1', workspaceId: ws }, runAt: T0 });
    await sleep(150);
    expect(seen).toEqual([]); // the poll is a minute away
    w.poke();
    await until(() => seen.length > 0); // far less than the minute to the next poll
    expect(seen).toEqual(['c1']);
    // A second job queued while the first runs is taken as soon as the first ends (no poke needed).
    await enqueueTask(worker(), QUEUE_NAMES.refresh, { workspaceId: ws, dedupeKey: 'c2', data: { credentialId: 'c2', workspaceId: ws }, runAt: T0 });
    await until(() => seen.length > 1);
    expect(seen).toEqual(['c1', 'c2']);
    const summary = await w.stop();
    expect(finished).toEqual(['c1', 'c2']);
    expect(summary).toEqual({ started: 2, failed: 0, stoppedBy: 'signal', stillRunning: 0 });
    expect(w.started).toBe(false);
    expect(claimErrors).toEqual([]);
    // Stopped: a job queued now stays queued.
    await enqueueTask(worker(), QUEUE_NAMES.refresh, { workspaceId: ws, dedupeKey: 'c3', data: { credentialId: 'c3', workspaceId: ws }, runAt: T0 });
    w.poke();
    await sleep(100);
    expect(seen).toEqual(['c1', 'c2']);
    expect(await w.stop()).toBeNull();
  });

  it('a claim that fails is reported and tried again; a throwing callback does not stop the worker', async () => {
    await clearQueues();
    const ws = await createWorkspace(owner());
    await enqueueTask(worker(), QUEUE_NAMES.verify, { workspaceId: ws, dedupeKey: 'k', data: { deliveryId: 'k', workspaceId: ws }, runAt: T0 });
    let calls = 0;
    const flaky = new Proxy(worker(), {
      get(target, prop) {
        // The first statement of the worker (its "what is due" read) fails once.
        if (prop === 'getExecutor' && calls++ === 0) throw new Error('database is away');
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function' ? (value.bind(target) as unknown) : value;
      },
    });
    const errors: string[] = [];
    const ran: string[] = [];
    const w = new QueueWorker({
      db: flaky,
      queues: [QUEUE_NAMES.verify],
      now: () => T0,
      pollMs: 30,
      handler: async (_q, data: EngineJobData) => {
        ran.push(data.deliveryId as string);
      },
      onClaimError: (err) => {
        errors.push((err as Error).message);
        throw new Error('the reporter is broken too');
      },
      onSettled: () => {
        throw new Error('so is this one');
      },
    });
    const summary = await w.runUntil(Date.now() + 5000, { untilIdle: false });
    expect(errors).toEqual(['database is away']);
    expect(ran).toEqual(['k']);
    expect(summary).toMatchObject({ started: 1, failed: 0, stoppedBy: 'deadline' });
  });
});

describe('wake-ups (engine_wake)', () => {
  it('a request is seen when its transaction commits, without making the consumer wait, and only once', async () => {
    await clearQueues();
    expect(await consumeWakes(worker())).toBe(0);
    const inserted = gate();
    const commit = gate();
    const asking = worker().transaction().execute(async (trx) => {
      await requestWake(trx);
      inserted.open();
      await commit.wait;
    });
    await inserted.wait;
    const started = Date.now();
    expect(await consumeWakes(worker())).toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
    // Another request, already committed, is taken although an older one is still open.
    await requestWake(worker());
    expect(await consumeWakes(worker())).toBe(1);
    commit.open();
    await asking;
    expect(await consumeWakes(worker())).toBe(1);
    expect(await consumeWakes(worker())).toBe(0);
    expect(await owner().selectFrom('engine_wake').select('id').execute()).toEqual([]);
  });

  it('a request in a transaction that rolls back wakes nobody, and many consumers share the rows without waiting', async () => {
    await clearQueues();
    const gone = new Error('rolled back');
    await expect(
      worker().transaction().execute(async (trx) => {
        await requestWake(trx);
        throw gone;
      }),
    ).rejects.toBe(gone);
    expect(await consumeWakes(worker())).toBe(0);
    for (let i = 0; i < 25; i++) await requestWake(worker());
    const taken = await Promise.all(Array.from({ length: 5 }, () => consumeWakes(worker())));
    const again = await consumeWakes(worker());
    expect(taken.reduce((a, b) => a + b, 0) + again).toBe(25);
    expect(await owner().selectFrom('engine_wake').select('id').execute()).toEqual([]);
  });
});

describe('claimed jobs keep their shape', () => {
  it('claimJobs returns the same job shape for both tables, typed by the caller', async () => {
    await clearQueues();
    const ws = await createWorkspace(owner());
    await enqueueTask(worker(), QUEUE_NAMES.media, { workspaceId: ws, dedupeKey: 'rendition:x', data: { workspaceId: ws, renditionId: 'x' }, runAt: T0 });
    const jobs: ClaimedJob<{ workspaceId: string; renditionId: string }>[] = await claimJobs(worker(), QUEUE_NAMES.media, { limit: 1, now: T0, workerId: 'w' });
    expect(jobs).toEqual([{ queue: 'cc.media', data: { workspaceId: ws, renditionId: 'x' }, workspaceId: ws, queuedAt: T0, id: expect.stringMatching(/^\d+$/) as string }]);
    expect(newWorkerId('media')).toMatch(/^media:\d+:[0-9a-f]{8}$/);
    expect(() => newWorkerId('Not A Lane')).toThrow();
  });
});
