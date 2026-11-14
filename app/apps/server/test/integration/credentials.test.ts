import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { withWorkspaceOn } from '../../src/db/index';
import { credentialLockPurpose, insertCredential, readCredential, replaceCredentialSecret, tokenSecretSchema } from '../../src/vault/credentials';
import { credentialLockPurpose as engineCredentialLockPurpose } from '../../src/engine/credentials';
import { Vault } from '../../src/vault/index';
import { useTestDatabase } from '../helpers/db';
import { createWorkspace } from '../helpers/fixtures';

const tdb = useTestDatabase();

describe('credential rows', () => {
  it('stores secrets encrypted, reads them back, and refreshes with compare-and-set', async () => {
    const { dbs } = tdb();
    const vault = new Vault({ current: randomBytes(32) });
    const ws = await createWorkspace(dbs.owner);
    const id = await withWorkspaceOn(dbs.app, ws, (trx) =>
      insertCredential(trx, vault, {
        workspaceId: ws,
        ownerKind: 'channel',
        ownerId: null,
        kind: 'token',
        secret: { accessToken: 'IGQV-secret-token' },
        expiresAt: new Date(Date.now() + 60 * 86400_000),
      }),
    );

    const raw = await dbs.owner.selectFrom('credential').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    // BLOB columns come back as Buffers, byte for byte.
    expect(Buffer.isBuffer(raw.ciphertext)).toBe(true);
    expect(raw.nonce).toHaveLength(12);
    expect(raw.dek_nonce).toHaveLength(12);
    expect(raw.ciphertext.toString('utf8')).not.toContain('IGQV');
    expect(raw.key_id).toBe(vault.keyId);
    expect(raw.version).toBe(1);

    // The engine reads it by id + workspace.
    const opened = await readCredential(dbs.worker, vault, ws, id, tokenSecretSchema);
    expect(opened?.secret.accessToken).toBe('IGQV-secret-token');
    expect(opened?.expiresAt).toBeInstanceOf(Date);

    // Another workspace cannot reach it. On Postgres row-level security hid the row; here every
    // statement of vault/credentials.ts carries the caller's workspace_id next to the id, so a
    // caller that owns another workspace finds nothing, changes nothing, and gets no token.
    const other = await createWorkspace(dbs.owner);
    expect(await withWorkspaceOn(dbs.app, other, (trx) => readCredential(trx, vault, other, id, tokenSecretSchema))).toBeNull();
    expect(await withWorkspaceOn(dbs.app, other, (trx) => replaceCredentialSecret(trx, vault, { workspaceId: other, credentialId: id, secret: { accessToken: 'stolen' } }))).toBe(false);
    expect(await withWorkspaceOn(dbs.app, other, (trx) => replaceCredentialSecret(trx, vault, { workspaceId: other, credentialId: id, secret: { accessToken: 'stolen' }, expectedVersion: 1 }))).toBe(false);
    const untouched = await dbs.owner.selectFrom('credential').select(['workspace_id', 'version', 'ciphertext']).where('id', '=', id).executeTakeFirstOrThrow();
    expect(untouched.workspace_id).toBe(ws);
    expect(untouched.version).toBe(1);
    expect(untouched.ciphertext.equals(raw.ciphertext)).toBe(true);

    // Single-flight refresh: compare-and-set on version.
    expect(await replaceCredentialSecret(dbs.worker, vault, { workspaceId: ws, credentialId: id, secret: { accessToken: 'new' }, expectedVersion: 1 })).toBe(true);
    expect(await replaceCredentialSecret(dbs.worker, vault, { workspaceId: ws, credentialId: id, secret: { accessToken: 'stale' }, expectedVersion: 1 })).toBe(false);
    const after = await readCredential(dbs.worker, vault, ws, id, tokenSecretSchema);
    expect(after?.secret.accessToken).toBe('new');
    expect(after?.version).toBe(2);

    // A ciphertext copied onto another row does not decrypt (bound to its credential id).
    const id2 = await withWorkspaceOn(dbs.app, ws, (trx) =>
      insertCredential(trx, vault, { workspaceId: ws, ownerKind: 'app', ownerId: null, kind: 'client_secret', secret: { clientSecret: 'x' } }),
    );
    await dbs.owner
      .updateTable('credential')
      .set({ ciphertext: raw.ciphertext, nonce: raw.nonce, wrapped_dek: raw.wrapped_dek, dek_nonce: raw.dek_nonce })
      .where('id', '=', id2)
      .execute();
    await expect(readCredential(dbs.worker, vault, ws, id2, tokenSecretSchema)).rejects.toThrow(/could not be decrypted/);
  });

  it('names the refresh lock of a credential the same way for every caller', () => {
    const id = '0b9f3c52-6a57-4f0e-9d3b-0f6f0e0f7a11';
    // One name per credential, usable as a named-lock purpose (lower case, no colon, at most 64).
    expect(credentialLockPurpose(id)).toBe(`credential.${id}`);
    // The engine refreshes under the lock of the very same name (engine.md §11.4: single flight across both).
    expect(engineCredentialLockPurpose(id)).toBe(credentialLockPurpose(id));
    expect(credentialLockPurpose(id)).toMatch(/^[a-z0-9][a-z0-9_.-]{0,63}$/);
    expect(() => credentialLockPurpose('not-an-id')).toThrow(/uuid/);
  });
});
