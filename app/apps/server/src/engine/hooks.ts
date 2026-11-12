/**
 * Injectable failure hooks for the chaos suite (engine.md §14.3, first-run.md §13.5).
 *
 * The commit protocol calls `killPoint()` at the four points where a real process could die:
 *   before_attempt_insert   rate tokens taken, nothing recorded yet
 *   after_attempt_insert    attempt committed as `dispatching`, request not sent
 *   after_send              request answered (the post may exist), outcome not classified
 *   after_classify          classification written inside its transaction, not yet committed
 *
 * A hook simulates `kill -9` by throwing `EngineCrash`. The engine never catches it: open
 * transactions roll back and the handler stops, exactly like a dead process. Recovery is the
 * sweeper's job (stale dispatching attempts, lost jobs), as in production.
 */
export const KILL_POINTS = ['before_attempt_insert', 'after_attempt_insert', 'after_send', 'after_classify'] as const;
export type KillPoint = (typeof KILL_POINTS)[number];

export interface KillPointInfo {
  deliveryId: string;
  partId: string;
  attemptId?: string;
}

export interface EngineHooks {
  /** Throw `EngineCrash` to simulate a crash at this point. */
  killPoint?(point: KillPoint, info: KillPointInfo): void | Promise<void>;
}

export class EngineCrash extends Error {
  readonly point: KillPoint | 'other';
  constructor(point: KillPoint | 'other', message = `simulated crash at ${point}`) {
    super(message);
    this.name = 'EngineCrash';
    this.point = point;
  }
}

export function isEngineCrash(err: unknown): err is EngineCrash {
  return err instanceof EngineCrash;
}

/** Re-throws simulated crashes from generic catch blocks. */
export function rethrowCrash(err: unknown): void {
  if (err instanceof EngineCrash) throw err;
}
