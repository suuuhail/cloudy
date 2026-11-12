/**
 * Owner workspace bootstrap and lookup (first-run.md §11).
 *
 * The first (and in M1 only) user becomes owner of a new workspace. Creation is idempotent and
 * serialised per user with an advisory lock, so the Better Auth after-hook and the session
 * middleware fallback can both call it safely.
 */
import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { isValidTimeZone, type MemberRole } from '@cloudclipp/shared';
import { withUserOn } from '../db/index';
import type { DB } from '../db/types';

export interface Membership {
  workspaceId: string;
  role: MemberRole;
}

/** True once any user exists (signup closes). Reads the non-tenant "user" table. */
export async function hasAnyUser(db: Kysely<DB>): Promise<boolean> {
  const r = await sql<{ ok: boolean }>`select exists (select 1 from "user") as ok`.execute(db);
  return r.rows[0]?.ok === true;
}

/** The user's membership (M1: exactly one workspace per user). */
export async function findMembership(db: Kysely<DB>, userId: string): Promise<Membership | null> {
  return withUserOn(db, userId, async (trx) => {
    const row = await trx
      .selectFrom('member')
      .select(['workspace_id', 'role'])
      .where('user_id', '=', userId)
      .orderBy('created_at')
      .executeTakeFirst();
    return row ? { workspaceId: row.workspace_id, role: row.role } : null;
  });
}

export function normaliseTimeZone(tz: unknown): string {
  return typeof tz === 'string' && tz.length <= 64 && isValidTimeZone(tz) ? tz : 'UTC';
}

/**
 * Returns the user's workspace, creating `workspace` + owner `member` when the user has none.
 * Runs on the app role inside one transaction with app.workspace_id = the new id and
 * app.user_id = the user, so RLS checks pass.
 */
export async function ensureOwnerWorkspace(
  db: Kysely<DB>,
  user: { id: string; name?: string | null },
  timezone: string,
): Promise<Membership> {
  const workspaceId = randomUUID();
  return db.transaction().execute(async (trx) => {
    await sql`select set_config('app.workspace_id', ${workspaceId}, true), set_config('app.user_id', ${user.id}, true)`.execute(trx);
    await sql`select pg_advisory_xact_lock(hashtextextended(${'cloudclipp:owner-bootstrap:' + user.id}, 0))`.execute(trx);
    const existing = await trx
      .selectFrom('member')
      .select(['workspace_id', 'role'])
      .where('user_id', '=', user.id)
      .orderBy('created_at')
      .executeTakeFirst();
    if (existing) return { workspaceId: existing.workspace_id, role: existing.role };
    const base = (user.name ?? '').trim();
    const name = (base ? `${base}'s workspace` : 'My workspace').slice(0, 80);
    await trx.insertInto('workspace').values({ id: workspaceId, name, timezone: normaliseTimeZone(timezone) }).execute();
    await trx.insertInto('member').values({ workspace_id: workspaceId, user_id: user.id, role: 'owner' }).execute();
    return { workspaceId, role: 'owner' as const };
  });
}
