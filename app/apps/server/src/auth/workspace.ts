/**
 * Workspace bootstrap and lookup (first-run.md §11, ADR 0009).
 *
 * Every user gets a workspace of their own when their account is made: the owner (the first
 * user) and each invited user alike. Creation is idempotent and serialised per user with a row
 * lock on the user's own row, so the Better Auth after-hook and the session middleware fallback
 * can both call it safely. An invited user's workspace gets the default storage cap; the owner's
 * has none.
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
import { createGuestChannels } from './guest-workspace';

export interface Membership {
  workspaceId: string;
  role: MemberRole;
}

/** True once any user exists: the owner has been made, and sign-up needs an invite from now on. Reads the non-tenant `user` table. */
export async function hasAnyUser(db: Kysely<DB>): Promise<boolean> {
  // A row or no row: EXISTS would come back as the number 1, never `true`.
  const row = await db.selectFrom('user').select('id').limit(1).executeTakeFirst();
  return row !== undefined;
}

/** The user's membership (exactly one workspace per user). */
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
 * Returns the user's workspace, creating `workspace` + `member` when the user has none. Each user
 * is the `owner` member of their own workspace; whether they are the install's owner is a
 * different question (install_owner, auth/users.ts).
 *
 * One transaction. It first locks the user's own row (`SELECT … FOR UPDATE`): a second caller for
 * the same user waits there until the first has committed, then finds the membership the first
 * one wrote and returns it. The lock ends with the transaction; nothing has to be released. Only
 * the database is touched, so a deadlock or a lock wait that times out runs it again.
 *
 * `defaultStorageLimitMb` is the cap an invited user's new workspace gets (USER_STORAGE_LIMIT_MB);
 * the install owner's workspace gets none. A guest's workspace (ADR 0023) takes no files and gets
 * its three Sandbox channels in this same transaction.
 */
export async function ensureUserWorkspace(
  db: Kysely<DB>,
  user: { id: string; name?: string | null },
  timezone: string,
  opts: { defaultStorageLimitMb: number },
): Promise<Membership> {
  if (!user.id) throw new Error('ensureUserWorkspace: user id is required');
  return retryOnDeadlock(db, async (trx) => {
    const found = await trx.selectFrom('user').select(['id', 'isAnonymous']).where('id', '=', user.id).forUpdate().executeTakeFirst();
    if (!found) throw new Error('ensureUserWorkspace: user not found');
    const existing = await acrossWorkspaces({ reason: 'user bootstrap: looks for a workspace the user already belongs to, by their user id', tables: ['member'] }, () =>
      trx.selectFrom('member').select(['workspace_id', 'role']).where('user_id', '=', user.id).orderBy('created_at').orderBy('id').limit(1).executeTakeFirst(),
    );
    if (existing) return { workspaceId: existing.workspace_id, role: existing.role };
    const owner = await trx.selectFrom('install_owner').select('user_id').where('slot', '=', 1).executeTakeFirst();
    const isInstallOwner = owner?.user_id === user.id;
    const workspaceId = randomUUID();
    const guest = Boolean(found.isAnonymous);
    const base = (user.name ?? '').trim();
    const name = guest ? 'Guest demo' : (base ? `${base}'s workspace` : 'My workspace').slice(0, 80);
    await trx
      .insertInto('workspace')
      .values({ id: workspaceId, name, timezone: normaliseTimeZone(timezone), storage_limit_mb: isInstallOwner ? null : guest ? 0 : opts.defaultStorageLimitMb })
      .execute();
    await trx.insertInto('member').values({ workspace_id: workspaceId, user_id: user.id, role: 'owner' }).execute();
    if (guest) await createGuestChannels(trx, workspaceId);
    return { workspaceId, role: 'owner' as const };
  });
}
