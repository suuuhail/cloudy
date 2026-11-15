/**
 * The install's platform apps (Settings → Platform apps), first-run.md §8 and ADR 0009 §2.
 *
 * GET    /api/app-credentials             -> listAppCredentialsResponseSchema (never the secret: hasSecret only)
 * PUT    /api/app-credentials/:platform   body putAppCredentialBodySchema -> putAppCredentialResponseSchema
 * DELETE /api/app-credentials/:platform   -> 204 (409 while channels use it)
 *
 * **The owner only.** The apps belong to the install and every workspace's channels connect
 * through them; for any other user these routes do not exist (404, as for an unknown endpoint).
 * The client secret is sealed by the vault inside the `platform_app` row
 * (connectors/platform-apps.ts); the API never returns it.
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
import { hasClientSecret, sealClientSecret } from '../../connectors/platform-apps';
import { acrossWorkspaces, retryOnDeadlock } from '../../db/index';
import { isDuplicateKey } from '../../db/errors';
import type { PlatformAppRow } from '../../db/types';
import { requireOwner } from '../middleware';
import { problems } from '../problem';
import { parseJson, respond } from '../validate';
import type { AppDeps, AppEnv } from '../types';

function toDto(row: PlatformAppRow): AppCredential {
  return {
    id: row.id,
    platform: row.platform as AppCredentialPlatform,
    mode: 'byo',
    clientId: row.client_id,
    label: row.label,
    hasSecret: hasClientSecret(row),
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
    requireOwner(c);
    const rows = await deps.dbs.app.selectFrom('platform_app').selectAll().orderBy('platform').execute();
    const redirectUris: Record<string, string[]> = {};
    for (const p of APP_CREDENTIAL_PLATFORMS) redirectUris[p] = redirectUrisFor(deps, p);
    return respond(c, listAppCredentialsResponseSchema, {
      items: rows.filter((row) => appCredentialPlatformSchema.safeParse(row.platform).success).map(toDto),
      redirectUris,
    });
  });

  r.put('/api/app-credentials/:platform', async (c) => {
    requireOwner(c);
    const platform = platformParam(c.req.param('platform'));
    const body = await parseJson(c, putAppCredentialBodySchema);
    const sealed = body.clientSecret !== undefined ? sealClientSecret(deps.vault, body.clientSecret) : undefined;
    // Database work only. Two first-time saves of the same platform at once meet on the unique
    // key (platform): the loser runs again and takes the update path.
    const save = () =>
      retryOnDeadlock(deps.dbs.app, async (trx) => {
        const existing = await trx.selectFrom('platform_app').selectAll().where('platform', '=', platform).forUpdate().executeTakeFirst();
        if (existing) {
          // No UPDATE … RETURNING on MariaDB: update, then read back. The row is held FOR UPDATE.
          await trx
            .updateTable('platform_app')
            .set({ client_id: body.clientId, ...(sealed ?? {}), ...(body.label !== undefined ? { label: body.label } : {}) })
            .where('id', '=', existing.id)
            .execute();
          return trx.selectFrom('platform_app').selectAll().where('id', '=', existing.id).executeTakeFirstOrThrow();
        }
        if (!sealed) {
          throw problems.badRequest('Paste the client secret too.', { code: 'invalid_request', errors: [{ path: 'clientSecret', message: 'Required for a new app.' }] });
        }
        const id = randomUUID();
        await trx
          .insertInto('platform_app')
          .values({ id, platform, client_id: body.clientId, label: body.label ?? null, ...sealed })
          .execute();
        return trx.selectFrom('platform_app').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
      });
    let row: PlatformAppRow;
    try {
      row = await save();
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
      row = await save();
    }
    c.var.log.info({ platform, app_credential_id: row.id }, 'platform app saved');
    return respond(c, putAppCredentialResponseSchema, { appCredential: toDto(row) });
  });

  r.delete('/api/app-credentials/:platform', async (c) => {
    requireOwner(c);
    const platform = platformParam(c.req.param('platform'));
    await retryOnDeadlock(deps.dbs.app, async (trx) => {
      const existing = await trx.selectFrom('platform_app').selectAll().where('platform', '=', platform).forUpdate().executeTakeFirst();
      if (!existing) throw problems.notFound('Platform app');
      // Every user's channels connect through this app, so they are counted in every workspace.
      const users = await acrossWorkspaces({ reason: 'platform apps: counts the live channels of every workspace that use the app the owner removes', tables: ['channel'] }, () =>
        trx
          .selectFrom('channel')
          .select((eb) => eb.fn.countAll<number>().as('n'))
          .where('app_credential_id', '=', existing.id)
          .where('deleted_at', 'is', null)
          .executeTakeFirst(),
      );
      const n = Number(users?.n ?? 0);
      if (n > 0) {
        throw problems.conflict(`${n} connected channel${n === 1 ? '' : 's'} use this app. ${n === 1 ? 'It has' : 'They have'} to be removed first.`, {
          code: 'app_credential_in_use',
          extra: { channels: n },
        });
      }
      // Removed channels keep their row (ledger) but no longer need the app.
      await acrossWorkspaces({ reason: 'platform apps: unlinks the removed channels of every workspace from the app the owner removes', tables: ['channel'] }, () =>
        trx.updateTable('channel').set({ app_credential_id: null }).where('app_credential_id', '=', existing.id).execute(),
      );
      // Open sign-ins through the app go with it (oauth_state_platform_app_fk is ON DELETE CASCADE).
      await trx.deleteFrom('platform_app').where('id', '=', existing.id).execute();
    });
    return c.body(null, 204);
  });

  return r;
}
