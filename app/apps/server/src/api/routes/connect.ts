/**
 * Connect flows, first-run.md §9.
 *
 * POST /api/connect/instagram/token     body connectInstagramTokenBodySchema -> connectInstagramTokenResponseSchema
 * POST /api/connect/facebook/token      body connectFacebookTokenBodySchema -> connectFacebookTokenResponseSchema
 *                                       (`choose_page` when the token covers several Pages; platforms/facebook.md §2)
 * GET  /api/connect/<oauth id>/start    302 to the provider (state 128-bit, plus PKCE S256 where the provider
 *                                       supports it; stored server-side, bound to the session, 10 min expiry;
 *                                       needs the platform's app credential)
 * GET  /api/connect/<oauth id>/callback exchange the code, read the account, create/update the channel, then
 *                                       302 to APP_URL/channels?connected=<channelId> (or ?error=<code>&message=…)
 * POST /api/connect/sandbox             body connectSandboxBodySchema -> 201 connectSandboxResponseSchema
 *
 * The OAuth connectors are YouTube (Google, with PKCE) and LinkedIn (no PKCE). Each describes its own
 * sign-in in an `OAuthFlow` (connectors/<id>/oauth.ts); the two routes below are the same code for both.
 *
 * Reconnecting an account that is already connected (same external id) replaces its credential and
 * keeps the channel id. Every query names the workspace itself (`workspace_id` in its WHERE):
 * nothing in the database does that for it.
 */
import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  connectFacebookTokenBodySchema,
  connectFacebookTokenResponseSchema,
  connectInstagramTokenBodySchema,
  connectInstagramTokenResponseSchema,
  connectSandboxBodySchema,
  connectSandboxResponseSchema,
  oauthCallbackQuerySchema,
  oauthStartQuerySchema,
  type ConnectorId,
} from '@cloudclipp/shared';
import { connectorRuntimeConfig, createConnectCtx } from '../../connectors/context';
import { linkedinOAuthFlow } from '../../connectors/linkedin/oauth';
import { findPlatformApp, hasClientSecret } from '../../connectors/platform-apps';
import { createOAuthState, createPkcePair, hashState, isWellFormedState, OAUTH_STATE_TTL_SECONDS, type OAuthFlow } from '../../connectors/oauth-state';
import { AccountChoiceNeeded, ConnectorError, type ConnectCtx, type ConnectResult, type JsonObject } from '../../connectors/sdk';
import { youtubeOAuthFlow } from '../../connectors/youtube/oauth';
import { isUuid, retryOnDeadlock, withWorkspaceOn } from '../../db/index';
import { fromCredentialColumns, toCredentialColumns } from '../../vault/index';
import { ProblemError, problems } from '../problem';
import { parseJson, parseQuery, respond } from '../validate';
import type { AppDeps, AppEnv } from '../types';
import { appAccessFor, channelView, ROUTE_CALL_DEADLINE_MS, saveConnectedChannel, type SavedChannel, type SaveChannelInput } from './channels';

/** Every connector that signs in on its platform's consent screen. */
export const OAUTH_FLOWS: readonly OAuthFlow[] = [youtubeOAuthFlow, linkedinOAuthFlow];

// ------------------------------------------------------------------ OAuth state store

/** Kysely shape of `oauth_state` (0003_engine_and_connect.sql), part of `DB` in db/types.ts. */
export type { OAuthStateTable } from '../../db/types';

export const oauthStateAad = (id: string): string => `oauth_state:${id}`;
/** What is sealed with the state row: the PKCE verifier, or null for a flow without PKCE. */
const sealedSchema = z.object({ codeVerifier: z.string().min(43).max(128).nullable() });

/** APP_URL/channels?… (the UI shows the result). Only our own codes and our own fixed messages are put in it. */
function channelsUrl(appUrl: string, params: Record<string, string>): string {
  const u = new URL('/channels', appUrl);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

function noStoreRedirect(c: Context<AppEnv>, location: string): Response {
  c.header('cache-control', 'no-store');
  c.header('referrer-policy', 'no-referrer');
  return c.redirect(location, 302);
}

function connectCtx(deps: AppDeps, c: Context<AppEnv>, connectorId: ConnectorId, app?: ConnectCtx['app']): ConnectCtx {
  return createConnectCtx({
    workspaceId: c.var.workspaceId,
    http: deps.http,
    log: c.var.log.child({ connector: connectorId }),
    signal: AbortSignal.timeout(ROUTE_CALL_DEADLINE_MS),
    config: connectorRuntimeConfig(deps.config),
    now: deps.now,
    ...(app ? { app } : {}),
  });
}

async function saveAndView(deps: AppDeps, input: SaveChannelInput): Promise<SavedChannel & { view: Awaited<ReturnType<typeof channelView>> }> {
  if (!isUuid(input.workspaceId)) throw new Error('workspaceId must be a uuid');
  // Database work only, after the platform has answered. Two connects of the same account at
  // once can meet on the channel's unique key as a deadlock: the transaction then runs again
  // and the loser takes the reconnect path.
  return retryOnDeadlock(deps.dbs.app, async (trx) => {
    const saved = await saveConnectedChannel(trx, deps, input);
    return { ...saved, view: await channelView(trx, deps, saved.row) };
  });
}

function str(info: JsonObject | undefined, key: string): string | null {
  const v = info?.[key];
  return typeof v === 'string' ? v : null;
}

export function connectRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();
  const appUrl = deps.config.APP_URL;

  // ------------------------------------------------------------------ Instagram: pasted token
  r.post('/api/connect/instagram/token', async (c) => {
    const body = await parseJson(c, connectInstagramTokenBodySchema);
    const connectorId: ConnectorId = 'instagram';
    // platforms/instagram.md §3: the owner states the lifetime from the Meta login configuration.
    const tokenExpiresAt = body.tokenLifetimeDays === null ? null : new Date(deps.now().getTime() + body.tokenLifetimeDays * 86_400_000);
    const result = await deps.connectors[connectorId].connect(connectCtx(deps, c, connectorId), { kind: 'token', accessToken: body.accessToken, expiresAt: tokenExpiresAt });
    const saved = await saveAndView(deps, { workspaceId: c.var.workspaceId, connectorId, result, appCredentialId: null });
    const expiresAt = result.credential?.expiresAt ?? null;
    const accountType = str(result.info, 'accountType');
    return respond(c, connectInstagramTokenResponseSchema, {
      channel: saved.view,
      reconnected: saved.reconnected,
      account: {
        username: str(result.info, 'username') ?? result.handle ?? result.displayName,
        accountType: accountType === 'BUSINESS' || accountType === 'MEDIA_CREATOR' ? accountType : null,
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
      },
    });
  });

  // ------------------------------------------------------------------ Facebook: pasted token, then the Page
  r.post('/api/connect/facebook/token', async (c) => {
    const body = await parseJson(c, connectFacebookTokenBodySchema);
    const connectorId: ConnectorId = 'facebook';
    let result: ConnectResult;
    try {
      result = await deps.connectors[connectorId].connect(connectCtx(deps, c, connectorId), { kind: 'token', accessToken: body.accessToken, ...(body.pageId ? { accountId: body.pageId } : {}) });
    } catch (err) {
      // Several Pages and none chosen: the names and ids go back, never a token.
      if (err instanceof AccountChoiceNeeded && err.accounts.length >= 2) return respond(c, connectFacebookTokenResponseSchema, { status: 'choose_page', pages: err.accounts.map((a) => ({ id: a.id, name: a.name })) });
      throw err;
    }
    const saved = await saveAndView(deps, { workspaceId: c.var.workspaceId, connectorId, result, appCredentialId: null });
    const expiresAt = result.credential?.expiresAt ?? null;
    return respond(c, connectFacebookTokenResponseSchema, {
      status: 'connected',
      channel: saved.view,
      reconnected: saved.reconnected,
      page: {
        name: str(result.info, 'pageName') ?? result.displayName,
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
        expiryKnown: result.info?.expiryKnown !== false,
      },
    });
  });

  for (const flow of OAUTH_FLOWS) {
    const connectorId = flow.connectorId;
    const platformName = deps.connectors[connectorId].manifest.name;

    // ---------------------------------------------------------------- OAuth start
    r.get(`/api/connect/${connectorId}/start`, async (c) => {
      // Another website cannot send the owner's browser here: originCheck refuses every /api
      // request that a browser marks as coming from another site (only the callback is exempt).
      const q = parseQuery(c, oauthStartQuerySchema);
      const workspaceId = c.var.workspaceId;
      const now = deps.now();
      // The install's app for this platform (ADR 0009 §2): the owner's, used by every workspace.
      const app = await findPlatformApp(deps.dbs.app, connectorId);
      if (!app || !hasClientSecret(app)) {
        const message = c.var.isOwner
          ? `Add your ${platformName} app (client ID and secret) in Settings → Platform apps first.`
          : `${platformName} is not set up on this Cloudy yet. Ask the owner to add the ${platformName} app.`;
        return noStoreRedirect(c, channelsUrl(appUrl, { error: 'needs_app_credential', message }));
      }
      if (q.reconnectChannelId) {
        const ch = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) =>
          trx.selectFrom('channel').select(['id']).where('workspace_id', '=', workspaceId).where('id', '=', q.reconnectChannelId ?? '').where('connector_id', '=', connectorId).where('deleted_at', 'is', null).executeTakeFirst(),
        );
        if (!ch) return noStoreRedirect(c, channelsUrl(appUrl, { error: 'not_found', message: 'That channel no longer exists.' }));
      }
      const { state, stateHash } = createOAuthState();
      const pkce = flow.pkce ? createPkcePair() : null;
      const redirectUri = flow.redirectUri(appUrl);
      const id = randomUUID();
      const sealed = deps.vault.sealJson({ codeVerifier: pkce?.codeVerifier ?? null }, { aad: oauthStateAad(id) });
      await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
        await trx.deleteFrom('oauth_state').where('workspace_id', '=', workspaceId).where('expires_at', '<', now).execute();
        await trx
          .insertInto('oauth_state')
          .values({
            id,
            workspace_id: workspaceId,
            connector_id: connectorId,
            state_hash: stateHash,
            session_id: c.var.sessionId,
            user_id: c.var.user.id,
            app_credential_id: app.id,
            reconnect_channel_id: q.reconnectChannelId ?? null,
            redirect_uri: redirectUri,
            ...toCredentialColumns(sealed),
            expires_at: new Date(now.getTime() + OAUTH_STATE_TTL_SECONDS * 1000),
          })
          .execute();
      });
      c.var.log.info({ connector: connectorId, oauth_state_id: id }, 'oauth authorization started');
      return noStoreRedirect(c, flow.authorizeUrl({ clientId: app.client_id, redirectUri, state, ...(pkce ? { codeChallenge: pkce.codeChallenge } : {}) }));
    });

    // ---------------------------------------------------------------- OAuth callback
    r.get(`/api/connect/${connectorId}/callback`, async (c) => {
      const q = parseQuery(c, oauthCallbackQuerySchema);
      const workspaceId = c.var.workspaceId;
      const log = c.var.log.child({ connector: connectorId });
      const back = (params: Record<string, string>): Response => noStoreRedirect(c, channelsUrl(appUrl, params));
      const invalid = (): Response => back({ error: 'invalid_state', message: 'This sign-in link is invalid, expired or already used. Start again from Channels.' });

      if (!isWellFormedState(q.state)) return invalid();
      // Single use: the row is deleted whatever happens next (DELETE … RETURNING: of two callbacks
      // with the same state, one gets the row and the other gets nothing). Only a state that was
      // started in this workspace is found.
      const row = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) =>
        trx.deleteFrom('oauth_state').where('workspace_id', '=', workspaceId).where('state_hash', '=', hashState(q.state ?? '')).returningAll().executeTakeFirst(),
      );
      if (!row || row.connector_id !== connectorId) return invalid();
      if (row.session_id !== c.var.sessionId || row.user_id !== c.var.user.id) {
        log.warn({ oauth_state_id: row.id }, 'oauth callback from a different session refused');
        return invalid();
      }
      if (row.expires_at.getTime() <= deps.now().getTime()) return back({ error: 'state_expired', message: 'The sign-in took longer than 10 minutes. Start again from Channels.' });
      if (q.error) {
        return back(
          flow.cancelledErrors.includes(q.error)
            ? { error: 'access_denied', message: `${flow.provider} sign-in was cancelled.` }
            : { error: 'oauth_error', message: `${flow.provider} could not complete the sign-in. Try again.` },
        );
      }
      if (!q.code) return back({ error: 'missing_code', message: `${flow.provider} did not return an authorization code. Try again.` });

      const opened = sealedSchema.safeParse(deps.vault.openJson(fromCredentialColumns(row), { aad: oauthStateAad(row.id) }));
      if (!opened.success || (flow.pkce && opened.data.codeVerifier === null)) return invalid();
      try {
        const app = await appAccessFor(deps, row.app_credential_id);
        const result = await deps.connectors[connectorId].connect(connectCtx(deps, c, connectorId, app), {
          kind: 'oauth_code',
          code: q.code,
          redirectUri: row.redirect_uri,
          ...(opened.data.codeVerifier !== null ? { codeVerifier: opened.data.codeVerifier } : {}),
        });
        const saved = await saveAndView(deps, { workspaceId, connectorId, result, appCredentialId: row.app_credential_id, reconnectChannelId: row.reconnect_channel_id });
        log.info({ channel_id: saved.row.id, reconnected: saved.reconnected }, `${connectorId} channel connected`);
        return back({ connected: saved.row.id, ...(saved.reconnected ? { reconnected: '1' } : {}) });
      } catch (err) {
        if (err instanceof ConnectorError) {
          log.warn({ kind: err.kind, platform_code: err.platformCode ?? null, detail: err.userMessage }, `${connectorId} connect failed`);
          // The code only: the message can hold text the platform wrote, and an address is kept in
          // browser history and proxy logs. The screen has its own words for each code.
          return back({ error: err.kind });
        }
        if (err instanceof ProblemError) return back({ error: err.code ?? 'connect_failed' });
        log.error({ err }, `${connectorId} connect failed unexpectedly`);
        return back({ error: 'connect_failed', message: 'Connecting the channel failed. Check the server log and try again.' });
      }
    });
  }

  // ------------------------------------------------------------------ Sandbox
  r.post('/api/connect/sandbox', async (c) => {
    if (!deps.config.ENABLE_SANDBOX) throw problems.notFound('Endpoint');
    const body = await parseJson(c, connectSandboxBodySchema);
    const connectorId: ConnectorId = 'sandbox';
    const options: JsonObject = { profile: body.profile, idempotency: body.idempotency, ...(body.displayName ? { displayName: body.displayName } : {}) };
    const result = await deps.connectors[connectorId].connect(connectCtx(deps, c, connectorId), { kind: 'none', options });
    const saved = await saveAndView(deps, { workspaceId: c.var.workspaceId, connectorId, result, appCredentialId: null });
    return respond(c, connectSandboxResponseSchema, { channel: saved.view }, 201);
  });

  return r;
}
