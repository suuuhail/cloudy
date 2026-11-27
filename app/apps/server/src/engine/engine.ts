/**
 * The Engine: wires the dispatcher loop (a tick every 5 s, and at once when a wake-up row
 * arrives), the sweeper (every 30 s, and once at startup before the dispatcher), the queue worker
 * (retries off, one running prepare and one running commit per channel) and the job handlers.
 * While it runs, the engine holds a liveness lock named after its worker id (liveness.ts), so a
 * second engine process that starts on the same database leaves this one's running jobs alone.
 *
 * Three ways to drive it, all over the same pieces:
 * - `start()` / `stop()`: the loops run in the background until stopped (the server process).
 * - `runUntil(deadline)`: the same loops, run once until a deadline, then stopped and waited for.
 *   Nothing in the engine assumes a long-lived process; this is what a cron program calls.
 * - Tests and the chaos suite use no loops at all: `tick()`, `sweep()` and `runJob(queue, data)`
 *   (or `drain()`, which claims the queued jobs and runs them one by one).
 */
import type { Kysely } from 'kysely';
import type { DB } from '../db/index';
import { resolveEngineOptions, type EngineOptions, type EngineOptionsInput } from './config';
import { newStats, type EngineCore, type EngineDeps, type EngineStats } from './core';
import { edb } from './db';
import { tick as dispatcherTick, type TickResult } from './dispatcher';
import { isEngineCrash } from './hooks';
import { tableJobSink, type EngineJobData, type JobSink } from './jobs';
import { holdLock, workerLockPurpose, type HeldLock } from './liveness';
import { runCommit } from './commit';
import { runPrecheck } from './precheck';
import { runPrepare } from './prepare';
import { claimJobs, ENGINE_QUEUE_NAMES, newWorkerId, QUEUE_NAMES, QueueWorker, type QueueName, type QueueRunSummary } from './queues';
import { runReconcile } from './reconcile';
import { runRefresh } from './refresh';
import { sweep as sweeperPass, type SweepResult } from './sweeper';
import { runTakeBack } from './take-back';
import { runVerify } from './verify';
import { consumeWakes, WAKE_POLL_MS } from './wake';

export interface EngineHealth {
  implemented: boolean;
  running: boolean;
  /** Last successful dispatcher tick (healthz fails when older than 30 s). */
  dispatcherLastTickAt: Date | null;
  detail?: string;
}

export interface CreateEngineOptions extends EngineOptionsInput {
  /** Job sink (default: a `queue_job` row inserted in the caller's transaction). */
  jobs?: JobSink;
}

export interface EngineStopOptions {
  /**
   * How long to wait for job handlers that are still running (default: until they finish). A
   * handler that outlives it keeps running; its prepare/commit job stays claimed until the
   * sweeper frees it, exactly as after a kill.
   */
  graceMs?: number;
}

export interface EngineRunOptions extends EngineStopOptions {
  /** Ends the run early (a shutdown signal, a lost lock). */
  signal?: AbortSignal;
  /**
   * Begin with the startup sweep (default true), as `start()` does: a prepare/commit job whose
   * worker is gone (a run that was killed after it claimed the job) is put back in the queue at
   * once instead of after 2 x job timeout. Jobs that a live worker of another process holds are
   * left alone (sweeper.ts). False: the run begins with an ordinary sweep, which frees only what
   * has gone stale.
   */
  startupSweep?: boolean;
}

export interface EngineRunSummary {
  stoppedBy: 'deadline' | 'signal';
  ticks: number;
  sweeps: number;
  /** Jobs started and failed in this run, and handlers still running when it returned. */
  jobs: Pick<QueueRunSummary, 'started' | 'failed' | 'stillRunning'>;
}

export class Engine {
  readonly core: EngineCore;
  readonly #workerId = newWorkerId();
  #running = false;
  /** True from the call of start() / runUntil() until its first sweep is over and the loops run. */
  #starting = false;
  #lastTickAt: Date | null = null;
  #tickTimer: NodeJS.Timeout | undefined;
  #sweepTimer: NodeJS.Timeout | undefined;
  #wakeTimer: NodeJS.Timeout | undefined;
  #ticking: Promise<void> | null = null;
  #sweeping: Promise<void> | null = null;
  #again = false;
  #worker: QueueWorker | undefined;
  #detail: string | undefined;
  /** This engine's liveness lock (liveness.ts), held while it claims and runs jobs. */
  #alive: HeldLock | undefined;
  #aliveTaking: Promise<void> | null = null;

  constructor(deps: EngineDeps, opts: CreateEngineOptions = {}) {
    const resolved: EngineOptions = resolveEngineOptions(opts);
    const now = deps.now ?? (() => new Date());
    this.core = {
      deps,
      db: edb(deps.dbs.worker),
      opts: resolved,
      log: deps.log.child({ component: 'engine' }),
      now,
      jobs: opts.jobs ?? tableJobSink(now),
      stats: newStats(),
    };
  }

  /** This engine's worker id: what its claims carry (`engine_job.claimed_by`) and its liveness lock is named after. */
  get workerId(): string {
    return this.#workerId;
  }

  get stats(): EngineStats {
    return this.core.stats;
  }

  /** The root database handle, as the queue and the wake-up rows take it. */
  get #db(): Kysely<DB> {
    return this.core.db as unknown as Kysely<DB>;
  }

  /** One dispatcher pass. */
  async tick(): Promise<TickResult> {
    const r = await dispatcherTick(this.core);
    this.#lastTickAt = new Date();
    return r;
  }

  /** One sweeper pass (`startup`: re-enqueue every outstanding job of a previous process). */
  sweep(opts: { startup?: boolean } = {}): Promise<SweepResult> {
    return sweeperPass(this.core, opts);
  }

  /**
   * Runs one job's handler (the queue worker calls this; so can tests). Every job names its
   * workspace: a claimed prepare/commit job takes it from its `engine_job` row, a timer or
   * refresh job from what the dispatcher sent. A job without one is not run (nothing is sent):
   * every statement of a handler filters by the workspace.
   */
  async runJob(queue: QueueName | string, data: EngineJobData): Promise<void> {
    const core = this.core;
    const known = (ENGINE_QUEUE_NAMES as readonly string[]).includes(queue);
    if (known && !data.workspaceId) {
      core.log.warn({ queue, delivery_id: data.deliveryId }, 'engine job without a workspace id: not run');
      return;
    }
    const workspaceId = data.workspaceId as string;
    switch (queue) {
      case QUEUE_NAMES.prepare:
        if (data.deliveryId) await runPrepare(core, { workspaceId, deliveryId: data.deliveryId, ...(data.token ? { token: data.token } : {}) });
        return;
      case QUEUE_NAMES.commit:
        if (data.deliveryId) await runCommit(core, { workspaceId, deliveryId: data.deliveryId, ...(data.token ? { token: data.token } : {}) });
        return;
      case QUEUE_NAMES.reconcile:
        if (data.deliveryId) await runReconcile(core, timerJob(workspaceId, data));
        return;
      case QUEUE_NAMES.verify:
        if (data.deliveryId) await runVerify(core, timerJob(workspaceId, data));
        return;
      case QUEUE_NAMES.precheck:
        if (data.deliveryId) await runPrecheck(core, timerJob(workspaceId, data));
        return;
      case QUEUE_NAMES.refresh:
        if (data.credentialId) await runRefresh(core, { credentialId: data.credentialId, workspaceId });
        return;
      case QUEUE_NAMES.takeBack:
        if (data.deliveryId) await runTakeBack(core, timerJob(workspaceId, data));
        return;
      default:
        core.log.warn({ queue }, 'unknown engine queue');
    }
  }

  /**
   * Claims up to `max` queued jobs from the engine queues and runs them one by one (tests, chaos).
   * `onCrash` sees simulated crashes. Queue retries are off, so a job that crashed or failed is
   * over as far as the queue goes: a prepare/commit job keeps its `engine_job` row, claimed, until
   * a sweep frees it (as a dead worker's job would); any other job is simply gone, and its timer
   * or credential lease brings the work back.
   */
  async drain(opts: { max?: number; queues?: readonly QueueName[]; onCrash?: (queue: QueueName, data: EngineJobData) => void | Promise<void>; order?: (n: number) => number[] } = {}): Promise<number> {
    let ran = 0;
    const max = opts.max ?? 1000;
    for (const queue of opts.queues ?? ENGINE_QUEUE_NAMES) {
      if (ran >= max) break;
      // In run order already: (run_at, id) for queue_job rows, (run_at, created_at, delivery id)
      // for engine_job rows.
      const jobs = await claimJobs(this.#db, queue, { limit: Math.min(100, max - ran), now: this.core.now(), workerId: this.#workerId });
      const order = opts.order ? opts.order(jobs.length) : jobs.map((_, i) => i);
      for (const i of order) {
        const job = jobs[i];
        if (!job) continue;
        ran++;
        try {
          await this.runJob(queue, job.data);
        } catch (err) {
          if (isEngineCrash(err)) {
            await opts.onCrash?.(queue, job.data);
            continue;
          }
          throw err;
        }
      }
    }
    return ran;
  }

  health(): EngineHealth {
    return {
      implemented: true,
      running: this.#running,
      dispatcherLastTickAt: this.#lastTickAt,
      ...(this.#detail ? { detail: this.#detail } : {}),
    };
  }

  /** Starts the loops and the worker. The sweeper runs once before the dispatcher (engine.md §13.6). */
  async start(): Promise<void> {
    if (this.#running || this.#starting) return;
    const log = this.core.log;
    this.#starting = true;
    try {
      // First, so that no other process takes this one's claims for a dead worker's.
      await this.#holdLiveness();
      await this.sweep({ startup: true });
    } catch (err) {
      log.error({ err }, 'startup sweep failed');
    } finally {
      this.#starting = false;
    }
    this.#begin();
    log.info({ tickMs: this.core.opts.tickMs, sweepMs: this.core.opts.sweepMs }, 'publishing engine started');
  }

  /**
   * Runs the engine once, until `deadline` (a wall clock time, as a Date or in epoch
   * milliseconds) or until `signal` aborts: a sweep, then the same loops as `start()` (tick every
   * `tickMs` and on a wake-up, sweep every `sweepMs`, the worker running what is claimed). At the
   * deadline nothing new is claimed; the running tick and the running job handlers are waited for
   * (the handlers at most `graceMs`), and the summary is returned. For a program that lives for
   * about a minute and is started again by cron.
   */
  async runUntil(deadline: Date | number, opts: EngineRunOptions = {}): Promise<EngineRunSummary> {
    // Also while an earlier call is still in its first sweep: one engine never runs two sets of loops.
    if (this.#running || this.#starting) throw new Error('engine: already running');
    const log = this.core.log;
    const end = typeof deadline === 'number' ? deadline : deadline.getTime();
    const before = { ticks: this.core.stats.ticks, sweeps: this.core.stats.sweeps };
    let jobs: EngineRunSummary['jobs'] = { started: 0, failed: 0, stillRunning: 0 };
    let stoppedBy: EngineRunSummary['stoppedBy'] = 'deadline';
    if (opts.signal?.aborted) stoppedBy = 'signal';
    else if (Date.now() < end) {
      const startupSweep = opts.startupSweep ?? true;
      this.#starting = true;
      try {
        await this.#holdLiveness();
        await this.sweep(startupSweep ? { startup: true } : {});
      } catch (err) {
        log.error({ err }, startupSweep ? 'startup sweep failed' : 'sweeper failed');
      } finally {
        this.#starting = false;
      }
      this.#begin();
      // This timer is not unref'd: it is what keeps a cron program alive until its deadline.
      stoppedBy = await new Promise<EngineRunSummary['stoppedBy']>((resolve) => {
        const signal = opts.signal;
        const done = (by: EngineRunSummary['stoppedBy']) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve(by);
        };
        const onAbort = () => done('signal');
        // setTimeout takes at most 2^31 - 1 ms.
        const timer = setTimeout(() => done('deadline'), Math.min(Math.max(0, end - Date.now()), 2_147_483_647));
        if (signal?.aborted) done('signal');
        else signal?.addEventListener('abort', onAbort, { once: true });
      });
      const summary = await this.#end(opts);
      if (summary) jobs = { started: summary.started, failed: summary.failed, stillRunning: summary.stillRunning };
    }
    return { stoppedBy, ticks: this.core.stats.ticks - before.ticks, sweeps: this.core.stats.sweeps - before.sweeps, jobs };
  }

  async stop(opts: EngineStopOptions = {}): Promise<void> {
    await this.#end(opts);
  }

  /** Asks for a tick soon (a wake-up row, or "publish now" in this process). Coalesces concurrent requests. */
  wake(): void {
    if (!this.#running) return;
    if (this.#ticking) {
      this.#again = true;
      return;
    }
    this.#scheduleTick(0);
  }

  /** The worker, the wake-up poll, the first tick and the sweep timer. */
  #begin(): void {
    const log = this.core.log;
    this.#running = true;
    const c = this.core.opts.workerConcurrency;
    const worker = new QueueWorker({
      db: this.#db,
      queues: ENGINE_QUEUE_NAMES,
      now: this.core.now,
      workerId: this.#workerId,
      pollMs: 1000,
      concurrency: {
        [QUEUE_NAMES.prepare]: c.prepare,
        [QUEUE_NAMES.commit]: c.commit,
        [QUEUE_NAMES.reconcile]: c.reconcile,
        [QUEUE_NAMES.verify]: c.verify,
        [QUEUE_NAMES.precheck]: c.precheck,
        [QUEUE_NAMES.refresh]: c.refresh,
        [QUEUE_NAMES.takeBack]: c.takeBack,
      },
      handler: (queue, data) => this.runJob(queue, data),
      onError: (err, job) => log.error({ err, queue: job.queue, job_id: job.id }, 'engine job failed'),
      onClaimError: (err, queue) => log.warn({ err, queue }, 'job claim failed'),
    });
    this.#worker = worker;
    worker.start();
    // Wake-up rows replace the notification channel: look about once a second, tick at once when
    // there were any. Without it the regular tick finds the same work.
    this.#wakeTimer = setInterval(() => {
      consumeWakes(this.#db).then(
        (n) => {
          if (n > 0) this.wake();
        },
        (err: unknown) => log.warn({ err }, 'wake poll failed'),
      );
    }, WAKE_POLL_MS);
    this.#wakeTimer.unref();
    this.#scheduleTick(0);
    this.#sweepTimer = setInterval(() => this.#runSweep(), this.core.opts.sweepMs);
    this.#sweepTimer.unref();
  }

  /** Stops the loops, then waits for the worker's handlers, the running tick and the running sweep. */
  async #end(opts: EngineStopOptions): Promise<QueueRunSummary | null> {
    if (!this.#running) return null;
    this.#running = false;
    if (this.#tickTimer) clearTimeout(this.#tickTimer);
    if (this.#sweepTimer) clearInterval(this.#sweepTimer);
    if (this.#wakeTimer) clearInterval(this.#wakeTimer);
    this.#tickTimer = this.#sweepTimer = this.#wakeTimer = undefined;
    const worker = this.#worker;
    this.#worker = undefined;
    const summary = worker ? await worker.stop(opts.graceMs === undefined ? {} : { graceMs: opts.graceMs }).catch(() => null) : null;
    await this.#ticking?.catch(() => undefined);
    await this.#sweeping?.catch(() => undefined);
    // A handler that outlived the grace time is still this worker's: keep the lock until it ends
    // (or the process does, which frees it).
    if (worker && worker.inFlight > 0) {
      const wait = setInterval(() => {
        if (worker.inFlight > 0 || this.#running || this.#starting) return;
        clearInterval(wait);
        void this.#dropLiveness();
      }, 1000);
      wait.unref();
    } else await this.#dropLiveness();
    return summary;
  }

  /**
   * Takes this engine's liveness lock, or takes it again after its connection was lost. Without
   * the lock the engine still runs: another process that starts may then take this one's running
   * jobs for a dead worker's and run them again, which the ledger makes safe (I2-I5).
   */
  async #holdLiveness(): Promise<void> {
    if (this.#alive && !this.#alive.lost) return;
    if (this.#aliveTaking) return this.#aliveTaking;
    const take = (async () => {
      try {
        const old = this.#alive;
        this.#alive = undefined;
        await old?.release();
        const lock = await holdLock(this.#db, workerLockPurpose(this.#workerId));
        if (lock) this.#alive = lock;
        else this.core.log.warn({ worker_id: this.#workerId }, 'engine liveness lock is held by another session');
      } catch (err) {
        this.core.log.warn({ err }, 'could not take the engine liveness lock; running without it');
      }
    })();
    this.#aliveTaking = take;
    try {
      await take;
    } finally {
      this.#aliveTaking = null;
    }
  }

  async #dropLiveness(): Promise<void> {
    await this.#aliveTaking?.catch(() => undefined);
    const lock = this.#alive;
    this.#alive = undefined;
    await lock?.release().catch(() => undefined);
  }

  #scheduleTick(delayMs: number): void {
    if (!this.#running) return;
    if (this.#tickTimer) clearTimeout(this.#tickTimer);
    this.#tickTimer = setTimeout(() => void this.#runTick(), delayMs);
    this.#tickTimer.unref();
  }

  async #runTick(): Promise<void> {
    if (!this.#running || this.#ticking) return;
    const run = (async () => {
      try {
        await this.tick();
        this.#detail = undefined;
      } catch (err) {
        this.#detail = 'dispatcher tick failed';
        this.core.log.error({ err }, 'dispatcher tick failed');
      }
    })();
    this.#ticking = run;
    await run;
    this.#ticking = null;
    // The tick is what queues jobs in this process: have the worker look now, not at its next poll.
    this.#worker?.poke();
    const again = this.#again;
    this.#again = false;
    this.#scheduleTick(again ? 0 : this.core.opts.tickMs);
  }

  #runSweep(): void {
    if (!this.#running || this.#sweeping) return;
    // The liveness lock is looked after here too: taken again if its connection was lost.
    const run = this.#holdLiveness()
      .then(() => this.sweep())
      .then(
      () => this.#worker?.poke(),
      (err: unknown) => this.core.log.error({ err }, 'sweeper failed'),
    );
    this.#sweeping = run;
    void run.finally(() => {
      if (this.#sweeping === run) this.#sweeping = null;
    });
  }
}

function timerJob(workspaceId: string, data: EngineJobData): { workspaceId: string; deliveryId: string; timerId?: string; claim?: string } {
  return {
    workspaceId,
    deliveryId: data.deliveryId as string,
    ...(data.timerId ? { timerId: data.timerId } : {}),
    ...(data.claim ? { claim: data.claim } : {}),
  };
}
