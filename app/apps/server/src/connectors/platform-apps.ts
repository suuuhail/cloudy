/**
 * The install's platform apps (ADR 0009 §2): the owner's Google and LinkedIn apps, one per
 * platform, entered in Settings → Platform apps and used by the channels of every workspace.
 *
 * The table `platform_app` has no workspace_id: the apps belong to the install, and a channel of
 * any workspace points at one by its id (`channel.app_credential_id`). Only the owner's routes
 * change them (api/routes/app-credentials.ts); everything else only reads.
 *
 * The client secret is sealed by the vault inside the row, with AAD `credential:<secret_id>`.
 * Migration 0006 copied the sealed secrets of the old per-workspace rows as they were, keeping that
 * AAD, so nothing had to be decrypted or re-entered. A new or replaced secret gets a new
 * secret_id. The secret is opened only when a connector asks for it (`getClientSecret`), and it
 * never leaves the server.
 */
import { randomUUID } from 'node:crypto';
import type { Queryable } from '../db/index';
import type { PlatformAppRow } from '../db/types';
import { clientSecretSchema } from '../vault/credentials';
import { credentialAad, type SealedSecret, type Vault } from '../vault/index';
import type { AppCredentialAccess } from './sdk';

/** The columns that hold a sealed client secret, all set or all null (platform_app_secret_ck). */
export interface SealedSecretColumns {
  secret_id: string;
  secret_ciphertext: Buffer;
  secret_nonce: Buffer;
  secret_wrapped_dek: Buffer;
  secret_dek_nonce: Buffer;
  secret_key_id: string;
}

/** Seals a client secret for a platform_app row, under a fresh secret id. */
export function sealClientSecret(vault: Vault, clientSecret: string): SealedSecretColumns {
  const secretId = randomUUID();
  const sealed = vault.sealJson({ clientSecret }, { aad: credentialAad(secretId) });
  return {
    secret_id: secretId,
    secret_ciphertext: sealed.ciphertext,
    secret_nonce: sealed.nonce,
    secret_wrapped_dek: sealed.wrappedDek,
    secret_dek_nonce: sealed.dekNonce,
    secret_key_id: sealed.keyId,
  };
}

function sealedOf(row: Pick<PlatformAppRow, 'secret_id' | 'secret_ciphertext' | 'secret_nonce' | 'secret_wrapped_dek' | 'secret_dek_nonce' | 'secret_key_id'>): { secretId: string; sealed: SealedSecret } | null {
  const { secret_id, secret_ciphertext, secret_nonce, secret_wrapped_dek, secret_dek_nonce, secret_key_id } = row;
  if (!secret_id || !secret_ciphertext || !secret_nonce || !secret_wrapped_dek || !secret_dek_nonce || !secret_key_id) return null;
  return { secretId: secret_id, sealed: { ciphertext: secret_ciphertext, nonce: secret_nonce, wrappedDek: secret_wrapped_dek, dekNonce: secret_dek_nonce, keyId: secret_key_id } };
}

/** Opens the client secret of a row; null when the row has none. Throws when the seal does not open. */
export function openClientSecret(vault: Vault, row: Pick<PlatformAppRow, 'secret_id' | 'secret_ciphertext' | 'secret_nonce' | 'secret_wrapped_dek' | 'secret_dek_nonce' | 'secret_key_id'>): string | null {
  const s = sealedOf(row);
  if (!s) return null;
  return clientSecretSchema.parse(vault.openJson(s.sealed, { aad: credentialAad(s.secretId) })).clientSecret;
}

/** True when the row holds a client secret. */
export function hasClientSecret(row: Pick<PlatformAppRow, 'secret_id'>): boolean {
  return row.secret_id !== null;
}

/** The install's app for a platform, if the owner has entered one. */
export async function findPlatformApp(db: Queryable, platform: string): Promise<PlatformAppRow | undefined> {
  return db.selectFrom('platform_app').selectAll().where('platform', '=', platform).executeTakeFirst();
}

/**
 * Access to a platform app for a connector, by its id, whichever workspace the channel is in. The
 * secret is opened only when `getClientSecret()` is called. `missing` builds the error for an app
 * that is gone or has no secret: the routes answer with a problem, the engine with a plain error.
 */
export async function appCredentialAccess(db: Queryable, vault: Vault, appId: string, missing: (what: 'app' | 'secret') => Error = defaultMissing): Promise<AppCredentialAccess> {
  const row = await db.selectFrom('platform_app').selectAll().where('id', '=', appId).executeTakeFirst();
  if (!row) throw missing('app');
  return {
    id: row.id,
    clientId: row.client_id,
    async getClientSecret() {
      const secret = openClientSecret(vault, row);
      if (secret === null) throw missing('secret');
      return secret;
    },
  };
}

function defaultMissing(what: 'app' | 'secret'): Error {
  return new Error(what === 'app' ? 'the platform app is missing' : 'the platform app has no client secret saved');
}
