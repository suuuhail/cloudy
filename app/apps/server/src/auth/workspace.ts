/**
 * Owner workspace bootstrap and lookup (first-run.md §11).
 *
 * The first (and in M1 only) user becomes owner of a new workspace. Creation is idempotent and
 * serialised per user with a row lock on the user's own row, so the Better Auth after-hook and the
 * session middleware fallback can both call it safely.
 *
 * Nothing in the database limits these queries to one workspace (MariaDB has no row-level
 * security): the two membership lookups are keyed by the signed-in user's id, which is how the
 * workspace is found in the first place. They are the listed `acrossWorkspaces()` exemptions of
 * this file.
 */
import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import { isValidTimeZone, type MemberRole } from '@cloudclipp/shared';
import { acrossWorkspaces, retryOnDeadlock } from '../db/index';
import type { DB } from '../db/types';

export interface Membership {
  workspaceId: string;
  role: MemberRole;
}

/** True once any user exists (signup closes). Reads the non-tenant `user` table. */
export async function hasAnyUser(db: Kysely<DB>): Promise<boolean> {
  // A row or no row: EXISTS would come back as the number 1, never `true`.
  const row = await db.selectFrom('user').select('id').limit(1).executeTakeFirst();
  return row !== undefined;
}

/** The user's membership (M1: exactly one workspace per user). */
export async function findMembership(db: Kysely<DB>, userId: string): Promise<Membership | null> {
  if (!userId) throw new Error('findMembership: userId is required');
  const row = await acrossWorkspaces({ reason: 'sign-in: finds the workspace of the signed-in user by their user id', tables: ['member'] }, () =>
    db.selectFrom('member').select(['workspace_id', 'role']).where('user_id', '=', userId).orderBy('created_at').orderBy('id').limit(1).executeTakeFirst(),
  );
  return row ? { workspaceId: row.workspace_id, role: row.role } : null;
}

export function normaliseTimeZone(tz: unknown): string {
  return typeof tz === 'string' && tz.length <= 64 && isValidTimeZone(tz) ? tz : 'UTC';
}

/**
 * Returns the user's workspace, creating `workspace` + owner `member` when the user has none.
 *
 * One transaction. It first locks the user's own row (`SELECT … FOR UPDATE`): a second caller for
 * the same user waits there until the first has committed, then finds the membership the first
 * one wrote and returns it. The lock ends with the transaction; nothing has to be released. Only
 * the database is touched, so a deadlock or a lock wait that times out runs it again.
 */
export async function ensureOwnerWorkspace(db: Kysely<DB>, user: { id: string; name?: string | null }, timezone: string): Promise<Membership> {
  if (!user.id) throw new Error('ensureOwnerWorkspace: user id is required');
  return retryOnDeadlock(db, async (trx) => {
    const owner = await trx.selectFrom('user').select('id').where('id', '=', user.id).forUpdate().executeTakeFirst();
    if (!owner) throw new Error('ensureOwnerWorkspace: user not found');
    const existing = await acrossWorkspaces({ reason: 'owner bootstrap: looks for a workspace the user already belongs to, by their user id', tables: ['member'] }, () =>
      trx.selectFrom('member').select(['workspace_id', 'role']).where('user_id', '=', user.id).orderBy('created_at').orderBy('id').limit(1).executeTakeFirst(),
    );
    if (existing) return { workspaceId: existing.workspace_id, role: existing.role };
    const workspaceId = randomUUID();
    const base = (user.name ?? '').trim();
    const name = (base ? `${base}'s workspace` : 'My workspace').slice(0, 80);
    await trx.insertInto('workspace').values({ id: workspaceId, name, timezone: normaliseTimeZone(timezone) }).execute();
    await trx.insertInto('member').values({ workspace_id: workspaceId, user_id: user.id, role: 'owner' }).execute();
    return { workspaceId, role: 'owner' as const };
  });
}
