/**
 * Who may use the Campaigns section (ADR 0012 §1): the owner always, and an invited user once the
 * owner switches **Campaign tools** on for them on Users → Access.
 *
 * It is a switch for one section, not a role: it changes nothing else a user may do, and every
 * user still works only in their own workspace. Like `user_status`, it belongs to the install (no
 * workspace_id). A program using an API key gets what its user has: the owner's key may use the
 * section although a key never acts as the owner (ADR 0011).
 */
import { sql } from 'kysely';
import type { Queryable } from '../db/index';
import { installOwnerId } from './users';

/** True for the owner, and for a user the owner switched Campaign tools on for. */
export async function hasCampaignTools(db: Queryable, userId: string): Promise<boolean> {
  const [owner, status] = await Promise.all([
    installOwnerId(db),
    db.selectFrom('user_status').select('campaign_tools_at').where('user_id', '=', userId).executeTakeFirst(),
  ]);
  return (owner !== null && owner === userId) || Boolean(status?.campaign_tools_at);
}

/**
 * Switches Campaign tools on or off for a user. Switching it on again keeps the first time it was
 * switched on. The caller makes sure the user is not the owner (the owner always has it).
 */
export async function setCampaignTools(db: Queryable, userId: string, on: boolean): Promise<void> {
  if (on) {
    await db
      .insertInto('user_status')
      .values({ user_id: userId, campaign_tools_at: sql<Date>`now(3)` })
      .onDuplicateKeyUpdate({ campaign_tools_at: sql<Date>`coalesce(campaign_tools_at, now(3))` })
      .execute();
  } else {
    await db.updateTable('user_status').set({ campaign_tools_at: null }).where('user_id', '=', userId).execute();
  }
}
