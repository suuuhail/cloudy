/**
 * Credential rows on top of the vault: store and read secrets for channels and owner apps.
 *
 * Secrets are JSON (e.g. `{ accessToken, refreshToken }`) sealed with AAD `credential:<id>`.
 * Works with any Kysely handle or transaction: an API `withWorkspace()` transaction (connect
 * flows) or an engine transaction (refresh). Every statement here carries `workspace_id` next to
 * the id; nothing in the database limits a query to one workspace, so always pass the workspace
 * id you own.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { CredentialKind, CredentialOwnerKind } from '@cloudclipp/shared';
import { isUuid, type Queryable } from '../db/index';
import { credentialAad, fromCredentialColumns, toCredentialColumns, type Vault } from './index';

/**
 * The purpose of the named lock that makes a credential refresh single-flight (engine.md §11.4):
 * `withNamedLock(db, credentialLockPurpose(id), …)`. A request (api/routes/channels.ts) and the
 * engine (engine/credentials.ts) must take the lock by this one name, or the two could refresh
 * the same token at once. The lock is held on its own connection around the platform call; the
 * compare-and-set on `version` in replaceCredentialSecret() is the backstop if it is ever lost.
 */
export function credentialLockPurpose(credentialId: string): string {
  if (!isUuid(credentialId)) throw new Error('credentialLockPurpose: the credential id must be a uuid');
  // The same text as engine/credentials.ts credentialLockPurpose(); test/integration/credentials.test.ts holds the two together.
  return `credential.${credentialId}`;
}

/** Shape of a stored token secret. Connectors may store extra fields. */
export const tokenSecretSchema = z.looseObject({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).optional(),
  tokenType: z.string().optional(),
  scope: z.string().optional(),
});
export type TokenSecret = z.infer<typeof tokenSecretSchema>;

export const clientSecretSchema = z.object({ clientSecret: z.string().min(1) });
export type ClientSecret = z.infer<typeof clientSecretSchema>;

export interface StoreCredentialInput {
  workspaceId: string;
  ownerKind: CredentialOwnerKind;
  ownerId: string | null;
  kind: CredentialKind;
  secret: unknown;
  expiresAt?: Date | null;
  refreshAfter?: Date | null;
}

/** Inserts a new credential row and returns its id. */
export async function insertCredential(db: Queryable, vault: Vault, input: StoreCredentialInput): Promise<string> {
  const id = randomUUID();
  const sealed = vault.sealJson(input.secret, { aad: credentialAad(id) });
  await db
    .insertInto('credential')
    .values({
      id,
      workspace_id: input.workspaceId,
      owner_kind: input.ownerKind,
      owner_id: input.ownerId,
      kind: input.kind,
      ...toCredentialColumns(sealed),
      expires_at: input.expiresAt ?? null,
      refresh_after: input.refreshAfter ?? null,
    })
    .execute();
  return id;
}

/**
 * Replaces the secret of an existing credential and bumps its version. With `expectedVersion`, the
 * update is a compare-and-set (engine.md §11.4 single-flight refresh) and returns false when another
 * writer got there first.
 */
export async function replaceCredentialSecret(
  db: Queryable,
  vault: Vault,
  input: {
    workspaceId: string;
    credentialId: string;
    secret: unknown;
    expiresAt?: Date | null;
    refreshAfter?: Date | null;
    expectedVersion?: number;
  },
): Promise<boolean> {
  const sealed = vault.sealJson(input.secret, { aad: credentialAad(input.credentialId) });
  let q = db
    .updateTable('credential')
    .set((eb) => ({
      ...toCredentialColumns(sealed),
      expires_at: input.expiresAt ?? null,
      refresh_after: input.refreshAfter ?? null,
      last_refresh_error: null,
      version: eb('version', '+', 1),
    }))
    .where('id', '=', input.credentialId)
    .where('workspace_id', '=', input.workspaceId);
  if (input.expectedVersion !== undefined) q = q.where('version', '=', input.expectedVersion);
  const res = await q.executeTakeFirst();
  return Number(res.numUpdatedRows) === 1;
}

export interface OpenedCredential<T> {
  id: string;
  kind: CredentialKind;
  version: number;
  expiresAt: Date | null;
  refreshAfter: Date | null;
  secret: T;
}

/** Reads and decrypts a credential, validating the secret with `schema`. Never log the result. */
export async function readCredential<T>(
  db: Queryable,
  vault: Vault,
  workspaceId: string,
  credentialId: string,
  schema: z.ZodType<T>,
): Promise<OpenedCredential<T> | null> {
  const row = await db
    .selectFrom('credential')
    .selectAll()
    .where('id', '=', credentialId)
    .where('workspace_id', '=', workspaceId)
    .executeTakeFirst();
  if (!row) return null;
  const raw = vault.openJson(fromCredentialColumns(row), { aad: credentialAad(row.id) });
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error(`credential ${row.id} has an unexpected shape`);
  return {
    id: row.id,
    kind: row.kind,
    version: row.version,
    expiresAt: row.expires_at,
    refreshAfter: row.refresh_after,
    secret: parsed.data,
  };
}
