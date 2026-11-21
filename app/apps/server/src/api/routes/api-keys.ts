/**
 * API keys (ADR 0011): the signed-in user's own keys, on Settings → API keys.
 *
 * GET    /api/api-keys      -> listApiKeysResponseSchema (open keys only: not revoked, not expired)
 * POST   /api/api-keys      body createApiKeyBodySchema -> 201 createApiKeyResponseSchema (the key, shown once)
 * DELETE /api/api-keys/:id  -> 204 (revoked at once)
 *
 * None of these accept a key (they have no `keyScope`): only the signed-in browser manages keys.
 * Every user manages their own keys only; the owner does not see other users' keys.
 */
import { Hono } from 'hono';
import { API_KEY_MAX_PER_USER, createApiKeyBodySchema, createApiKeyResponseSchema, listApiKeysResponseSchema } from '@cloudclipp/shared';
import { createApiKey, listApiKeys, revokeApiKey } from '../../auth/api-keys';
import { withWorkspaceOn } from '../../db/index';
import { problems } from '../problem';
import type { AppDeps, AppEnv } from '../types';
import { parseJson, respond, uuidParam } from '../validate';

const DAY_MS = 24 * 60 * 60 * 1000;

export function apiKeyRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();

  r.get('/api/api-keys', async (c) => {
    const workspaceId = c.var.workspaceId;
    const keys = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => listApiKeys(trx, workspaceId, c.var.user.id, deps.now()));
    return respond(c, listApiKeysResponseSchema, { keys });
  });

  r.post('/api/api-keys', async (c) => {
    const body = await parseJson(c, createApiKeyBodySchema);
    const workspaceId = c.var.workspaceId;
    const now = deps.now();
    const expiresAt = body.expiresInDays ? new Date(now.getTime() + body.expiresInDays * DAY_MS) : null;
    const res = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => createApiKey(trx, workspaceId, c.var.user.id, { name: body.name, scopes: body.scopes, expiresAt }, now));
    if (!res.ok) {
      throw problems.conflict(`You can have at most ${API_KEY_MAX_PER_USER} API keys. Revoke one you no longer use first.`, { code: 'too_many_keys' });
    }
    c.var.log.info({ api_key_id: res.key.id, scopes: res.key.scopes }, 'api key created');
    return respond(c, createApiKeyResponseSchema, { key: res.key, secret: res.secret }, 201);
  });

  r.delete('/api/api-keys/:id', async (c) => {
    const id = uuidParam(c, 'id');
    const workspaceId = c.var.workspaceId;
    const revoked = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => revokeApiKey(trx, workspaceId, c.var.user.id, id, deps.now()));
    if (!revoked) throw problems.notFound('API key');
    c.var.log.info({ api_key_id: id }, 'api key revoked');
    return c.body(null, 204);
  });

  return r;
}
