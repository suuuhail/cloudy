/**
 * Regression test from the M1 review: platforms/youtube.md §7 "Store a new refresh token if Google returns one. Never discard
 * the old one if the response omits it", through the API refresh route (POST
 * /api/channels/:id/refresh) and on a definite `invalid_grant`.
 */
import { describe, expect, it } from 'vitest';
import { toJson } from '../../src/db/index';
import { insertCredential, readCredential, tokenSecretSchema } from '../../src/vault/credentials';
import { FakePlatform, formOf } from '../connectors/fake-platform';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, jsonInit, signUp } from '../helpers/fixtures';

const tdb = useTestDatabase();
const REFRESH = '1//review-refresh-token-keep-me';

describe('YouTube refresh through the API', () => {
  it('keeps the refresh token when Google omits it, and never drops it on invalid_grant', async () => {
    const t = tdb();
    const google = new FakePlatform();
    const ta = createTestApp(t, { fetch: google.fetch });
    const cookie = await signUp(ta);
    const me = (await (await ta.app.request('/api/me', { headers: { cookie } })).json()) as { workspace: { id: string } };
    const ws = me.workspace.id;
    const put = await ta.app.request('/api/app-credentials/youtube', jsonInit(ta.deps, 'PUT', { clientId: 'cid.apps.googleusercontent.com', clientSecret: 'GOCSPX-review' }, cookie));
    expect(put.status).toBe(200);
    const app = await t.dbs.owner.selectFrom('platform_app').select('id').where('platform', '=', 'youtube').executeTakeFirstOrThrow();
    const credId = await insertCredential(t.dbs.owner, ta.deps.vault, {
      workspaceId: ws,
      ownerKind: 'channel',
      ownerId: null,
      kind: 'oauth',
      secret: { accessToken: 'ya29.old', refreshToken: REFRESH },
      expiresAt: new Date(Date.now() + 60_000),
    });
    const ch = await t.dbs.owner
      .insertInto('channel')
      .values({ workspace_id: ws, connector_id: 'youtube', external_id: 'UCreview', display_name: 'YT', credential_id: credId, app_credential_id: app.id, settings: toJson({}) })
      .returning('id')
      .executeTakeFirstOrThrow();

    google.on('POST', '/token', (call) => {
      expect(formOf(call).get('refresh_token')).toBe(REFRESH);
      return { json: { access_token: 'ya29.new', expires_in: 3599, token_type: 'Bearer' } };
    });
    const r1 = await ta.app.request(`/api/channels/${ch.id}/refresh`, jsonInit(ta.deps, 'POST', {}, cookie));
    expect(r1.status).toBe(200);
    let cred = await readCredential(t.dbs.owner, ta.deps.vault, ws, credId, tokenSecretSchema);
    expect(cred?.secret).toMatchObject({ accessToken: 'ya29.new', refreshToken: REFRESH });

    google.on('POST', '/token', { status: 400, json: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } });
    const r2 = await ta.app.request(`/api/channels/${ch.id}/refresh`, jsonInit(ta.deps, 'POST', {}, cookie));
    expect(r2.status).toBe(422);
    cred = await readCredential(t.dbs.owner, ta.deps.vault, ws, credId, tokenSecretSchema);
    expect(cred?.secret.refreshToken).toBe(REFRESH);
    const row = await t.dbs.owner.selectFrom('channel').select(['health']).where('id', '=', ch.id).executeTakeFirstOrThrow();
    expect(row.health).toBe('needs_reconnect');
    // No secret in the problem body.
    expect(JSON.stringify(await r2.json())).not.toContain(REFRESH);
  });
});
