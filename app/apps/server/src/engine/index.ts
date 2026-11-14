/**
 * Publishing engine entry points (docs/spec/engine.md).
 *
 * main.ts calls startEngine() once the migrations are known to be current and stopEngine() on
 * shutdown; GET /api/healthz reads getEngineHealth() and unclaimedDueCount(). A program that
 * lives for a minute (cron) builds an `Engine` with `createEngine()` and calls `runUntil(deadline)`.
 * Tests build their own `Engine` too (fake clock, small deadlines, kill-point hooks) and drive
 * `tick()`, `sweep()` and `drain()`.
 *
 * Modules:
 *   dispatcher.ts   claims due work (SKIP LOCKED + same-transaction enqueue), lateness, reconnects
 *   prepare.ts      prepare job (hands native scheduling over to a commit job); prepare-part.ts one part
 *   commit.ts       the commit protocol and outcome classification (engine.md §8-9), including the
 *                   native-scheduling commit (a commit-phase job, under the commit caps)
 *   reconcile.ts    the five reconcile strategies (§10)
 *   verify.ts       verification after publishing and of natively scheduled posts (§12, §5)
 *   precheck.ts     pre-due checks and blocked re-checks (§5); checks.ts the checks themselves
 *   sweeper.ts      stale attempts, lost jobs, safety nets (§13.5)
 *   rate.ts         rate buckets (§11.2); credentials.ts single-flight refresh (§11.4)
 *   transition.ts   the only place delivery states change (guard + state-change rows + events)
 *   pieces.ts / actions.ts / views.ts   services behind the pieces and deliveries API
 */
import type { Queryable } from '../db/index';
import { Engine, type CreateEngineOptions, type EngineHealth } from './engine';
import type { EngineDeps } from './core';
import { requestWake } from './wake';

export type { EngineDeps } from './core';
export { Engine, type EngineHealth, type CreateEngineOptions, type EngineRunOptions, type EngineRunSummary, type EngineStopOptions } from './engine';
export { unclaimedDueCount } from './dispatcher';
export { EngineCrash, KILL_POINTS, type KillPoint, type EngineHooks } from './hooks';

let current: Engine | undefined;

export function createEngine(deps: EngineDeps, opts: CreateEngineOptions = {}): Engine {
  return new Engine(deps, opts);
}

/** Starts the sweeper, then the dispatcher and workers. */
export async function startEngine(deps: EngineDeps, opts: CreateEngineOptions = {}): Promise<Engine> {
  if (current) await current.stop();
  current = new Engine(deps, opts);
  await current.start();
  return current;
}

/** Stops the loops and the worker, and waits for the jobs that are running. */
export async function stopEngine(): Promise<void> {
  const e = current;
  current = undefined;
  await e?.stop();
}

/** The running engine (undefined before startEngine). */
export function getEngine(): Engine | undefined {
  return current;
}

export function getEngineHealth(): EngineHealth {
  if (!current) return { implemented: true, running: false, dispatcherLastTickAt: null, detail: 'engine not started' };
  return current.health();
}

/**
 * Wakes the dispatcher at commit of the surrounding transaction (e.g. after "publish now"): a
 * wake-up row, which the engine finds within about a second, in whichever process it runs.
 */
export async function wakeDispatcher(db: Queryable): Promise<void> {
  await requestWake(db);
}
