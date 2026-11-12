import { useSyncExternalStore } from 'react';

/**
 * One shared ticking clock per interval, so 30 countdowns on a page cost one timer.
 *
 * The subscribe and getSnapshot functions are created once per interval and reused: a new subscribe
 * function on every render would make React resubscribe on every render, and since the clock
 * refreshes when its first listener arrives, that would re-render forever.
 */
interface Clock {
  now: number;
  listeners: Set<() => void>;
  timer: number | undefined;
  subscribe: (cb: () => void) => () => void;
  getSnapshot: () => number;
}

const clocks = new Map<number, Clock>();

function getClock(intervalMs: number): Clock {
  const existing = clocks.get(intervalMs);
  if (existing) return existing;
  const c: Clock = {
    now: Date.now(),
    listeners: new Set(),
    timer: undefined,
    subscribe: (cb) => {
      c.listeners.add(cb);
      if (c.timer === undefined) {
        // The clock was idle: catch up once, then tick.
        c.now = Date.now();
        c.timer = window.setInterval(() => {
          c.now = Date.now();
          c.listeners.forEach((l) => l());
        }, intervalMs);
      }
      return () => {
        c.listeners.delete(cb);
        if (c.listeners.size === 0 && c.timer !== undefined) {
          window.clearInterval(c.timer);
          c.timer = undefined;
        }
      };
    },
    getSnapshot: () => c.now,
  };
  clocks.set(intervalMs, c);
  return c;
}

/** Current time in ms, updated every `intervalMs`. */
export function useNow(intervalMs = 1000): number {
  const c = getClock(intervalMs);
  return useSyncExternalStore(c.subscribe, c.getSnapshot, c.getSnapshot);
}
