/**
 * Owner platform apps (Settings → Platform apps), first-run.md §8.
 *
 * GET    /api/app-credentials             -> listAppCredentialsResponseSchema (never the secret: hasSecret only)
 * PUT    /api/app-credentials/:platform   body putAppCredentialBodySchema -> putAppCredentialResponseSchema
 * DELETE /api/app-credentials/:platform   -> 204 (409 while channels use it)
 *
 * The client secret is stored with the vault as a `credential` (owner_kind 'app', kind
 * 'client_secret', AAD credential:<id>); the API never returns it. Every query names the
 * workspace itself (`workspace_id` in its WHERE): nothing in the database does that for it.
 */
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import {
  APP_CREDENTIAL_PLATFORMS,
  appCredentialPlatformSchema,
  listAppCredentialsResponseSchema,
  putAppCredentialBodySchema,
  putAppCredentialResponseSchema,
  type AppCredential,
  type AppCredentialPlatform,
} from '@cloudclipp/shared';
import { oauthCallbackPath } from '@cloudclipp/shared/connectors-extra/index';
import type { AppCredentialRow } from '../../db/types';
import { isUuid, retryOnDeadlock, withWorkspaceOn } from '../../db/index';
import { insertCredential, replaceCredentialSecret } from '../../vault/credentials';
import { problems } from '../problem';
import { parseJson, respond } from '../validate';
import type { AppDeps, AppEnv } from '../types';

function toDto(row: AppCredentialRow): AppCredential {
  return {
    id: row.id,
    platform: row.platform as AppCredentialPlatform,
    mode: row.mode,
    clientId: row.client_id,
    label: row.label,
    hasSecret: row.secret_credential_id !== null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function platformParam(raw: string): AppCredentialPlatform {
  const p = appCredentialPlatformSchema.safeParse(raw);
  if (!p.success) throw problems.notFound('Platform app');
  return p.data;
}

/**
 * Redirect URIs the owner registers in their platform app (copy buttons in Settings): the one this
 * install uses (APP_URL) first, then the dev (Vite, 5173) and built (PORT) variants from the guide.
 */
function redirectUrisFor(deps: Pick<AppDeps, 'config'>, platform: AppCredentialPlatform): string[] {
  const path = oauthCallbackPath(platform);
  const candidates = [new URL(path, deps.config.APP_URL).toString(), `http://localhost:5173${path}`, `http://localhost:${deps.config.PORT}${path}`];
  return [...new Set(candidates)];
}

export function appCredentialRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();

  r.get('/api/app-credentials', async (c) => {
    const workspaceId = c.var.workspaceId;
    const rows = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) =>
      trx.selectFrom('app_credential').selectAll().where('workspace_id', '=', workspaceId).orderBy('platform').execute(),
    );
    const redirectUris: Record<string, string[]> = {};
    for (const p of APP_CREDENTIAL_PLATFORMS) redirectUris[p] = redirectUrisFor(deps, p);
    return respond(c, listAppCredentialsResponseSchema, {
      items: rows.filter((row) => appCredentialPlatformSchema.safeParse(row.platform).success).map(toDto),
      redirectUris,
    });
  });

  r.put('/api/app-credentials/:platform', async (c) => {
    const platform = platformParam(c.req.param('platform'));
    const body = await parseJson(c, putAppCredentialBodySchema);
    const workspaceId = c.var.workspaceId;
    if (!isUuid(workspaceId)) throw new Error('workspaceId must be a uuid');
    // Database work only. Two first-time saves of the same platform at once can meet on the
    // unique key (workspace_id, platform) as a deadlock: the transaction then runs again and
    // takes the update path.
    const row = await retryOnDeadlock(deps.dbs.app, async (trx) => {
      const existing = await trx.selectFrom('app_credential').selectAll().where('workspace_id', '=', workspaceId).where('platform', '=', platform).forUpdate().executeTakeFirst();
      if (existing) {
        let secretId = existing.secret_credential_id;
        if (body.clientSecret !== undefined) {
          if (secretId) {
            await replaceCredentialSecret(trx, deps.vault, { workspaceId, credentialId: secretId, secret: { clientSecret: body.clientSecret } });
          } else {
            secretId = await insertCredential(trx, deps.vault, { workspaceId, ownerKind: 'app', ownerId: existing.id, kind: 'client_secret', secret: { clientSecret: body.clientSecret } });
          }
        }
        // No UPDATE … RETURNING on MariaDB: update, then read back. The row is held FOR UPDATE.
        await trx
          .updateTable('app_credential')
          .set({ client_id: body.clientId, secret_credential_id: secretId, ...(body.label !== undefined ? { label: body.label } : {}) })
          .where('workspace_id', '=', workspaceId)
          .where('id', '=', existing.id)
          .execute();
        return trx.selectFrom('app_credential').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', existing.id).executeTakeFirstOrThrow();
      }
      if (body.clientSecret === undefined) {
        throw problems.badRequest('Paste the client secret too.', { code: 'invalid_request', errors: [{ path: 'clientSecret', message: 'Required for a new app.' }] });
      }
      const id = randomUUID();
      const secretId = await insertCredential(trx, deps.vault, { workspaceId, ownerKind: 'app', ownerId: id, kind: 'client_secret', secret: { clientSecret: body.clientSecret } });
      return trx
        .insertInto('app_credential')
        .values({ id, workspace_id: workspaceId, platform, mode: 'byo', client_id: body.clientId, secret_credential_id: secretId, label: body.label ?? null })
        .returningAll()
        .executeTakeFirstOrThrow();
    });
    c.var.log.info({ platform, app_credential_id: row.id }, 'platform app saved');
    return respond(c, putAppCredentialResponseSchema, { appCredential: toDto(row) });
  });

  r.delete('/api/app-credentials/:platform', async (c) => {
    const platform = platformParam(c.req.param('platform'));
    const workspaceId = c.var.workspaceId;
    await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
      const existing = await trx.selectFrom('app_credential').selectAll().where('workspace_id', '=', workspaceId).where('platform', '=', platform).forUpdate().executeTakeFirst();
      if (!existing) throw problems.notFound('Platform app');
      const users = await trx
        .selectFrom('channel')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('workspace_id', '=', workspaceId)
        .where('app_credential_id', '=', existing.id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      const n = Number(users?.n ?? 0);
      if (n > 0) {
        throw problems.conflict(`${n} connected channel${n === 1 ? '' : 's'} use this app. Remove ${n === 1 ? 'it' : 'them'} first.`, { code: 'app_credential_in_use', extra: { channels: n } });
      }
      // Removed channels keep their row (ledger) but no longer need the app.
      await trx.updateTable('channel').set({ app_credential_id: null }).where('workspace_id', '=', workspaceId).where('app_credential_id', '=', existing.id).execute();
      // The app first, then its secret: the foreign key from the app to its secret is ON DELETE RESTRICT.
      await trx.deleteFrom('app_credential').where('workspace_id', '=', workspaceId).where('id', '=', existing.id).execute();
      if (existing.secret_credential_id) await trx.deleteFrom('credential').where('workspace_id', '=', workspaceId).where('id', '=', existing.secret_credential_id).execute();
    });
    return c.body(null, 204);
  });

  return r;
}
