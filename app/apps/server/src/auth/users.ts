/**
 * Invited users (ADR 0009): who the owner is, invites, disabled users, password reset links, and
 * the owner's list of users.
 *
 * `invite`, `user_status` and `password_reset_link` belong to the install (no workspace_id), like
 * the sign-in tables. The rule that a new account needs an invite is held three times: the
 * sign-up route checks the invite (api/app.ts), the sign-up's own hook claims it for the email it
 * is about to create (auth/index.ts), and the database trigger `user_insert_guard` accepts the
 * new user row only with such a claim (0006_invited_users.sql).
 *
 * Times the trigger also judges (an invite's expiry, a claim's age) are read from the database
 * clock, so the app and the trigger never disagree. A link's code is 32 random bytes; only its
 * sha256 is stored, and the code itself is shown once.
 */
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { INVITE_TTL_DAYS, JOIN_PATH, PASSWORD_RESET_TTL_MINUTES, RESET_PASSWORD_PATH } from '@cloudclipp/shared';
import { acrossWorkspaces, type Queryable } from '../db/index';
import type { InviteRow } from '../db/types';

/** How long a sign-up's claim on an invite holds before the invite is open again. The trigger uses the same 10 minutes. */
export const INVITE_CLAIM_HOLD_MINUTES = 10;

const DB_NOW = sql<Date>`now(3)`;

/** A new link code: 32 random bytes, base64url (43 characters). */
export function newLinkCode(): string {
  return randomBytes(32).toString('base64url');
}

/** What is stored for a code: its sha256, hex. */
export function hashLinkCode(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}

/** True for something shaped like a code from newLinkCode(), before any database work. */
export function isWellFormedLinkCode(code: string | undefined | null): code is string {
  return typeof code === 'string' && /^[A-Za-z0-9_-]{43}$/.test(code);
}

function linkFor(appUrl: string, path: string, code: string): string {
  return `${new URL(path, appUrl).toString()}#${code}`;
}

// ------------------------------------------------------------------------------------------------
// The owner, and who may sign in
// ------------------------------------------------------------------------------------------------

/** The install's owner (the first user), or null on a fresh install. */
export async function installOwnerId(db: Queryable): Promise<string | null> {
  const row = await db.selectFrom('install_owner').select('user_id').where('slot', '=', 1).executeTakeFirst();
  return row?.user_id ?? null;
}

/** A guest of the demo (ADR 0023), and whether their time is up. */
export interface GuestState {
  /** When the demo ends or ended; null without a `guest` row, which counts as ended. */
  endsAt: Date | null;
  running: boolean;
}

export interface UserAccess {
  /** False: no such user, or one whose sign-up has not been committed yet. */
  exists: boolean;
  isOwner: boolean;
  disabled: boolean;
  /** Null for everyone but a guest. */
  guest: GuestState | null;
}

/** Is this user the owner, has the owner disabled them, and are they a guest whose demo still runs? */
export async function userAccess(db: Queryable, userId: string): Promise<UserAccess> {
  const [owner, row] = await Promise.all([
    installOwnerId(db),
    db
      .selectFrom('user')
      .leftJoin('user_status', 'user_status.user_id', 'user.id')
      .leftJoin('guest', 'guest.email', 'user.email')
      .select(['user.isAnonymous as anonymous', 'user_status.disabled_at as disabled_at', 'guest.expires_at as ends_at', sql<number | null>`guest.expires_at > now(3)`.as('running')])
      .where('user.id', '=', userId)
      .executeTakeFirst(),
  ]);
  const guest = row?.anonymous ? { endsAt: row.ends_at, running: Number(row.running) === 1 } : null;
  // The trigger never makes a guest the owner; if a row ever said so, they still would not be.
  return { exists: row !== undefined, isOwner: owner !== null && owner === userId && guest === null, disabled: Boolean(row?.disabled_at), guest };
}

/** Disables or enables a user. Disabling does not end their sessions: the caller does (it needs the sign-in library). */
export async function setUserDisabled(db: Queryable, userId: string, disabled: boolean): Promise<void> {
  if (disabled) {
    await db
      .insertInto('user_status')
      .values({ user_id: userId, disabled_at: DB_NOW })
      .onDuplicateKeyUpdate({ disabled_at: sql<Date>`coalesce(disabled_at, now(3))` })
      .execute();
  } else {
    await db.updateTable('user_status').set({ disabled_at: null }).where('user_id', '=', userId).execute();
  }
}

/**
 * The workspace of a user the owner acts on (Users page: storage cap, delete). Each user has one
 * workspace of their own; this is the read that finds it, keyed by the user id.
 */
export async function workspaceOfUser(db: Queryable, userId: string): Promise<string | null> {
  const row = await acrossWorkspaces({ reason: 'users page: finds the workspace of one user the owner acts on, by their user id', tables: ['member'] }, () =>
    db.selectFrom('member').select('workspace_id').where('user_id', '=', userId).orderBy('created_at').orderBy('id').limit(1).executeTakeFirst(),
  );
  return row?.workspace_id ?? null;
}

// ------------------------------------------------------------------------------------------------
// Invites
// ------------------------------------------------------------------------------------------------

export interface CreatedInvite {
  row: InviteRow;
  /** Shown once. */
  link: string;
}

export async function createInvite(db: Queryable, input: { createdBy: string; note: string | null; appUrl: string }): Promise<CreatedInvite> {
  const code = newLinkCode();
  const row = await db
    .insertInto('invite')
    .values({
      code_hash: hashLinkCode(code),
      note: input.note,
      created_by: input.createdBy,
      expires_at: sql<Date>`now(3) + interval ${INVITE_TTL_DAYS} day`,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  return { row, link: linkFor(input.appUrl, JOIN_PATH, code) };
}

/** Invites that can still be used: not used, not revoked, not expired. */
export async function listOpenInvites(db: Queryable): Promise<InviteRow[]> {
  return db
    .selectFrom('invite')
    .selectAll()
    .where('used_at', 'is', null)
    .where('revoked_at', 'is', null)
    .where('expires_at', '>', DB_NOW)
    .orderBy('created_at', 'desc')
    .orderBy('id')
    .execute();
}

/** Revokes an open invite; false when there is no such open invite. */
export async function revokeInvite(db: Queryable, inviteId: string): Promise<boolean> {
  const res = await db
    .updateTable('invite')
    .set({ revoked_at: DB_NOW })
    .where('id', '=', inviteId)
    .where('used_at', 'is', null)
    .where('revoked_at', 'is', null)
    .executeTakeFirst();
  return Number(res.numUpdatedRows) === 1;
}

/** True when the code belongs to an invite that can still be used. A claim another sign-up holds is not looked at here: claimInvite() decides that. */
export async function inviteIsOpen(db: Queryable, code: string): Promise<boolean> {
  if (!isWellFormedLinkCode(code)) return false;
  const row = await db
    .selectFrom('invite')
    .select('id')
    .where('code_hash', '=', hashLinkCode(code))
    .where('used_at', 'is', null)
    .where('revoked_at', 'is', null)
    .where('expires_at', '>', DB_NOW)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Claims an open invite for the email a sign-up is about to create. The trigger `user_insert_guard`
 * then accepts that user and marks the invite used. A claim holds for 10 minutes: a sign-up that
 * failed after claiming frees the invite again after that, and the same email may claim it again
 * at once. False when the code is not an open invite, or someone else's claim on it still holds.
 */
export async function claimInvite(db: Queryable, code: string, email: string): Promise<boolean> {
  if (!isWellFormedLinkCode(code)) return false;
  const res = await db
    .updateTable('invite')
    .set({ claimed_at: DB_NOW, claim_email: email })
    .where('code_hash', '=', hashLinkCode(code))
    .where('used_at', 'is', null)
    .where('revoked_at', 'is', null)
    .where('expires_at', '>', DB_NOW)
    .where((eb) =>
      eb.or([eb('claimed_at', 'is', null), eb('claimed_at', '<=', sql<Date>`now(3) - interval ${INVITE_CLAIM_HOLD_MINUTES} minute`), eb('claim_email', '=', email)]),
    )
    .executeTakeFirst();
  return Number(res.numUpdatedRows) === 1;
}

// ------------------------------------------------------------------------------------------------
// Password reset links (made by the owner while Cloudy sends no email)
// ------------------------------------------------------------------------------------------------

export async function createResetLink(db: Queryable, input: { userId: string; createdBy: string; appUrl: string }): Promise<{ link: string; expiresAt: Date }> {
  const code = newLinkCode();
  // Only the newest link works: older open ones for this user stop.
  await db.updateTable('password_reset_link').set({ used_at: DB_NOW }).where('user_id', '=', input.userId).where('used_at', 'is', null).execute();
  const row = await db
    .insertInto('password_reset_link')
    .values({
      user_id: input.userId,
      code_hash: hashLinkCode(code),
      created_by: input.createdBy,
      expires_at: sql<Date>`now(3) + interval ${PASSWORD_RESET_TTL_MINUTES} minute`,
    })
    .returning(['expires_at'])
    .executeTakeFirstOrThrow();
  return { link: linkFor(input.appUrl, RESET_PASSWORD_PATH, code), expiresAt: row.expires_at };
}

/**
 * Uses a reset link: marks it used and returns its user, or null when the code is not an open
 * link. Exactly one caller can use a link (the update is the compare-and-set). The caller sets
 * the password in the same transaction.
 */
export async function takeResetLink(db: Queryable, code: string): Promise<string | null> {
  if (!isWellFormedLinkCode(code)) return null;
  const hash = hashLinkCode(code);
  const row = await db
    .selectFrom('password_reset_link')
    .select(['id', 'user_id'])
    .where('code_hash', '=', hash)
    .where('used_at', 'is', null)
    .where('expires_at', '>', DB_NOW)
    .forUpdate()
    .executeTakeFirst();
  if (!row) return null;
  const res = await db.updateTable('password_reset_link').set({ used_at: DB_NOW }).where('id', '=', row.id).where('used_at', 'is', null).executeTakeFirst();
  return Number(res.numUpdatedRows) === 1 ? row.user_id : null;
}

// ------------------------------------------------------------------------------------------------
// The owner's list of users
// ------------------------------------------------------------------------------------------------

export interface UserListEntry {
  id: string;
  name: string;
  email: string;
  isOwner: boolean;
  disabled: boolean;
  joinedAt: Date;
  lastSignedInAt: Date | null;
  workspaceId: string | null;
  channels: number;
  storageUsedBytes: number;
  storageLimitMb: number | null;
  /** May use the Campaigns section (ADR 0012): the owner always. */
  campaignTools: boolean;
}

const toNumber = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

/**
 * Every user of the install, with what the Users page shows. Guests of the demo are left out (ADR
 * 0023): they come and go by themselves. The sign-in tables and user_status
 * hold no workspace; the one read across workspaces is each user's membership, by their user ids.
 * Everything after that names the workspaces it found.
 */
export async function listUsers(db: Queryable): Promise<UserListEntry[]> {
  const ownerId = await installOwnerId(db);
  const users = await db
    .selectFrom('user')
    .leftJoin('user_status', 'user_status.user_id', 'user.id')
    .select((eb) => [
      'user.id as id',
      'user.name as name',
      'user.email as email',
      'user.createdAt as createdAt',
      'user_status.disabled_at as disabled_at',
      'user_status.campaign_tools_at as campaign_tools_at',
      eb.selectFrom('session').select((s) => s.fn.max('session.createdAt').as('m')).whereRef('session.userId', '=', 'user.id').as('last_signed_in'),
    ])
    .where('user.isAnonymous', '=', false)
    .orderBy('user.createdAt')
    .orderBy('user.id')
    .execute();
  if (users.length === 0) return [];

  const ids = users.map((u) => u.id);
  const members = await acrossWorkspaces({ reason: 'users page: finds the workspace of each user, by their user ids', tables: ['member'] }, () =>
    db.selectFrom('member').select(['user_id', 'workspace_id']).where('user_id', 'in', ids).orderBy('created_at').orderBy('id').execute(),
  );
  const workspaceOf = new Map<string, string>();
  for (const m of members) if (!workspaceOf.has(m.user_id)) workspaceOf.set(m.user_id, m.workspace_id);
  const wsIds = [...new Set(workspaceOf.values())];

  const channels = new Map<string, number>();
  const bytes = new Map<string, number>();
  const limits = new Map<string, number | null>();
  if (wsIds.length > 0) {
    const [ch, assets, renditions, ws] = await Promise.all([
      db
        .selectFrom('channel')
        .select((eb) => ['workspace_id', eb.fn.countAll<number>().as('n')])
        .where('workspace_id', 'in', wsIds)
        .where('deleted_at', 'is', null)
        .groupBy('workspace_id')
        .execute(),
      // A freed upload (ADR 0018) and its fixed copies count 0.
      db
        .selectFrom('asset')
        .select((eb) => ['workspace_id', eb.fn.sum<number | string | null>('bytes').as('n')])
        .where('workspace_id', 'in', wsIds)
        .where('freed_at', 'is', null)
        .groupBy('workspace_id')
        .execute(),
      db
        .selectFrom('rendition as r')
        .innerJoin('asset as a', (j) => j.onRef('a.workspace_id', '=', 'r.workspace_id').onRef('a.id', '=', 'r.asset_id'))
        .select((eb) => ['r.workspace_id', eb.fn.sum<number | string | null>('r.bytes').as('n')])
        .where('r.workspace_id', 'in', wsIds)
        .where('a.workspace_id', 'in', wsIds)
        .where('a.freed_at', 'is', null)
        .groupBy('r.workspace_id')
        .execute(),
      db.selectFrom('workspace').select(['id', 'storage_limit_mb']).where('id', 'in', wsIds).execute(),
    ]);
    for (const r of ch) channels.set(r.workspace_id, toNumber(r.n));
    for (const r of [...assets, ...renditions]) bytes.set(r.workspace_id, (bytes.get(r.workspace_id) ?? 0) + toNumber(r.n));
    for (const r of ws) limits.set(r.id, r.storage_limit_mb);
  }

  return users.map((u) => {
    const ws = workspaceOf.get(u.id) ?? null;
    const last = u.last_signed_in as Date | string | null;
    return {
      id: u.id,
      name: u.name,
      email: u.email,
      isOwner: u.id === ownerId,
      disabled: Boolean(u.disabled_at),
      joinedAt: u.createdAt,
      lastSignedInAt: last === null ? null : last instanceof Date ? last : new Date(last),
      workspaceId: ws,
      channels: ws ? (channels.get(ws) ?? 0) : 0,
      storageUsedBytes: ws ? (bytes.get(ws) ?? 0) : 0,
      storageLimitMb: ws ? (limits.get(ws) ?? null) : null,
      campaignTools: u.id === ownerId || Boolean(u.campaign_tools_at),
    };
  });
}
