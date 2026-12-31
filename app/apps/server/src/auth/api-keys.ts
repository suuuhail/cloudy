/**
 * API keys (ADR 0011). A user makes a key on Settings → API keys for a program on their PC: their
 * uploader, their AI. The key is shown once; only its sha256 is kept, with its first characters
 * to tell keys apart. A key acts for its user, in that user's own workspace only, and only on the
 * endpoints its scopes allow (`keyScope` in packages/shared/src/api/endpoints.ts).
 *
 * Outside `engine/`: a key reaches the engine only through the same routes as the web app.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { API_KEY_MAX_PER_USER, API_KEY_PREFIX, API_KEY_SCOPES, type ApiKey, type ApiKeyScope, type MemberRole } from '@cloudclipp/shared';
import type { Kysely } from 'kysely';
import { acrossWorkspaces, type Queryable, type Trx } from '../db/index';
import type { ApiKeyTable, DB } from '../db/types';
import type { Selectable } from 'kysely';
import { userAccess } from './users';
import { findMembership } from './workspace';

/** `cloudy_ak_` + 43 characters of base64url (32 random bytes). */
const KEY_RE = new RegExp(`^${API_KEY_PREFIX}[A-Za-z0-9_-]{43}$`);
const SHOWN_PREFIX_LENGTH = API_KEY_PREFIX.length + 4;
/** last_used_at is written at most this often per key. */
const LAST_USED_EVERY_MS = 60_000;

export function newApiKeySecret(): string {
  return API_KEY_PREFIX + randomBytes(32).toString('base64url');
}

export function hashApiKey(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/** True when `value` has the shape of a key (it may still be wrong, revoked or expired). */
export function looksLikeApiKey(value: string): boolean {
  return KEY_RE.test(value);
}

/** The scopes column, in API_KEY_SCOPES order. Unknown names are dropped (the database refuses them anyway). */
export function parseScopes(column: string): ApiKeyScope[] {
  const named = new Set(column.split(','));
  return API_KEY_SCOPES.filter((s) => named.has(s));
}

function scopesColumn(scopes: readonly ApiKeyScope[]): string {
  const wanted = new Set(scopes);
  return API_KEY_SCOPES.filter((s) => wanted.has(s)).join(',');
}

function keyDto(row: Selectable<ApiKeyTable>): ApiKey {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: parseScopes(row.scopes),
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at ? row.expires_at.toISOString() : null,
    lastUsedAt: row.last_used_at ? row.last_used_at.toISOString() : null,
  };
}

/** The user's keys that still work: not revoked and not expired. */
export async function listApiKeys(trx: Queryable, workspaceId: string, userId: string, now: Date): Promise<ApiKey[]> {
  const rows = await trx
    .selectFrom('api_key')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('user_id', '=', userId)
    .where('revoked_at', 'is', null)
    .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', now)]))
    .orderBy('created_at', 'desc')
    .orderBy('id')
    .execute();
  return rows.map(keyDto);
}

export type CreateApiKeyResult = { ok: true; key: ApiKey; secret: string } | { ok: false; reason: 'too_many' };

export async function createApiKey(
  trx: Trx,
  workspaceId: string,
  userId: string,
  input: { name: string; scopes: readonly ApiKeyScope[]; expiresAt: Date | null },
  now: Date,
): Promise<CreateApiKeyResult> {
  // Locks the user's key rows, so two requests at once cannot both pass the count.
  const open = await trx
    .selectFrom('api_key')
    .select('id')
    .where('workspace_id', '=', workspaceId)
    .where('user_id', '=', userId)
    .where('revoked_at', 'is', null)
    .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', now)]))
    .forUpdate()
    .execute();
  if (open.length >= API_KEY_MAX_PER_USER) return { ok: false, reason: 'too_many' };
  const secret = newApiKeySecret();
  const id = randomUUID();
  await trx
    .insertInto('api_key')
    .values({
      id,
      workspace_id: workspaceId,
      user_id: userId,
      name: input.name,
      key_hash: hashApiKey(secret),
      prefix: secret.slice(0, SHOWN_PREFIX_LENGTH),
      scopes: scopesColumn(input.scopes),
      expires_at: input.expiresAt,
    })
    .execute();
  const row = await trx.selectFrom('api_key').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', id).executeTakeFirstOrThrow();
  return { ok: true, key: keyDto(row), secret };
}

/** False when the user has no such open key in this workspace. */
export async function revokeApiKey(trx: Trx, workspaceId: string, userId: string, id: string, now: Date): Promise<boolean> {
  const res = await trx
    .updateTable('api_key')
    .set({ revoked_at: now })
    .where('workspace_id', '=', workspaceId)
    .where('user_id', '=', userId)
    .where('id', '=', id)
    .where('revoked_at', 'is', null)
    .executeTakeFirst();
  return Number(res.numUpdatedRows) > 0;
}

/** Who a valid key acts for. */
export interface ApiKeyIdentity {
  keyId: string;
  workspaceId: string;
  scopes: ApiKeyScope[];
  user: { id: string; email: string; name: string; image: string | null };
  role: MemberRole;
}

/**
 * The key a program presented, if it is valid: well formed, not revoked, not expired, its user
 * not disabled and still a member of the key's workspace. Notes when it was used.
 *
 * The lookup cannot name a workspace (the key is how the program says which one), so it is the
 * one statement here that looks across workspaces; it matches the key's hash only.
 */
export async function findApiKey(db: Kysely<DB>, secret: string, now: Date): Promise<ApiKeyIdentity | null> {
  if (!looksLikeApiKey(secret)) return null;
  const hash = hashApiKey(secret);
  const row = await acrossWorkspaces({ reason: 'api key: finds the key by the hash of the key a program presented', tables: ['api_key'] }, () =>
    db.selectFrom('api_key').select(['id', 'workspace_id', 'user_id', 'scopes', 'expires_at', 'last_used_at']).where('key_hash', '=', hash).where('revoked_at', 'is', null).executeTakeFirst(),
  );
  if (!row) return null;
  if (row.expires_at && row.expires_at.getTime() <= now.getTime()) return null;
  const access = await userAccess(db, row.user_id);
  // A guest cannot make a key (api/middleware.ts); if one ever existed, it would open nothing.
  if (access.disabled || access.guest) return null;
  const membership = await findMembership(db, row.user_id);
  if (!membership || membership.workspaceId !== row.workspace_id) return null;
  const user = await db.selectFrom('user').select(['id', 'email', 'name', 'image']).where('id', '=', row.user_id).executeTakeFirst();
  if (!user) return null;
  if (!row.last_used_at || now.getTime() - row.last_used_at.getTime() >= LAST_USED_EVERY_MS) {
    await db.updateTable('api_key').set({ last_used_at: now }).where('workspace_id', '=', row.workspace_id).where('id', '=', row.id).execute();
  }
  return {
    keyId: row.id,
    workspaceId: row.workspace_id,
    scopes: parseScopes(row.scopes),
    user: { id: user.id, email: user.email, name: user.name, image: user.image ?? null },
    role: membership.role,
  };
}
