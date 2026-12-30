/**
 * Upgrading an install that already runs (ADR 0009): 0006 on a database that 0001–0005 built and
 * the single owner has used. The owner's platform app moves to the install-wide `platform_app`
 * with the same id and its sealed client secret copied as it was, so:
 *
 * - the vault still opens the secret, with the same key, and nothing has to be re-entered;
 * - the owner's channels and open sign-ins keep pointing at the app, by the same id;
 * - no workspace holds an app secret any more, and the old table is gone;
 * - the owner stays the owner, and a second account now needs an invite.
 */
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../../src/config/paths';
import { appCredentialAccess, openClientSecret } from '../../src/connectors/platform-apps';
import { createDatabases, toJson, type Databases } from '../../src/db/index';
import { migrate } from '../../src/db/migrate';
import { credentialAad, toCredentialColumns, Vault } from '../../src/vault/index';
import { createEmptyTestDatabase, type EmptyTestDatabase } from '../helpers/db';

const cleanup: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const fn of cleanup.reverse()) await fn().catch(() => undefined);
});

describe('0006 on an install the single owner already uses', () => {
  it('keeps the owner’s platform app, its secret, its channels and the owner', async () => {
    const db: EmptyTestDatabase = await createEmptyTestDatabase();
    cleanup.push(() => db.drop());
    // The files up to 0005, as the install had them.
    const before = await mkdtemp(join(tmpdir(), 'cloudy-0005-'));
    cleanup.push(() => rm(before, { recursive: true, force: true }));
    for (const f of (await readdir(MIGRATIONS_DIR)).filter((n) => n.endsWith('.sql') && n < '0006')) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
    expect((await migrate(db.url, { dir: before })).applied).toHaveLength(5);

    const dbs: Databases = createDatabases(db.url);
    cleanup.push(() => dbs.destroy());
    const o = dbs.app;
    const vault = Vault.fromBase64(randomBytes(32).toString('base64'));

    // What the single owner had: their account, workspace, YouTube app with its sealed secret, a
    // channel connected through it, and a sign-in under way.
    const owner = randomBytes(16).toString('hex');
    await sql`insert into \`user\` (id, name, email, emailVerified) values (${owner}, 'Owner', 'owner@example.com', 0)`.execute(o);
    const ws = randomUUID();
    await sql`insert into workspace (id, name) values (${ws}, 'Owner workspace')`.execute(o);
    await sql`insert into member (workspace_id, user_id, role) values (${ws}, ${owner}, 'owner')`.execute(o);
    const secretId = randomUUID();
    const sealed = toCredentialColumns(vault.sealJson({ clientSecret: 'GOCSPX-kept' }, { aad: credentialAad(secretId) }));
    await sql`insert into credential (id, workspace_id, owner_kind, kind, ciphertext, nonce, wrapped_dek, dek_nonce, key_id)
              values (${secretId}, ${ws}, 'app', 'client_secret', ${sealed.ciphertext}, ${sealed.nonce}, ${sealed.wrapped_dek}, ${sealed.dek_nonce}, ${sealed.key_id})`.execute(o);
    const appId = randomUUID();
    await sql`insert into app_credential (id, workspace_id, platform, client_id, secret_credential_id, label)
              values (${appId}, ${ws}, 'youtube', 'owner-client-id', ${secretId}, 'My Google app')`.execute(o);
    const channelId = randomUUID();
    await sql`insert into channel (id, workspace_id, connector_id, external_id, display_name, app_credential_id, settings)
              values (${channelId}, ${ws}, 'youtube', 'UC-owner', 'Owner channel', ${appId}, ${toJson({})})`.execute(o);
    const session = randomBytes(16).toString('hex');
    await sql`insert into session (id, expiresAt, token, updatedAt, userId) values (${session}, ${new Date(Date.now() + 3600_000)}, ${randomBytes(16).toString('hex')}, ${new Date()}, ${owner})`.execute(o);
    await sql`insert into oauth_state (workspace_id, connector_id, state_hash, session_id, user_id, app_credential_id, redirect_uri, ciphertext, nonce, wrapped_dek, dek_nonce, key_id, expires_at)
              values (${ws}, 'youtube', ${randomBytes(32).toString('hex')}, ${session}, ${owner}, ${appId}, 'https://x/cb', ${sealed.ciphertext}, ${sealed.nonce}, ${sealed.wrapped_dek}, ${sealed.dek_nonce}, ${sealed.key_id}, ${new Date(Date.now() + 600_000)})`.execute(o);

    // The upgrade.
    // Later files (0008 onwards) come along; they do not touch what 0006 moved.
    expect((await migrate(db.url, { dir: MIGRATIONS_DIR })).applied).toEqual(['0006_invited_users.sql', '0008_api_keys.sql', '0009_campaign_details.sql', '0010_api_key_campaigns_scope.sql', '0011_clip_submissions.sql', '0012_take_back.sql', '0013_facebook_submissions.sql', '0014_free_files_and_retention.sql', '0016_guest_demo.sql']);

    const app = await o.selectFrom('platform_app').selectAll().executeTakeFirstOrThrow();
    expect({ id: app.id, platform: app.platform, client_id: app.client_id, label: app.label, secret_id: app.secret_id }).toEqual({
      id: appId,
      platform: 'youtube',
      client_id: 'owner-client-id',
      label: 'My Google app',
      secret_id: secretId,
    });
    expect(openClientSecret(vault, app)).toBe('GOCSPX-kept');
    // The channel finds its app (and secret) by the same id, from any workspace.
    const access = await appCredentialAccess(o, vault, appId);
    expect(await access.getClientSecret()).toBe('GOCSPX-kept');
    expect((await o.selectFrom('channel').select('app_credential_id').where('workspace_id', '=', ws).where('id', '=', channelId).executeTakeFirstOrThrow()).app_credential_id).toBe(appId);
    expect(await o.selectFrom('oauth_state').select('app_credential_id').where('workspace_id', '=', ws).execute()).toEqual([{ app_credential_id: appId }]);

    // No workspace holds an app secret, and the old table is gone.
    expect(await o.selectFrom('credential').select('id').where('workspace_id', '=', ws).execute()).toEqual([]);
    const tables = await sql<{ n: number }>`select count(*) as n from information_schema.tables where table_schema = database() and table_name = 'app_credential'`.execute(o);
    expect(Number(tables.rows[0]?.n)).toBe(0);

    // The owner stays the owner; a second account needs an invite.
    expect((await o.selectFrom('install_owner').select('user_id').executeTakeFirstOrThrow()).user_id).toBe(owner);
    await expect(sql`insert into \`user\` (id, name, email, emailVerified) values (${randomBytes(16).toString('hex')}, 'Second', 'second@example.com', 0)`.execute(o)).rejects.toThrow(/needs an invite/);
  });
});
