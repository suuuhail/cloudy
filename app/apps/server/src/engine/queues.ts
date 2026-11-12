/**
 * pg-boss bootstrap (first-run.md §7, engine.md §6). OWNER: engine builder (tune policies/timeouts here).
 *
 * - Runs on WORKER_DATABASE_URL in the `pgboss` schema (owned by the worker role, created in 0001).
 * - **Queue retries are off (`retryLimit: 0`)**: the engine owns every retry decision.
 * - Jobs carry ids only, never secrets (I9).
 * - To enqueue in the same transaction as a state change, pass `{ db: bossDb(trx) }` to `boss.send`.
 */
import { CompiledQuery, type Kysely, type Transaction } from 'kysely';
import { PgBoss, type Db as BossDb, type Queue } from 'pg-boss';
import type { DB } from '../db/types';

export const QUEUE_NAMES = {
  prepare: 'cc.prepare',
  commit: 'cc.commit',
  reconcile: 'cc.reconcile',
  verify: 'cc.verify',
  refresh: 'cc.refresh',
  precheck: 'cc.precheck',
  outbox: 'cc.outbox',
  media: 'cc.media',
} as const;
export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

export const PGBOSS_SCHEMA = 'pgboss';

/**
 * Queue definitions. Delivery-phase queues use the `stately` policy so a singleton key
 * `delivery:{id}:{phase}` allows at most one queued and one active job per delivery phase.
 * `expireInSeconds` must exceed the longest operation deadline the job runs (engine.md §6).
 */
export const QUEUE_DEFINITIONS: Readonly<Record<QueueName, Omit<Queue, 'name'>>> = {
  'cc.prepare': { policy: 'stately', retryLimit: 0, expireInSeconds: 60 * 60 },
  // Commit jobs also run native-scheduling commits (engine.md §5), which may upload large videos.
  'cc.commit': { policy: 'stately', retryLimit: 0, expireInSeconds: 3 * 60 * 60 },
  // A native-key reconcile resends the commit with the commit deadline, so its jobs get the commit
  // job's expiry (reads finish in seconds; the expiry only matters for a resend).
  'cc.reconcile': { policy: 'stately', retryLimit: 0, expireInSeconds: 3 * 60 * 60 },
  'cc.verify': { policy: 'stately', retryLimit: 0, expireInSeconds: 10 * 60 },
  'cc.refresh': { policy: 'stately', retryLimit: 0, expireInSeconds: 10 * 60 },
  'cc.precheck': { policy: 'stately', retryLimit: 0, expireInSeconds: 10 * 60 },
  'cc.outbox': { policy: 'standard', retryLimit: 0, expireInSeconds: 10 * 60 },
  'cc.media': { policy: 'standard', retryLimit: 0, expireInSeconds: 4 * 60 * 60 },
};

/** Singleton key for delivery-phase jobs (engine.md §6). */
export function deliveryJobKey(deliveryId: string, phase: 'prepare' | 'commit' | 'reconcile' | 'verify' | 'precheck'): string {
  return `delivery:${deliveryId}:${phase}`;
}

export interface CreateBossOptions {
  workerUrl: string;
  /** Run pg-boss's own schema install/upgrade (idempotent, advisory-locked). Default true. */
  migrate?: boolean;
  /** Run maintenance/monitoring loops (false for one-off CLI use). Default true. */
  supervise?: boolean;
  /** Cron scheduling. Default false (the engine runs its own loops). */
  schedule?: boolean;
  max?: number;
  onError?: (err: Error) => void;
}

export function createBoss(opts: CreateBossOptions): PgBoss {
  const boss = new PgBoss({
    connectionString: opts.workerUrl,
    schema: PGBOSS_SCHEMA,
    application_name: 'cloudclipp-boss',
    max: opts.max ?? 5,
    migrate: opts.migrate ?? true,
    supervise: opts.supervise ?? true,
    schedule: opts.schedule ?? false,
  });
  boss.on('error', (err: Error) => opts.onError?.(err));
  return boss;
}

export interface EnsureQueuesResult {
  created: string[];
  /** Existing queues whose retry limit or expiry differed from the definition and were updated. */
  updated: string[];
  /** Existing queues with another policy (pg-boss cannot change a queue's policy in place). */
  policyMismatch: string[];
}

/**
 * Creates any missing queue with its definition, and brings existing queues back to it (idempotent):
 * an install whose queues were created with other settings must not keep queue retries on
 * (engine.md §6: the engine owns every retry decision) or a shorter job expiry.
 */
export async function ensureQueues(boss: PgBoss): Promise<EnsureQueuesResult> {
  const out: EnsureQueuesResult = { created: [], updated: [], policyMismatch: [] };
  const existing = new Map((await boss.getQueues()).map((q) => [q.name, q]));
  for (const [name, def] of Object.entries(QUEUE_DEFINITIONS)) {
    const q = existing.get(name);
    if (!q) {
      await boss.createQueue(name, def);
      out.created.push(name);
      continue;
    }
    if (q.retryLimit !== def.retryLimit || q.expireInSeconds !== def.expireInSeconds) {
      await boss.updateQueue(name, { retryLimit: def.retryLimit ?? 0, ...(def.expireInSeconds !== undefined ? { expireInSeconds: def.expireInSeconds } : {}) });
      out.updated.push(name);
    }
    if (def.policy !== undefined && q.policy !== undefined && q.policy !== def.policy) out.policyMismatch.push(name);
  }
  return out;
}

/** Starts pg-boss and makes sure every queue exists. Caller stops it with `boss.stop()`. */
export async function startQueues(opts: CreateBossOptions): Promise<PgBoss> {
  const boss = createBoss(opts);
  await boss.start();
  const r = await ensureQueues(boss);
  if (r.policyMismatch.length) {
    opts.onError?.(new Error(`job queues with an unexpected policy (recreate them): ${r.policyMismatch.join(', ')}`));
  }
  return boss;
}

/** Installs/upgrades the pg-boss schema and queues, then stops (used by `npm run migrate` and tests). */
export async function installQueues(workerUrl: string): Promise<void> {
  const boss = createBoss({ workerUrl, migrate: true, supervise: false, schedule: false, max: 2 });
  await boss.start();
  try {
    await ensureQueues(boss);
  } finally {
    await boss.stop({ graceful: false, close: true });
  }
}

/**
 * Adapter so pg-boss runs its SQL inside a Kysely transaction (transactional enqueue with the state
 * change). The transaction must be on the WORKER database (pgboss schema privileges).
 */
export function bossDb<T = DB>(trx: Transaction<T> | Kysely<T>): BossDb {
  return {
    async executeSql(text: string, values?: unknown[]) {
      const res = await trx.executeQuery<Record<string, unknown>>(CompiledQuery.raw(text, values ?? []));
      return { rows: [...res.rows] };
    },
  };
}
