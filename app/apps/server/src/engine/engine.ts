/**
 * The Engine: wires the dispatcher loop (5 s tick + LISTEN cc_wake), the sweeper (30 s, and once at
 * startup before the dispatcher), the pg-boss workers (retries off, one running prepare/commit per
 * channel group) and the job handlers.
 *
 * Tests and the chaos suite drive the same object without loops: `tick()`, `sweep()` and
 * `runJob(queue, data)` (or `drain()` which fetches queued jobs from pg-boss and runs them).
 */
import pg from 'pg';
import type { Job } from 'pg-boss';
import { projectPendingEvents } from '../events/projector';
import { resolveEngineOptions, type EngineOptions, type EngineOptionsInput } from './config';
import { newStats, type EngineCore, type EngineDeps, type EngineStats } from './core';
import { edb } from './db';
import { tick as dispatcherTick, type TickResult } from './dispatcher';
import { isEngineCrash } from './hooks';
import { pgBossJobSink, type EngineJobData, type JobSink } from './jobs';
import { runCommit } from './commit';
import { runPrecheck } from './precheck';
import { runPrepare } from './prepare';
import { QUEUE_NAMES, type QueueName } from './queues';
import { runReconcile } from './reconcile';
import { runRefresh } from './refresh';
import { sweep as sweeperPass, type SweepResult } from './sweeper';
import { runVerify } from './verify';
import { WAKE_CHANNEL } from './wake';

export interface EngineHealth {
  implemented: boolean;
  running: boolean;
  /** Last successful dispatcher tick (healthz fails when older than 30 s). */
  dispatcherLastTickAt: Date | null;
  detail?: string;
}

export interface CreateEngineOptions extends EngineOptionsInput {
  /** Job sink (default: pg-boss transactional send). */
  jobs?: JobSink;
}

const ENGINE_QUEUES: readonly QueueName[] = [
  QUEUE_NAMES.prepare,
  QUEUE_NAMES.commit,
  QUEUE_NAMES.reconcile,
  QUEUE_NAMES.verify,
  QUEUE_NAMES.precheck,
  QUEUE_NAMES.refresh,
  QUEUE_NAMES.outbox,
];

export class Engine {
  readonly core: EngineCore;
  #running = false;
  #lastTickAt: Date | null = null;
  #tickTimer: NodeJS.Timeout | undefined;
  #sweepTimer: NodeJS.Timeout | undefined;
  #ticking: Promise<void> | null = null;
  #again = false;
  #listener: pg.Client | undefined;
  #workers: string[] = [];
  #detail: string | undefined;

  constructor(deps: EngineDeps, opts: CreateEngineOptions = {}) {
    const resolved: EngineOptions = resolveEngineOptions(opts);
    const now = deps.now ?? (() => new Date());
    this.core = {
      deps,
      db: edb(deps.dbs.worker),
      opts: resolved,
      log: deps.log.child({ component: 'engine' }),
      now,
      jobs: opts.jobs ?? pgBossJobSink(deps.boss),
      stats: newStats(),
    };
  }

  get stats(): EngineStats {
    return this.core.stats;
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

  /** Runs one job's handler (the pg-boss workers call this; so can tests). */
  async runJob(queue: QueueName | string, data: EngineJobData): Promise<void> {
    const core = this.core;
    switch (queue) {
      case QUEUE_NAMES.prepare:
        if (data.deliveryId) await runPrepare(core, { deliveryId: data.deliveryId, ...(data.token ? { token: data.token } : {}) });
        return;
      case QUEUE_NAMES.commit:
        if (data.deliveryId) await runCommit(core, { deliveryId: data.deliveryId, ...(data.token ? { token: data.token } : {}) });
        return;
      case QUEUE_NAMES.reconcile:
        if (data.deliveryId) await runReconcile(core, timerJob(data));
        return;
      case QUEUE_NAMES.verify:
        if (data.deliveryId) await runVerify(core, timerJob(data));
        return;
      case QUEUE_NAMES.precheck:
        if (data.deliveryId) await runPrecheck(core, timerJob(data));
        return;
      case QUEUE_NAMES.refresh:
        if (data.credentialId && data.workspaceId) await runRefresh(core, { credentialId: data.credentialId, workspaceId: data.workspaceId });
        return;
      case QUEUE_NAMES.outbox:
        await projectPendingEvents(core.deps.dbs.worker, { log: core.log, gapWaitMs: core.opts.projectorGapWaitMs });
        return;
      default:
        core.log.warn({ queue }, 'unknown engine queue');
    }
  }

  /**
   * Fetches up to `max` queued jobs from the engine queues and runs them one by one (tests, chaos).
   * `onCrash` sees simulated crashes (the job is failed, as a dead worker's job would be).
   */
  async drain(opts: { max?: number; queues?: readonly QueueName[]; onCrash?: (queue: QueueName, data: EngineJobData) => void | Promise<void>; order?: (n: number) => number[] } = {}): Promise<number> {
    const boss = this.core.deps.boss;
    let ran = 0;
    const max = opts.max ?? 1000;
    for (const queue of opts.queues ?? ENGINE_QUEUES) {
      if (ran >= max) break;
      const fetched = await boss.fetch<EngineJobData>(queue, { batchSize: Math.min(100, max - ran), includeMetadata: true });
      // A batch comes back in no guaranteed order: run it in creation order (deterministic tests).
      const jobs = [...fetched].sort((a, b) => a.createdOn.getTime() - b.createdOn.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const order = opts.order ? opts.order(jobs.length) : jobs.map((_, i) => i);
      for (const i of order) {
        const job = jobs[i];
        if (!job) continue;
        ran++;
        try {
          await this.runJob(queue, job.data);
          await boss.complete(queue, job.id);
        } catch (err) {
          await boss.fail(queue, job.id, { message: err instanceof Error ? err.message : String(err) }).catch(() => undefined);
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

  /** Starts the loops and workers. The sweeper runs once before the dispatcher (engine.md §13.6). */
  async start(): Promise<void> {
    if (this.#running) return;
    const log = this.core.log;
    try {
      await this.sweep({ startup: true });
    } catch (err) {
      log.error({ err }, 'startup sweep failed');
    }
    this.#running = true;
    await this.#startWorkers();
    await this.#listen();
    this.#scheduleTick(0);
    this.#sweepTimer = setInterval(() => {
      this.sweep().catch((err: unknown) => log.error({ err }, 'sweeper failed'));
    }, this.core.opts.sweepMs);
    this.#sweepTimer.unref();
    log.info({ tickMs: this.core.opts.tickMs, sweepMs: this.core.opts.sweepMs }, 'publishing engine started');
  }

  async stop(): Promise<void> {
    if (!this.#running) return;
    this.#running = false;
    if (this.#tickTimer) clearTimeout(this.#tickTimer);
    if (this.#sweepTimer) clearInterval(this.#sweepTimer);
    const boss = this.core.deps.boss;
    for (const name of ENGINE_QUEUES) await boss.offWork(name, { wait: true }).catch(() => undefined);
    this.#workers = [];
    if (this.#listener) {
      const l = this.#listener;
      this.#listener = undefined;
      await l.end().catch(() => undefined);
    }
    await this.#ticking?.catch(() => undefined);
  }

  /** Runs a tick soon (NOTIFY cc_wake or "publish now"). Coalesces concurrent requests. */
  wake(): void {
    if (!this.#running) return;
    if (this.#ticking) {
      this.#again = true;
      return;
    }
    this.#scheduleTick(0);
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
    const again = this.#again;
    this.#again = false;
    this.#scheduleTick(again ? 0 : this.core.opts.tickMs);
  }

  async #listen(): Promise<void> {
    const url = this.core.deps.dbs.urls.workerUrl;
    const connect = async () => {
      const client = new pg.Client({ connectionString: url, application_name: 'cloudclipp-dispatcher' });
      client.on('notification', () => this.wake());
      client.on('error', (err) => {
        this.core.log.warn({ err: err.message }, 'dispatcher LISTEN connection error; reconnecting');
        if (this.#listener === client) this.#listener = undefined;
        if (this.#running) setTimeout(() => void connect().catch(() => undefined), 2000).unref();
      });
      await client.connect();
      await client.query(`listen ${WAKE_CHANNEL}`);
      this.#listener = client;
    };
    try {
      await connect();
    } catch (err) {
      this.core.log.warn({ err }, 'could not LISTEN for wake-ups; the 5 s tick still runs');
    }
  }

  async #startWorkers(): Promise<void> {
    const boss = this.core.deps.boss;
    const c = this.core.opts.workerConcurrency;
    const conc: Record<string, number> = {
      [QUEUE_NAMES.prepare]: c.prepare,
      [QUEUE_NAMES.commit]: c.commit,
      [QUEUE_NAMES.reconcile]: c.reconcile,
      [QUEUE_NAMES.verify]: c.verify,
      [QUEUE_NAMES.precheck]: c.precheck,
      [QUEUE_NAMES.refresh]: c.refresh,
      [QUEUE_NAMES.outbox]: 1,
    };
    for (const name of ENGINE_QUEUES) {
      const grouped = name === QUEUE_NAMES.prepare || name === QUEUE_NAMES.commit;
      const id = await boss.work<EngineJobData>(
        name,
        {
          batchSize: 1,
          localConcurrency: conc[name] ?? 1,
          pollingIntervalSeconds: 1,
          ...(grouped ? { localGroupConcurrency: 1 } : {}),
        },
        async (jobs: Job<EngineJobData>[]) => {
          for (const job of jobs) await this.runJob(name, job.data);
        },
      );
      this.#workers.push(id);
    }
  }
}

function timerJob(data: EngineJobData): { deliveryId: string; timerId?: string; claim?: string } {
  return {
    deliveryId: data.deliveryId as string,
    ...(data.timerId ? { timerId: data.timerId } : {}),
    ...(data.claim ? { claim: data.claim } : {}),
  };
}
