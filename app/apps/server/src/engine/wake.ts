/**
 * Waking the dispatcher early (engine.md §6: "publish now", a finished step).
 *
 * MariaDB has no notifications, so a wake-up is a row: `requestWake(db)` inserts one into
 * `engine_wake`, and the engine consumes the rows about once a second (`consumeWakes`) and ticks
 * at once when there were any. Like the notification it replaces, a request made inside a
 * transaction is seen when that transaction commits, and from any process.
 *
 * It is an optimisation only. Without it the 5 s tick finds the same work.
 */
import { sql, type Kysely, type QueryExecutorProvider } from 'kysely';
import type { DB } from '../db/index';

/** How often the engine looks for wake-up rows. */
export const WAKE_POLL_MS = 1000;

/** Most rows one `consumeWakes` call takes. */
const WAKE_BATCH = 1000;

/**
 * Asks the dispatcher to tick soon. Insert-only, so two requests never wait for each other.
 * `db` may be a transaction: the request then takes effect when it commits.
 */
export async function requestWake(db: QueryExecutorProvider): Promise<void> {
  await sql`insert into engine_wake () values ()`.execute(db);
}

/**
 * Takes the wake-up rows that are there and returns how many it took (0: nobody asked).
 *
 * Rows are consumed, not compared with a high-water mark: a request with a lower id can commit
 * after one with a higher id was seen. Rows of a transaction that has not committed yet are
 * skipped, not waited for; the next call finds them.
 */
export async function consumeWakes(db: Kysely<DB>): Promise<number> {
  return db.transaction().execute(async (trx) => {
    const found = await sql<{ id: number }>`select id from engine_wake order by id limit ${WAKE_BATCH} for update skip locked`.execute(trx);
    if (found.rows.length === 0) return 0;
    await trx
      .deleteFrom('engine_wake')
      .where('id', 'in', found.rows.map((r) => r.id))
      .execute();
    return found.rows.length;
  });
}
