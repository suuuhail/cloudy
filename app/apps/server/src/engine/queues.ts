/**
 * The job queue (engine.md §6): two tables, no library.
 *
 * - **Prepare and commit jobs are the `engine_job` rows.** A worker claims a row by setting
 *   `claimed_at` / `claimed_by`; the handler ends the job by deleting the row (`finishDeliveryJob`).
 *   A worker that dies leaves the row claimed, and the sweeper frees it when `stale_at` passes
 *   (or at start), exactly as it re-sent the job before.
 * - **Every other job is a `queue_job` row** (reconcile, verify, precheck, refresh, media): a
 *   hand-off from the code that decided the work is due to the worker that runs it. Taking a row
 *   deletes it in the same transaction, so a row is run at most once.
 * - **Queue retries are off** in the strictest sense: neither table has a retry counter, and
 *   nothing here ever hands a job out twice. Lost work comes back only through the engine's own
 *   leases (`engine_job.stale_at`, `engine_timer.run_at`, `credential.refresh_after`).
 * - Jobs carry ids only, never secrets (I9).
 * - Claims use `SELECT ... FOR UPDATE SKIP LOCKED` through an index in the order they sort by, so
 *   any number of processes may claim at once: each job goes to exactly one of them, and nobody
 *   waits for anybody.
 * - Nothing here needs a long-lived process. `QueueWorker.runUntil(deadline)` runs what is due and
 *   returns (a cron program); `start()` / `stop()` is the same loop without an end.
 */
import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { isDuplicateKey } from '../db/errors';
import { acrossWorkspaces, retryOnDeadlock, toJson, type DB, type Queryable } from '../db/index';
import type { EngineJobPhase, QueueJobQueue } from '../db/types';
import type { EngineJobData } from './jobs';

export const QUEUE_NAMES = {
  prepare: 'cc.prepare',
  commit: 'cc.commit',
  reconcile: 'cc.reconcile',
  verify: 'cc.verify',
  refresh: 'cc.refresh',
  precheck: 'cc.precheck',
  media: 'cc.media',
  /** Taking back a post the platform holds for its time (engine.md §13.3, ADR 0014). */
  takeBack: 'cc.take_back',
} as const;
export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];
/** Queues whose jobs are `engine_job` rows. */
export type DeliveryQueueName = typeof QUEUE_NAMES.prepare | typeof QUEUE_NAMES.commit;
/** Queues whose jobs are `queue_job` rows. */
export type TaskQueueName = Exclude<QueueName, DeliveryQueueName>;

/** Every queue the engine itself works (media has its own worker). */
export const ENGINE_QUEUE_NAMES: readonly QueueName[] = [
  QUEUE_NAMES.prepare,
  QUEUE_NAMES.commit,
  QUEUE_NAMES.reconcile,
  QUEUE_NAMES.verify,
  QUEUE_NAMES.precheck,
  QUEUE_NAMES.refresh,
  QUEUE_NAMES.takeBack,
];

export interface QueueDefinition {
  /** Always 0: the engine owns every retry decision (engine.md §6). */
  readonly retryLimit: 0;
  /**
   * The longest a job of this queue may run, in seconds. It must exceed the longest operation
   * deadline the job runs (engine.md §6). For prepare and commit the sweeper frees a claimed job
   * after twice this time; the media worker aborts a conversion after it.
   */
  readonly expireInSeconds: number;
}

export const QUEUE_DEFINITIONS: Readonly<Record<QueueName, QueueDefinition>> = {
  'cc.prepare': { retryLimit: 0, expireInSeconds: 60 * 60 },
  // Commit jobs also run native-scheduling commits (engine.md §5), which may upload large videos.
  'cc.commit': { retryLimit: 0, expireInSeconds: 3 * 60 * 60 },
  // A native-key reconcile resends the commit with the commit deadline, so its jobs get the commit
  // job's time (reads finish in seconds; it only matters for a resend).
  'cc.reconcile': { retryLimit: 0, expireInSeconds: 3 * 60 * 60 },
  'cc.verify': { retryLimit: 0, expireInSeconds: 10 * 60 },
  'cc.refresh': { retryLimit: 0, expireInSeconds: 10 * 60 },
  'cc.precheck': { retryLimit: 0, expireInSeconds: 10 * 60 },
  'cc.media': { retryLimit: 0, expireInSeconds: 4 * 60 * 60 },
  // Two reads and a delete, each with its own deadline (platforms/youtube.md §3.1).
  'cc.take_back': { retryLimit: 0, expireInSeconds: 10 * 60 },
};

/** Dedupe key for delivery-phase jobs (engine.md §6). */
export function deliveryJobKey(deliveryId: string, phase: 'prepare' | 'commit' | 'reconcile' | 'verify' | 'precheck' | 'take_back'): string {
  return `delivery:${deliveryId}:${phase}`;
}

export function isDeliveryQueue(queue: string): queue is DeliveryQueueName {
  return queue === QUEUE_NAMES.prepare || queue === QUEUE_NAMES.commit;
}

export function isTaskQueue(queue: string): queue is TaskQueueName {
  return (
    queue === QUEUE_NAMES.reconcile ||
    queue === QUEUE_NAMES.verify ||
    queue === QUEUE_NAMES.precheck ||
    queue === QUEUE_NAMES.refresh ||
    queue === QUEUE_NAMES.media ||
    queue === QUEUE_NAMES.takeBack
  );
}

const PHASE_OF: Readonly<Record<DeliveryQueueName, EngineJobPhase>> = { 'cc.prepare': 'prepare', 'cc.commit': 'commit' };
const QUEUE_OF_PHASE: Readonly<Record<EngineJobPhase, DeliveryQueueName>> = { prepare: 'cc.prepare', commit: 'cc.commit' };

/** Longest `queue_job.dedupe_key` (the column is VARCHAR(128)). */
export const DEDUPE_KEY_MAX = 128;
/** Longest `engine_job.claimed_by` (the column is VARCHAR(64)). */
const WORKER_ID_MAX = 64;
/** Most jobs one claim takes. */
export const CLAIM_LIMIT_MAX = 100;

/**
 * A name for one worker: `<lane>:<process id>:<8 random hex>`. It is written to
 * `engine_job.claimed_by`, so a sweep can tell which lane (and which process) holds a job.
 */
export function newWorkerId(lane = 'engine'): string {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(lane)) throw new Error('newWorkerId: the lane is a short lower-case name');
  return `${lane}:${process.pid}:${randomUUID().slice(0, 8)}`;
}

// ------------------------------------------------------------------------------------------------
// Enqueue
// ------------------------------------------------------------------------------------------------

export interface NewTask {
  workspaceId: string;
  /** At most one waiting job per (workspace, queue, key). Built from ids; at most 128 characters. */
  dedupeKey: string;
  /** Ids only: every value is a string. Never a secret (I9). */
  data: object;
  /** When the job may first be taken (the caller's clock; the engine passes `core.now()`). */
  runAt: Date;
}

/**
 * Inserts a job row on `db`: pass the transaction that makes the state change, and both commit
 * together. Returns the new row's id, or null when a job with this key is already waiting.
 *
 * Prepare and commit jobs are not sent here: they are `engine_job` rows (`enqueueDeliveryJob`).
 */
export async function enqueueTask(db: Queryable, queue: TaskQueueName, task: NewTask): Promise<string | null> {
  if (!isTaskQueue(queue)) throw new Error(`enqueueTask: ${String(queue)} is not a queue_job queue (prepare and commit jobs are engine_job rows)`);
  const key = task.dedupeKey;
  if (key === '' || key !== key.trim() || key.length > DEDUPE_KEY_MAX) throw new Error('enqueueTask: the dedupe key is 1 to 128 characters with no space at either end');
  const payload: Record<string, string> = {};
  for (const [name, value] of Object.entries(task.data)) {
    if (value === undefined) continue;
    if (typeof value !== 'string') throw new Error(`enqueueTask: job data holds ids only, and "${name}" is not a string`);
    payload[name] = value;
  }
  try {
    const row = await db
      .insertInto('queue_job')
      .values({ workspace_id: task.workspaceId, queue, dedupe_key: key, payload: toJson(payload), run_at: task.runAt })
      .returning('id')
      .executeTakeFirstOrThrow();
    return String(row.id);
  } catch (err) {
    // The only unique key a new row can collide on is (workspace_id, queue, dedupe_key). On
    // MariaDB a refused statement does not end the transaction, so the caller's goes on.
    if (isDuplicateKey(err)) return null;
    throw err;
  }
}

// ------------------------------------------------------------------------------------------------
// Claim
// ------------------------------------------------------------------------------------------------

/** A job this worker now holds. Nobody else will get it. */
export interface ClaimedJob<D extends object = EngineJobData> {
  queue: QueueName;
  /** The job's payload. For prepare and commit: `{ deliveryId, token, workspaceId }`. */
  data: D;
  workspaceId: string;
  /** Prepare and commit only: the delivery's channel. */
  channelId?: string;
  /** When the job became due (its `run_at`). */
  queuedAt: Date;
  /** `queue_job.id`, or the delivery id for prepare and commit. */
  id: string;
}

export interface ClaimOptions {
  /** How many jobs to take at most (1 to 100). */
  limit: number;
  /** Jobs with `run_at <= now` are due (the engine passes `core.now()`). */
  now: Date;
}

export interface ClaimDeliveryOptions extends ClaimOptions {
  phase: EngineJobPhase;
  /** Written to `claimed_by` (`newWorkerId()`). */
  workerId: string;
  /** Leave jobs of these channels alone (they have a job of this phase running in this process). */
  excludeChannelIds?: readonly string[];
  /** Take at most one job per channel in this claim. */
  onePerChannel?: boolean;
}

function claimLimit(limit: number): number {
  return Number.isFinite(limit) ? Math.min(CLAIM_LIMIT_MAX, Math.max(0, Math.floor(limit))) : 0;
}

/**
 * Takes up to `limit` due jobs of one `queue_job` queue, oldest first, and deletes their rows in
 * the same transaction: from here on the jobs exist only in the caller's memory. If the caller
 * dies, they are gone (queue retries are off) and the engine's leases bring the work back.
 *
 * Safe with any number of concurrent callers: rows another transaction holds are skipped, not
 * waited for.
 */
export async function claimTasks<D extends object = EngineJobData>(db: Kysely<DB>, queue: TaskQueueName, o: ClaimOptions): Promise<ClaimedJob<D>[]> {
  if (!isTaskQueue(queue)) throw new Error(`claimTasks: ${String(queue)} is not a queue_job queue`);
  const limit = claimLimit(o.limit);
  if (limit === 0) return [];
  return retryOnDeadlock(db, async (trx) => {
    // The index is (queue, run_at, id): the scan walks it in the order asked for, so it stops
    // after `limit` free rows and locks only those.
    const found = await acrossWorkspaces({ reason: 'job queue: a worker takes the due jobs of every workspace', tables: ['queue_job'] }, () =>
      sql<{ id: number; workspace_id: string; payload: unknown; run_at: Date }>`
        select id, workspace_id, payload, run_at
        from queue_job force index (queue_job_claim_idx)
        where queue = ${queue} and run_at <= ${o.now}
        order by run_at, id
        limit ${limit}
        for update skip locked`.execute(trx),
    );
    const rows = found.rows;
    if (rows.length === 0) return [];
    await trx
      .deleteFrom('queue_job')
      .where('workspace_id', 'in', [...new Set(rows.map((r) => r.workspace_id))])
      .where('id', 'in', rows.map((r) => r.id))
      .execute();
    return rows.map((r) => ({
      queue,
      data: (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) as D,
      workspaceId: r.workspace_id,
      queuedAt: r.run_at,
      id: String(r.id),
    }));
  });
}

/**
 * Claims up to `limit` due prepare or commit jobs, oldest first: sets `claimed_at` and
 * `claimed_by` on their `engine_job` rows. The rows stay (the dispatcher's commit caps count
 * them, and the handler ends the job by deleting its row). `stale_at` is not touched: the
 * sweeper's lease still counts from the enqueue, as before.
 *
 * Safe with any number of concurrent callers: a row is claimed by exactly one of them.
 */
export async function claimDeliveryJobs(db: Kysely<DB>, o: ClaimDeliveryOptions): Promise<ClaimedJob[]> {
  const limit = claimLimit(o.limit);
  if (limit === 0) return [];
  if (o.workerId === '' || o.workerId.length > WORKER_ID_MAX) throw new Error('claimDeliveryJobs: the worker id is 1 to 64 characters');
  const queue = QUEUE_OF_PHASE[o.phase];
  const excluded = [...new Set(o.excludeChannelIds ?? [])];
  const notBusy = excluded.length ? sql`and channel_id not in (${sql.join(excluded)})` : sql``;
  return retryOnDeadlock(db, async (trx) => {
    // The index is (phase, claimed_at, run_at): the free rows of this phase in the order they
    // became due. MariaDB keeps its lock on every row this read passes until the transaction
    // ends, so the read must not pass rows of the other phase (migration 0005). Rows of a busy
    // channel are passed and stay locked for these few statements; another worker's claim skips
    // them meanwhile.
    const found = await acrossWorkspaces({ reason: 'job queue: a worker claims the due prepare and commit jobs of every workspace', tables: ['engine_job'] }, () =>
      sql<{ delivery_id: string; workspace_id: string; channel_id: string; token: string; run_at: Date; created_at: Date }>`
        select delivery_id, workspace_id, channel_id, token, run_at, created_at
        from engine_job force index (engine_job_phase_claim_idx)
        where phase = ${o.phase} and claimed_at is null and run_at <= ${o.now} ${notBusy}
        order by run_at
        limit ${limit}
        for update skip locked`.execute(trx),
    );
    let rows = found.rows;
    if (o.onePerChannel) {
      const seen = new Set<string>();
      rows = rows.filter((r) => (seen.has(r.channel_id) ? false : (seen.add(r.channel_id), true)));
    }
    if (rows.length === 0) return [];
    await trx
      .updateTable('engine_job')
      .set({ claimed_at: o.now, claimed_by: o.workerId })
      .where('workspace_id', 'in', [...new Set(rows.map((r) => r.workspace_id))])
      .where('delivery_id', 'in', rows.map((r) => r.delivery_id))
      .where('claimed_at', 'is', null)
      .execute();
    return rows
      .sort((a, b) => a.run_at.getTime() - b.run_at.getTime() || a.created_at.getTime() - b.created_at.getTime() || (a.delivery_id < b.delivery_id ? -1 : a.delivery_id > b.delivery_id ? 1 : 0))
      .map((r) => ({
        queue,
        data: { deliveryId: r.delivery_id, token: r.token, workspaceId: r.workspace_id },
        workspaceId: r.workspace_id,
        channelId: r.channel_id,
        queuedAt: r.run_at,
        id: r.delivery_id,
      }));
  });
}

export interface ClaimJobsOptions extends ClaimOptions {
  workerId: string;
  /** Prepare and commit only. */
  excludeChannelIds?: readonly string[];
  /** Prepare and commit only. */
  onePerChannel?: boolean;
}

/** Claims due jobs of any queue, in the order they should run: `claimDeliveryJobs` or `claimTasks`. */
export function claimJobs<D extends object = EngineJobData>(db: Kysely<DB>, queue: QueueName, o: ClaimJobsOptions): Promise<ClaimedJob<D>[]> {
  if (isDeliveryQueue(queue)) {
    const claimed = claimDeliveryJobs(db, {
      phase: PHASE_OF[queue],
      limit: o.limit,
      now: o.now,
      workerId: o.workerId,
      ...(o.excludeChannelIds ? { excludeChannelIds: o.excludeChannelIds } : {}),
      ...(o.onePerChannel ? { onePerChannel: true } : {}),
    });
    // A delivery job's data is EngineJobData whatever D the caller named.
    return claimed as Promise<ClaimedJob<object>[]> as Promise<ClaimedJob<D>[]>;
  }
  return claimTasks<D>(db, queue, { limit: o.limit, now: o.now });
}

/**
 * Which queues have a job that is due and free, in one plain read (no locks). The worker asks
 * this before it claims, so an idle poll costs one statement instead of a transaction per queue.
 */
export async function dueQueues(db: Kysely<DB>, now: Date): Promise<Set<QueueName>> {
  const found = await acrossWorkspaces({ reason: 'job queue: a worker asks which queues have due jobs, in any workspace', tables: ['queue_job', 'engine_job'] }, () =>
    sql<{ q: string }>`
      select queue as q from queue_job where run_at <= ${now} group by queue
      union all
      select phase as q from engine_job where claimed_at is null and run_at <= ${now} group by phase`.execute(db),
  );
  const due = new Set<QueueName>();
  for (const { q } of found.rows) {
    if (q === 'prepare' || q === 'commit') due.add(QUEUE_OF_PHASE[q]);
    else if (isTaskQueue(q)) due.add(q satisfies QueueJobQueue);
  }
  return due;
}

// ------------------------------------------------------------------------------------------------
// The worker
// ------------------------------------------------------------------------------------------------

export interface QueueWorkerOptions<D extends object = EngineJobData> {
  /** The root database handle (not a transaction): each claim is a transaction of its own. */
  db: Kysely<DB>;
  /** The queues this worker takes jobs from, in the order it asks them. */
  queues: readonly QueueName[];
  /** Jobs of one queue running at once in this process. Default 1 per queue. */
  concurrency?: Partial<Record<QueueName, number>>;
  /**
   * Runs one job. Returning ends the job. Throwing ends it too (queue retries are off); the error
   * goes to `onError`. For prepare and commit the `engine_job` row stays claimed until the handler
   * deleted it or the sweeper frees it.
   */
  handler(queue: QueueName, data: D, job: ClaimedJob<D>): Promise<void>;
  /** Clock for "is it due" (the engine passes `core.now`). Default: the wall clock. */
  now?: () => Date;
  /** Default `newWorkerId()`. */
  workerId?: string;
  /** How often to look for jobs when nothing wakes the worker earlier. Default 1000 ms. */
  pollMs?: number;
  /** A handler threw. */
  onError?(err: unknown, job: ClaimedJob<D>): void;
  /** A claim failed (database unreachable, …). The worker tries again at the next poll. */
  onClaimError?(err: unknown, queue: QueueName | null): void;
  /** After every finished job, failed or not (the engine wakes its dispatcher here). */
  onSettled?(job: ClaimedJob<D>): void;
}

export interface QueueRunSummary {
  /** Jobs handed to the handler during this run. */
  started: number;
  /** Of those, how many threw. */
  failed: number;
  /** Why the run stopped claiming. */
  stoppedBy: 'idle' | 'deadline' | 'signal';
  /** Handlers still running when the run returned (only with `graceMs`). */
  stillRunning: number;
}

export interface RunUntilOptions {
  /** Stop claiming when aborted. */
  signal?: AbortSignal;
  /** Return as soon as nothing is due and nothing runs (default true). False: keep polling until the deadline. */
  untilIdle?: boolean;
  /**
   * After the deadline or the signal, wait at most this long for running handlers. Default: wait
   * until they all finish. A handler that outlives the wait keeps running; nothing is taken back.
   */
  graceMs?: number;
}

/**
 * Claims jobs and runs them, several at a time, with at most one running prepare and one running
 * commit per channel in this process (the cross-process commit caps are the dispatcher's).
 *
 * Every job it claims is started at once, so nothing is ever held unstarted: stopping only means
 * "claim no more, wait for what runs".
 */
export class QueueWorker<D extends object = EngineJobData> {
  readonly workerId: string;
  readonly #o: QueueWorkerOptions<D>;
  readonly #now: () => Date;
  readonly #pollMs: number;
  readonly #running = new Map<QueueName, number>();
  readonly #busyChannels: Record<DeliveryQueueName, Set<string>> = { 'cc.prepare': new Set(), 'cc.commit': new Set() };
  readonly #inFlight = new Set<Promise<void>>();
  /** The last pump saw a due job for a free slot of this worker and could not claim it. */
  #missedDue = false;
  #pumping: Promise<number> | null = null;
  #pumpAgain = false;
  #poked = false;
  #wakeWaiter: (() => void) | null = null;
  #active = false;
  #started = 0;
  #failed = 0;
  #loop: Promise<QueueRunSummary> | null = null;
  #stop: AbortController | null = null;
  #stopGraceMs: number | undefined;

  constructor(opts: QueueWorkerOptions<D>) {
    this.#o = opts;
    this.#now = opts.now ?? (() => new Date());
    this.#pollMs = Math.max(10, opts.pollMs ?? 1000);
    this.workerId = opts.workerId ?? newWorkerId();
  }

  /** Handlers running right now. */
  get inFlight(): number {
    return this.#inFlight.size;
  }

  /** True between `start()` and `stop()`. */
  get started(): boolean {
    return this.#loop !== null;
  }

  /** Look for jobs now instead of at the next poll (after a tick enqueued something). */
  poke(): void {
    this.#poked = true;
    const wake = this.#wakeWaiter;
    this.#wakeWaiter = null;
    wake?.();
  }

  /**
   * Claims whatever is due and fits the free slots, and starts it. Returns how many jobs it
   * started; it does not wait for them. Calls made while one is under way are folded into it.
   */
  pump(): Promise<number> {
    if (this.#pumping) {
      this.#pumpAgain = true;
      return this.#pumping;
    }
    const run = (async () => {
      let started = 0;
      try {
        do {
          this.#pumpAgain = false;
          started += await this.#pumpOnce();
        } while (this.#pumpAgain);
      } finally {
        this.#pumping = null;
      }
      return started;
    })();
    this.#pumping = run;
    return run;
  }

  /**
   * Runs what is due, once: claims and runs jobs until nothing is due and nothing runs (or, with
   * `untilIdle: false`, keeps polling), and in any case claims nothing after `deadline` (a wall
   * clock time, as a Date or in epoch milliseconds). Then it waits for the handlers that are
   * still running and returns. This is what a cron program calls.
   */
  async runUntil(deadline: Date | number, opts: RunUntilOptions = {}): Promise<QueueRunSummary> {
    if (this.#active) throw new Error('QueueWorker: already running');
    this.#active = true;
    const end = typeof deadline === 'number' ? deadline : deadline.getTime();
    const untilIdle = opts.untilIdle ?? true;
    const before = { started: this.#started, failed: this.#failed };
    let stoppedBy: QueueRunSummary['stoppedBy'] = 'deadline';
    try {
      for (;;) {
        if (opts.signal?.aborted) {
          stoppedBy = 'signal';
          break;
        }
        if (Date.now() >= end) break;
        this.#poked = false;
        const started = await this.pump();
        if (opts.signal?.aborted) {
          stoppedBy = 'signal';
          break;
        }
        if (this.#poked) continue;
        if (untilIdle && started === 0 && this.#inFlight.size === 0) {
          // Not idle if a job was due and the claim came back empty: another worker's claim held
          // the row for a moment (or the claim failed). Look again shortly, until the deadline.
          if (this.#missedDue) {
            await this.#wait(Math.min(this.#pollMs, 50, end - Date.now()), opts.signal, false);
            continue;
          }
          stoppedBy = 'idle';
          break;
        }
        await this.#wait(Math.min(this.#pollMs, end - Date.now()), opts.signal, !untilIdle && end === Number.POSITIVE_INFINITY);
      }
      const graceMs = opts.graceMs ?? this.#stopGraceMs;
      const stillRunning = await this.#settle(graceMs);
      return { started: this.#started - before.started, failed: this.#failed - before.failed, stoppedBy, stillRunning };
    } finally {
      this.#active = false;
    }
  }

  /** Starts the loop in the background: the same as `runUntil` with no deadline. */
  start(): void {
    if (this.#loop) return;
    const stop = new AbortController();
    this.#stop = stop;
    this.#stopGraceMs = undefined;
    this.#loop = this.runUntil(Number.POSITIVE_INFINITY, { signal: stop.signal, untilIdle: false });
    this.#loop.catch(() => undefined);
  }

  /**
   * Stops claiming and waits for the running handlers (all of them, or at most `graceMs`).
   * Returns the summary of the whole run since `start()`.
   */
  async stop(opts: { graceMs?: number } = {}): Promise<QueueRunSummary | null> {
    const loop = this.#loop;
    if (!loop) return null;
    this.#stopGraceMs = opts.graceMs;
    this.#stop?.abort();
    this.poke();
    try {
      return await loop;
    } finally {
      this.#loop = null;
      this.#stop = null;
      this.#stopGraceMs = undefined;
    }
  }

  async #pumpOnce(): Promise<number> {
    const o = this.#o;
    const now = this.#now();
    let due: Set<QueueName>;
    try {
      due = await dueQueues(o.db, now);
    } catch (err) {
      this.#report(() => o.onClaimError?.(err, null));
      return 0;
    }
    let started = 0;
    this.#missedDue = false;
    for (const queue of o.queues) {
      if (!due.has(queue)) continue;
      const free = Math.max(1, Math.floor(o.concurrency?.[queue] ?? 1)) - (this.#running.get(queue) ?? 0);
      if (free <= 0) continue;
      let jobs: ClaimedJob<D>[];
      try {
        jobs = await claimJobs<D>(o.db, queue, {
          limit: free,
          now,
          workerId: this.workerId,
          ...(isDeliveryQueue(queue) ? { onePerChannel: true, excludeChannelIds: [...this.#busyChannels[queue]] } : {}),
        });
      } catch (err) {
        this.#missedDue = true;
        this.#report(() => o.onClaimError?.(err, queue));
        continue;
      }
      if (jobs.length === 0) this.#missedDue = true;
      for (const job of jobs) {
        this.#run(job);
        started++;
      }
    }
    return started;
  }

  #run(job: ClaimedJob<D>): void {
    const o = this.#o;
    const queue = job.queue;
    this.#started++;
    this.#running.set(queue, (this.#running.get(queue) ?? 0) + 1);
    if (isDeliveryQueue(queue) && job.channelId) this.#busyChannels[queue].add(job.channelId);
    const done = (async () => {
      try {
        await o.handler(queue, job.data, job);
      } catch (err) {
        this.#failed++;
        this.#report(() => o.onError?.(err, job));
      }
    })().finally(() => {
      this.#running.set(queue, (this.#running.get(queue) ?? 1) - 1);
      if (isDeliveryQueue(queue) && job.channelId) this.#busyChannels[queue].delete(job.channelId);
      this.#inFlight.delete(done);
      this.#report(() => o.onSettled?.(job));
      // A slot is free: the loop looks for the next job at once.
      this.poke();
    });
    this.#inFlight.add(done);
  }

  /** A callback of the owner must never break the worker. */
  #report(call: () => void): void {
    try {
      call();
    } catch {
      // nothing to do: the callback is the reporting channel
    }
  }

  /** Waits for the running handlers; with `graceMs`, at most that long. Returns how many still run. */
  async #settle(graceMs: number | undefined): Promise<number> {
    const until = graceMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + Math.max(0, graceMs);
    while (this.#inFlight.size > 0) {
      const left = until - Date.now();
      if (left <= 0) break;
      const all = Promise.allSettled([...this.#inFlight]);
      if (left === Number.POSITIVE_INFINITY) {
        await all;
        continue;
      }
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        all,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, left);
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    return this.#inFlight.size;
  }

  /** Sleeps until the time is up, `poke()` is called or the signal aborts. */
  #wait(ms: number, signal: AbortSignal | undefined, background: boolean): Promise<void> {
    if (!(ms > 0) || this.#poked || signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        if (this.#wakeWaiter === finish) this.#wakeWaiter = null;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      // The background loop (`start()`) must not keep a process alive by itself; a cron run
      // (`runUntil` with a deadline) is awaited and must.
      if (background) timer.unref();
      signal?.addEventListener('abort', finish, { once: true });
      this.#wakeWaiter = finish;
    });
  }
}
