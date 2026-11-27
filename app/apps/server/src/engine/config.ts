/**
 * Engine settings (engine.md §16 defaults). Everything time-related is injectable so tests and the
 * chaos suite can run the engine on a fake clock with small deadlines.
 */
import { MAX_TRANSIENT_ATTEMPTS, TRANSIENT_BACKOFF_SECONDS } from '@cloudclipp/shared';
import { QUEUE_DEFINITIONS, QUEUE_NAMES } from './queues';
import type { EngineHooks } from './hooks';

export interface EngineDeadlines {
  /** Commit of a text-only part (engine.md §16: text create 30 s). */
  textCreateMs: number;
  /** One media chunk upload (engine.md §16: 120 s). Commit/prepare deadlines add one per 8 MiB. */
  mediaChunkMs: number;
  /** Status reads: reconcile, verify, probe (engine.md §16: 15 s). */
  statusReadMs: number;
  /** Prepare of one part (container creation + polling; Instagram video polls up to 10 min). */
  prepareMs: number;
  /** Credential refresh call. */
  refreshMs: number;
  /** Public media URL reachability HEAD (prechecks). */
  reachabilityMs: number;
}

export interface EngineOptions {
  /** Dispatcher tick (engine.md §6: 5 s, plus wake-up rows, engine/wake.ts). */
  tickMs: number;
  /** Sweeper interval (engine.md §13.5: 30 s). */
  sweepMs: number;
  /** Claim batch per tick and kind (engine.md §16: 100). */
  claimBatch: number;
  /** Running commits per channel / per workspace (engine.md §6: 1 / 4). */
  channelCommitCap: number;
  workspaceCommitCap: number;
  deadlines: EngineDeadlines;
  /** Seconds a prepare / commit job may run (QUEUE_DEFINITIONS expireInSeconds). The sweeper re-enqueues after 2x. */
  prepareJobTimeoutSeconds: number;
  commitJobTimeoutSeconds: number;
  /** A timer whose job was enqueued fires again after this lease if the job never finished. */
  timerLeaseSeconds: number;
  /** Lookup reconcile reads after dispatch (engine.md §10: +60 s and +5 min). */
  lookupReadDelaysSeconds: readonly number[];
  /** Backoff of reconcile calls that fail (network), and how many before needs_review. */
  reconcileRetrySeconds: readonly number[];
  /** Transient retry backoff (engine.md §11.1) and budget per part. */
  transientBackoffSeconds: readonly number[];
  maxTransientAttempts: number;
  /** ±jitter fraction applied to backoffs (engine.md §11.1: 20 %). */
  jitter: number;
  /** Fallback wait for rate_limited without a Retry-After. */
  rateLimitFallbackSeconds: number;
  /** Pre-due checks before due (engine.md §5): warn at 24 h and 1 h, gate at 30 min. */
  precheckWarnOffsetsSeconds: readonly number[];
  precheckGateOffsetSeconds: number;
  /** Blocked deliveries re-check on this backoff. */
  blockedRecheckSeconds: readonly number[];
  /** A token must stay valid this long past due (engine.md §5: 24 h). */
  tokenValidityPastDueSeconds: number;
  /** A token must stay valid for the operation deadline plus this margin (engine.md §8: 5 min). */
  tokenFreshMarginSeconds: number;
  /** Native-schedule verification retries while the platform says "processing". */
  nativeVerifyRetrySeconds: readonly number[];
  /** Verify reads when the manifest gives none. */
  defaultVerifyDelaysSeconds: readonly number[];
  /** A credential whose proactive refresh failed is retried after this. */
  refreshRetrySeconds: number;
  /** Alert after this many consecutive platform_down failures per platform (engine.md §9). */
  platformDownAlertAfter: number;
  /** Concurrency of the queue worker, per queue (sized for the host). */
  workerConcurrency: Readonly<Record<'prepare' | 'commit' | 'reconcile' | 'verify' | 'precheck' | 'refresh' | 'takeBack', number>>;
  /** Projector gap wait (outbox: an event seq may commit after a later one). */
  projectorGapWaitMs: number;
  /** Randomness for jitter (seedable in tests). */
  random: () => number;
  hooks: EngineHooks;
}

export const DEFAULT_DEADLINES: EngineDeadlines = {
  textCreateMs: 30_000,
  mediaChunkMs: 120_000,
  statusReadMs: 15_000,
  prepareMs: 15 * 60_000,
  refreshMs: 30_000,
  reachabilityMs: 10_000,
};

export function defaultEngineOptions(): EngineOptions {
  return {
    tickMs: 5_000,
    sweepMs: 30_000,
    claimBatch: 100,
    channelCommitCap: 1,
    workspaceCommitCap: 4,
    deadlines: { ...DEFAULT_DEADLINES },
    prepareJobTimeoutSeconds: QUEUE_DEFINITIONS[QUEUE_NAMES.prepare].expireInSeconds,
    commitJobTimeoutSeconds: QUEUE_DEFINITIONS[QUEUE_NAMES.commit].expireInSeconds,
    timerLeaseSeconds: 15 * 60,
    lookupReadDelaysSeconds: [60, 300],
    reconcileRetrySeconds: [30, 120, 300, 600, 1200],
    transientBackoffSeconds: TRANSIENT_BACKOFF_SECONDS,
    maxTransientAttempts: MAX_TRANSIENT_ATTEMPTS,
    jitter: 0.2,
    rateLimitFallbackSeconds: 15 * 60,
    precheckWarnOffsetsSeconds: [24 * 3600, 3600],
    precheckGateOffsetSeconds: 30 * 60,
    blockedRecheckSeconds: [60, 120, 300],
    tokenValidityPastDueSeconds: 24 * 3600,
    tokenFreshMarginSeconds: 5 * 60,
    nativeVerifyRetrySeconds: [120, 300, 600],
    defaultVerifyDelaysSeconds: [120, 86_400],
    refreshRetrySeconds: 10 * 60,
    platformDownAlertAfter: 3,
    workerConcurrency: { prepare: 4, commit: 4, reconcile: 4, verify: 2, precheck: 2, refresh: 2, takeBack: 2 },
    projectorGapWaitMs: 30_000,
    random: Math.random,
    hooks: {},
  };
}

export type EngineOptionsInput = Partial<Omit<EngineOptions, 'deadlines'>> & { deadlines?: Partial<EngineDeadlines> };

export function resolveEngineOptions(input: EngineOptionsInput = {}): EngineOptions {
  const base = defaultEngineOptions();
  const { deadlines, ...rest } = input;
  return { ...base, ...rest, deadlines: { ...base.deadlines, ...(deadlines ?? {}) } };
}

const CHUNK_BYTES = 8 * 1024 * 1024;

/** Commit deadline: text create, plus one chunk deadline per 8 MiB of media (engine.md §16). */
export function commitDeadlineMs(opts: EngineOptions, mediaBytes: number): number {
  if (mediaBytes <= 0) return opts.deadlines.textCreateMs;
  const chunks = Math.max(1, Math.ceil(mediaBytes / CHUNK_BYTES));
  const total = opts.deadlines.textCreateMs + chunks * opts.deadlines.mediaChunkMs;
  // The job must outlive the operation it runs (engine.md §6).
  return Math.min(total, Math.max(opts.deadlines.textCreateMs, opts.commitJobTimeoutSeconds * 1000 - 60_000));
}

export function prepareDeadlineMs(opts: EngineOptions, mediaBytes: number): number {
  const chunks = mediaBytes <= 0 ? 0 : Math.ceil(mediaBytes / CHUNK_BYTES);
  const total = opts.deadlines.prepareMs + chunks * opts.deadlines.mediaChunkMs;
  return Math.min(total, Math.max(opts.deadlines.statusReadMs, opts.prepareJobTimeoutSeconds * 1000 - 60_000));
}

/** Backoff with ±jitter. `index` is 0-based; the last entry repeats. */
export function backoffSeconds(opts: Pick<EngineOptions, 'jitter' | 'random'>, table: readonly number[], index: number): number {
  const base = table[Math.min(Math.max(index, 0), table.length - 1)] ?? 60;
  const j = opts.jitter > 0 ? (opts.random() * 2 - 1) * opts.jitter : 0;
  return Math.max(1, Math.round(base * (1 + j)));
}

export function addSeconds(d: Date, s: number): Date {
  return new Date(d.getTime() + s * 1000);
}

export function addMs(d: Date, ms: number): Date {
  return new Date(d.getTime() + ms);
}
