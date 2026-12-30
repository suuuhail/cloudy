/**
 * The doctor's check of the Sandbox and the guest demo (ADR 0023; Settings → System and
 * `npm run doctor`). Both need the same setting in two places: the website reads hPanel's, the cron
 * publisher the env file its command names. Forgetting the second one leaves posts "scheduled".
 *
 * It also says how many guests exist: the Users page does not show them (ADR 0009 is about people
 * the owner invites), and nothing else would tell the owner that ended demos are not deleted.
 */
import type { Kysely } from 'kysely';
import type { DoctorCheck, DoctorStatus } from '@cloudclipp/shared';
import type { Config } from '../config/index';
import { countGuestDemos, guestPostsGoOut } from '../auth/guests';
import type { DB } from '../db/types';
import { PUBLISHER_HEARTBEAT, readHeartbeat } from '../runtime/heartbeat';

export const GUEST_LOGIN_CHECK_ID = 'guest_login';

export async function guestLoginCheck(config: Pick<Config, 'ENABLE_GUEST_LOGIN' | 'ENABLE_SANDBOX' | 'guestLogin' | 'hosted' | 'dataDir'>, db: Kysely<DB>, now: Date = new Date()): Promise<DoctorCheck> {
  // A database that does not answer, or has no such table yet, has checks of its own.
  const { demos, stuck } = await countGuestDemos(db).catch(() => ({ demos: 0, stuck: 0 }));
  const guests = demos > 0 || config.guestLogin ? ` Guest demos in the database: ${demos}.` : '';
  const answer = (status: DoctorStatus, detail: string): DoctorCheck => ({
    id: GUEST_LOGIN_CHECK_ID,
    label: 'Sandbox and guest demo',
    status: stuck > 0 ? 'warn' : status,
    detail: `${detail}${guests}${stuck > 0 ? ` ${stuck} of them ended over an hour ago and should be gone. The publisher deletes them; its log says why it could not.` : ''}`,
  });
  if (config.ENABLE_GUEST_LOGIN && !config.guestLogin) {
    return answer('warn', 'ENABLE_GUEST_LOGIN is on but ENABLE_SANDBOX is not, so guest login stays off. Switch ENABLE_SANDBOX on, for the website and for the cron publisher.');
  }
  if (!config.ENABLE_SANDBOX) return answer('pass', 'Both off.');
  const what = config.guestLogin ? 'The Sandbox and guest login are on' : 'The Sandbox is on, guest login is off';
  if (await guestPostsGoOut(config, now)) return answer('pass', `${what}.`);
  const publisher = await readHeartbeat(config.dataDir, PUBLISHER_HEARTBEAT);
  const effect = `posts to Sandbox channels stay scheduled${config.guestLogin ? ', and no guest demo can start' : ''}`;
  return publisher !== null && publisher.sandbox !== true
    ? answer('warn', `${what} on the website, but not in the publisher (cron): ${effect}. Add ENABLE_SANDBOX=true to the env file named in the publisher's cron command.`)
    : answer('warn', `${what}, but the publisher (cron) has not run in the last 5 minutes: ${effect}.`);
}
