import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { withWorkspaceOn } from '../../src/db/index';
import { insertCredential, readCredential, replaceCredentialSecret, tokenSecretSchema } from '../../src/vault/credentials';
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
    expect(raw.ciphertext.toString('utf8')).not.toContain('IGQV');
    expect(raw.key_id).toBe(vault.keyId);
    expect(raw.version).toBe(1);

    // The worker role (engine) reads it by id + workspace.
    const opened = await readCredential(dbs.worker, vault, ws, id, tokenSecretSchema);
    expect(opened?.secret.accessToken).toBe('IGQV-secret-token');

    // Another workspace cannot see it through the app role.
    const other = await createWorkspace(dbs.owner);
    expect(await withWorkspaceOn(dbs.app, other, (trx) => readCredential(trx, vault, ws, id, tokenSecretSchema))).toBeNull();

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
});
