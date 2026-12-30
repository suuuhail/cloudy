/**
 * Runs of the cron publisher that end as soon as a test has seen what it waits for, instead of
 * after a fixed number of seconds: quick on a fast computer, and a slow or busy one gets its time.
 */
import { runPublisher, type PublisherDeps } from '../../src/cron/publisher';
import type { TestDatabase } from './db';

/** The longest such a run may last, about as long as a real one. */
const LONGEST_MS = 60_000;

/**
 * One run that is told to stop (as by SIGTERM) once `until` is true. It finishes what it is doing,
 * but does not go on to delete ended guests: a test of that needs a run that ends by itself.
 */
export async function runPublisherUntil(deps: PublisherDeps, until: () => Promise<boolean>): Promise<void> {
  const stop = new AbortController();
  let over = false;
  const watching = (async () => {
    while (!over) {
      if (await until()) return stop.abort();
      await new Promise((r) => setTimeout(r, 50));
    }
  })();
  try {
    const run = await runPublisher(deps, { runMs: LONGEST_MS, graceMs: 5_000, signal: stop.signal });
    if (!run.ran) throw new Error('another publisher run holds the lock');
  } finally {
    over = true;
    await watching;
  }
}

/** For `until`: all of these posts are out. */
export function published(t: Pick<TestDatabase, 'dbs'>, deliveryIds: readonly string[]): () => Promise<boolean> {
  return async () => {
    const out = await t.dbs.owner.selectFrom('delivery').select('id').where('id', 'in', [...deliveryIds]).where('state', '=', 'published').execute();
    return out.length === deliveryIds.length;
  };
}
