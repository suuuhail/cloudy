/**
 * Deletes the guests whose demo has ended, with everything they made (ADR 0023 §6). Called once a
 * minute: by the cron publisher after it has let go of its lock (cron/publisher.ts), and locally by
 * the server process (main.ts).
 *
 * It deletes ended demos whether or not guest login is still switched on, and never a running one.
 * Each guest goes through the same code that deletes an invited user (./remove-user.ts). A guest
 * with a post in flight is left for the next run, an error is logged, and the next guest is tried
 * either way. Every step can run twice, so two runs at the same time do no harm.
 */
import { sql, type Kysely } from 'kysely';
import type { DB } from '../db/types';
import { projectPendingEvents } from '../events/projector';
import { removeUser, UserDeleteBlockedError, type RemoveUserDeps } from './remove-user';

/** Guests deleted in one run, at most. */
export const GUESTS_PER_RUN = 5;
/** No new guest is begun after this long in one run. */
export const GUEST_CLEAN_UP_BUDGET_MS = 5_000;

export interface GuestCleanUp {
  removed: number;
  /** A post in flight: tried again in the next run. */
  waiting: number;
  failed: number;
}

export async function cleanUpGuests(deps: Omit<RemoveUserDeps, 'endSessions'>, opts: { limit?: number; budgetMs?: number } = {}): Promise<GuestCleanUp> {
  const { db } = deps;
  const log = deps.log.child({ component: 'guest-clean-up' });
  const limit = opts.limit ?? GUESTS_PER_RUN;
  const deadline = Date.now() + (opts.budgetMs ?? GUEST_CLEAN_UP_BUDGET_MS);
  const result: GuestCleanUp = { removed: 0, waiting: 0, failed: 0 };

  await forgetFailedStarts(db);
  // In no fixed order, so guests that cannot be deleted never hold up the others.
  const ended = await db
    .selectFrom('user')
    .leftJoin('guest', 'guest.email', 'user.email')
    .select(['user.id', 'user.email'])
    .where('user.isAnonymous', '=', true)
    .where((eb) => eb.or([eb('guest.email', 'is', null), eb('guest.expires_at', '<=', sql<Date>`now(3)`)]))
    .orderBy(sql`rand()`)
    .execute();
  if (ended.length === 0) return result;

  // A deleted event that nobody has read yet leaves a gap, and the notifications of every user wait
  // half a minute at a gap (events/projector.ts). So the new ones are read first.
  await projectPendingEvents(db, { log }).catch((err: unknown) => log.warn({ err }, 'could not read the new events first'));

  const endSessions = async (userId: string): Promise<void> => {
    await db.deleteFrom('session').where('userId', '=', userId).execute();
  };
  for (const guest of ended) {
    if (result.removed >= limit || Date.now() >= deadline) break;
    try {
      await removeUser({ ...deps, log, endSessions }, guest.id, { guest: true });
      await db.deleteFrom('guest').where('email', '=', guest.email).execute();
      result.removed++;
    } catch (err) {
      if (err instanceof UserDeleteBlockedError) result.waiting++;
      else {
        result.failed++;
        log.warn({ err, user_id: guest.id }, 'a guest could not be deleted; trying again in the next run');
      }
    }
  }
  log.info({ ...result, ended: ended.length }, 'ended guest demos deleted');
  return result;
}

/** Places taken by a start that never made its user. */
async function forgetFailedStarts(db: Kysely<DB>): Promise<void> {
  await db
    .deleteFrom('guest')
    .where('created_at', '<', sql<Date>`now(3) - interval 1 hour`)
    .where((eb) => eb.not(eb.exists(eb.selectFrom('user').select('user.id').whereRef('user.email', '=', 'guest.email'))))
    .execute();
}
