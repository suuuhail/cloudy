/**
 * Guests of the demo (ADR 0023): how one gets a place, when their demo ends, and whether guest
 * login is offered at all.
 *
 * A guest is a user with `isAnonymous` set (only the sign-in library's `anonymous` plugin makes
 * one) and a row in `guest` that says when their demo ends. **That row decides**, read on every
 * request (`userAccess()` in ./users.ts, api/middleware.ts). The library's own session lasts 30
 * days and renews itself, so it says nothing about a demo. When in doubt the demo has ended: no
 * row, or guest login switched off.
 *
 * All times are the database's: the trigger `user_insert_guard` judges the same row by the same
 * clock.
 */
import { randomBytes } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { GUEST_DEMO_HOURS, GUEST_DEMOS_MAX, GUEST_STARTS_PER_MINUTE } from '@cloudclipp/shared';
import type { Config } from '../config/index';
import { retryOnDeadlock } from '../db/index';
import type { DB } from '../db/types';
import { PUBLISHER_HEARTBEAT, readHeartbeat } from '../runtime/heartbeat';
import { installOwnerId, type GuestState } from './users';

/** The path the sign-in library's `anonymous` plugin answers, under /api/auth. */
export const GUEST_SIGN_IN_PATH = '/sign-in/anonymous';

/** On Hostinger, how old the publisher's last sign of life may be for a new demo to start. */
const PUBLISHER_SEEN_WITHIN_MS = 5 * 60_000;

/** A guest's made-up address: unique, and under a name that cannot receive mail (RFC 6761). */
export function newGuestEmail(): string {
  return `guest-${randomBytes(16).toString('hex')}@guest.invalid`;
}

export type GuestPlace = 'reserved' | 'no_owner' | 'full' | 'busy';

/**
 * Takes a place in the demo for the user about to be made with this address, or says why there is
 * none. The lock on the owner's row makes visitors take turns, across every copy of the website, so
 * two of them can never both get the last place.
 *
 * A demo that has ended keeps its place until the publisher has deleted its data: however fast
 * demos are started and ended, never more than GUEST_DEMOS_MAX guests' data exist.
 */
export async function reserveGuestPlace(db: Kysely<DB>, email: string): Promise<GuestPlace> {
  return retryOnDeadlock(db, async (trx) => {
    const owner = await trx.selectFrom('install_owner').select('user_id').where('slot', '=', 1).forUpdate().executeTakeFirst();
    if (!owner) return 'no_owner';
    // A row without a user is a start on its way (or one that failed: it stops counting after a minute).
    const now = await trx
      .selectFrom('guest')
      .leftJoin('user', 'user.email', 'guest.email')
      .select([
        sql<number>`count(case when user.id is not null or guest.created_at > now(3) - interval 1 minute then 1 end)`.as('demos'),
        sql<number>`count(case when guest.created_at > now(3) - interval 1 minute then 1 end)`.as('starts'),
      ])
      .executeTakeFirstOrThrow();
    if (Number(now.demos) >= GUEST_DEMOS_MAX) return 'full';
    if (Number(now.starts) >= GUEST_STARTS_PER_MINUTE) return 'busy';
    await trx
      .insertInto('guest')
      .values({ email, expires_at: sql<Date>`now(3) + interval ${GUEST_DEMO_HOURS} hour` })
      .execute();
    return 'reserved';
  });
}

/** May this guest still use Cloudy? Switching guest login off ends every demo at once. */
export function demoIsRunning(config: Pick<Config, 'guestLogin'>, guest: GuestState | null): boolean {
  return config.guestLogin && guest !== null && guest.running;
}

/** Ends a guest's demo now (End demo in the menu). Nothing happens for any other user. */
export async function endGuestDemo(db: Kysely<DB>, userId: string): Promise<void> {
  await db
    .updateTable('guest')
    .set({ expires_at: sql<Date>`now(3)` })
    .where('expires_at', '>', sql<Date>`now(3)`)
    .where('email', 'in', (eb) => eb.selectFrom('user').select('user.email').where('user.id', '=', userId).where('user.isAnonymous', '=', true))
    .execute();
}

/**
 * Would a guest's posts go out? On Hostinger the cron publisher sends them, a program with
 * settings of its own: without the Sandbox there, they would stay "scheduled" for ever.
 */
export async function guestPostsGoOut(config: Pick<Config, 'hosted' | 'dataDir'>, now: Date): Promise<boolean> {
  if (!config.hosted) return true;
  const publisher = await readHeartbeat(config.dataDir, PUBLISHER_HEARTBEAT);
  return publisher !== null && publisher.sandbox === true && now.getTime() - publisher.at.getTime() <= PUBLISHER_SEEN_WITHIN_MS;
}

/** How many guests exist, and how many of them the publisher should have deleted long ago. */
export async function countGuestDemos(db: Kysely<DB>): Promise<{ demos: number; stuck: number }> {
  const n = await db
    .selectFrom('user')
    .leftJoin('guest', 'guest.email', 'user.email')
    .select([sql<number>`count(*)`.as('demos'), sql<number>`count(case when guest.email is null or guest.expires_at < now(3) - interval 1 hour then 1 end)`.as('stuck')])
    .where('user.isAnonymous', '=', true)
    .executeTakeFirstOrThrow();
  return { demos: Number(n.demos), stuck: Number(n.stuck) };
}

/** Does the sign-in page show "Try it as a guest"? */
export async function guestLoginOffered(deps: { config: Pick<Config, 'guestLogin' | 'hosted' | 'dataDir'>; db: Kysely<DB>; now: Date }): Promise<boolean> {
  return deps.config.guestLogin && (await installOwnerId(deps.db)) !== null && (await guestPostsGoOut(deps.config, deps.now));
}
