/**
 * Connectors and channels, first-run.md §8. Also exports the helpers the connect routes share
 * (channel DTO, saving a connected channel, the single-flight refresh, route contexts).
 *
 * GET    /api/connectors              -> listConnectorsResponseSchema (manifests via settingsJsonSchema(); setup status;
 *                                       a guest of the demo sees only the Sandbox, ADR 0023)
 * GET    /api/channels                -> listChannelsResponseSchema (health, token expiry, quota)
 * DELETE /api/channels/:id            -> 204, soft delete; 409 while deliveries are active or in flight
 * POST   /api/channels/:id/refresh    -> channelResponseSchema (force a token refresh)
 * POST   /api/channels/:id/check      -> channelCheckResponseSchema (connector.probe())
 * GET    /api/channels/:id/places?q=  -> placeSearchResponseSchema (connector.searchPlaces() with the places used
 *                                       before, platforms/instagram.md §4a; no `q`: suggestions only)
 * GET    /api/channels/:id/audio?type=&q= -> audioSearchResponseSchema (connector.searchAudio(), platforms/
 *                                       instagram.md §4b; no `q`: the platform's trending tracks)
 *
 * Platform-agnostic: everything platform-specific comes from the connector manifest, the connector
 * operations and the CONNECTOR_SETUP data. Every query names the workspace itself (`workspace_id`
 * in its WHERE): nothing in the database does that for it.
 */
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import {
  channelCheckResponseSchema,
  channelResponseSchema,
  isConnectorId,
  listChannelsResponseSchema,
  listConnectorsResponseSchema,
  audioSearchQuerySchema,
  audioSearchResponseSchema,
  placeSearchQuerySchema,
  placeSearchResponseSchema,
  sandboxPlatform,
  settingsJsonSchema,
  type Channel,
  type ChannelHealth,
  type ConnectorId,
  type ConnectorInfo,
  type Quota,
  type RateBucketDef,
} from '@cloudclipp/shared';
import { CONNECTOR_SETUP, nextMidnightInZone, startOfDayInZone } from '@cloudclipp/shared/connectors-extra/index';
import { appCredentialAccess, channelRefFromRow, connectorRuntimeConfig, createCtx, createRefreshCtx } from '../../connectors/context';
import { listConnectors } from '../../connectors/registry';
import { ConnectorError, type AppCredentialAccess, type ConnectResult, type Connector, type CredentialSecret, type Ctx, type KnownPlace } from '../../connectors/sdk';
import { noAnswerFromPlatform } from '../../connectors/http';
import { retryOnDeadlock, toJson, withNamedLock, withWorkspaceOn, type Trx } from '../../db/index';
import type { ChannelRow, JsonObject, RateBucketRow } from '../../db/types';
import { emitEvent } from '../../events/index';
import type { Logger } from '../../log';
import {
  credentialLockPurpose,
  insertCredential,
  readCredential,
  replaceCredentialSecret,
  tokenSecretSchema,
  type TokenSecret,
} from '../../vault/credentials';
import { problems, ProblemError } from '../problem';
import { parseQuery, respond, uuidParam } from '../validate';
import type { AppDeps, AppEnv } from '../types';

const MINUTE = 60_000;
/** Deadline for connect / check / refresh calls made from a request. */
export const ROUTE_CALL_DEADLINE_MS = 30_000;
/** A token used by a route call must stay valid this long (deadline + 5 min, engine.md §8 step 3). */
const TOKEN_MIN_VALIDITY_MS = ROUTE_CALL_DEADLINE_MS + 5 * MINUTE;
/**
 * How long a request waits for another refresh of the same credential to finish (the named lock
 * of vault/credentials.ts credentialLockPurpose): the longest a refresh call may take, plus the
 * time to save its result.
 */
const REFRESH_LOCK_WAIT_MS = ROUTE_CALL_DEADLINE_MS + 5_000;

/** Delivery states that block deleting a channel (anything that may still publish, or needs a decision). */
const ACTIVE_DELIVERY_STATES = [
  'awaiting_approval',
  'changes_requested',
  'scheduled',
  'preparing',
  'ready',
  'blocked',
  'publishing',
  'retry_wait',
  'paused',
  'needs_review',
  'partially_published',
] as const;
const IN_FLIGHT_STATES = ['preparing', 'publishing'] as const;

const OK_HEALTH: readonly ChannelHealth[] = ['healthy', 'expiring'];

export function connectorFor(deps: Pick<AppDeps, 'connectors'>, connectorId: string): Connector {
  if (!isConnectorId(connectorId)) throw new ProblemError(500, 'Unknown connector', { detail: `This channel uses an unknown connector (${connectorId}).`, code: 'unknown_connector' });
  return deps.connectors[connectorId];
}

// ================================================================================================
// DTOs: health, token expiry and quota
// ================================================================================================

function plural(op: string): string {
  return /(s|sh|ch|x)$/.test(op) ? `${op}es` : `${op}s`;
}

function quotaLabel(def: RateBucketDef): string {
  if (def.kind === 'calendar') return `${plural(def.op)} today`;
  if (def.kind === 'rolling' && def.windowSeconds) return `${plural(def.op)} in ${Math.round(def.windowSeconds / 3600)} h`;
  return plural(def.op);
}

/** The bucket shown on the channel card: the manifest's first rate bucket (engine.md §11.2 scope keys). */
function quotaBucketFor(connector: Connector, row: Pick<ChannelRow, 'id' | 'app_credential_id'>): { def: RateBucketDef; key: string } | null {
  const def = connector.manifest.rate[0];
  if (!def) return null;
  if (def.scope === 'channel') return { def, key: `chan:${row.id}:${def.op}` };
  if (def.scope === 'app') return row.app_credential_id ? { def, key: `app:${row.app_credential_id}:${def.op}` } : null;
  return null;
}

function quotaFrom(def: RateBucketDef, bucket: Pick<RateBucketRow, 'capacity' | 'tokens' | 'used' | 'window_start' | 'blocked_until'> | undefined, now: Date): Quota {
  const total = bucket?.capacity ?? def.capacity;
  let used = 0;
  let resetAt: Date | null = null;
  if (def.kind === 'calendar') {
    const tz = def.resetTz ?? 'UTC';
    const start = startOfDayInZone(now, tz);
    used = bucket && bucket.window_start && bucket.window_start.getTime() >= start.getTime() ? Number(bucket.used) : 0;
    resetAt = nextMidnightInZone(now, tz);
  } else if (def.kind === 'rolling') {
    used = bucket ? Number(bucket.used) : 0;
  } else {
    used = bucket ? Math.max(0, total - Math.floor(Number(bucket.tokens))) : 0;
    resetAt = bucket?.blocked_until ?? null;
  }
  return { used, total, resetAt: resetAt ? resetAt.toISOString() : null, label: quotaLabel(def) };
}

/**
 * Health shown to the owner: the stored health, turned into `expiring` when a long-lived token
 * (no OAuth refresh) is inside its warning window (manifest token policy, e.g. 14 days).
 */
function displayHealth(connector: Connector, row: Pick<ChannelRow, 'health' | 'health_reason'>, tokenExpiresAt: Date | null, now: Date): { health: ChannelHealth; reason: string | null } {
  const stored = row.health;
  if (stored !== 'healthy' || !tokenExpiresAt) return { health: stored, reason: row.health_reason };
  const leftMs = tokenExpiresAt.getTime() - now.getTime();
  if (leftMs <= 0) return { health: 'needs_reconnect', reason: 'The access token expired. Reconnect the channel.' };
  const warn = Math.max(0, ...(connector.manifest.token.warnBeforeExpirySeconds ?? []));
  if (warn > 0 && leftMs <= warn * 1000) {
    const days = Math.max(1, Math.round(leftMs / (24 * 60 * MINUTE)));
    return { health: 'expiring', reason: `The access token expires in about ${days} day${days === 1 ? '' : 's'}.` };
  }
  return { health: stored, reason: row.health_reason };
}

/** Only long-lived tokens get a countdown; OAuth access tokens renew themselves every hour. */
function shownTokenExpiry(connector: Connector, expiresAt: Date | null): Date | null {
  return connector.manifest.token.refresh === 'oauth_refresh' ? null : expiresAt;
}

export function toChannelDto(row: ChannelRow, view: { health: ChannelHealth; healthReason: string | null; tokenExpiresAt: Date | null; quota: Quota | null }): Channel {
  return {
    id: row.id,
    connectorId: row.connector_id as ConnectorId,
    externalId: row.external_id,
    displayName: row.display_name,
    handle: row.handle,
    avatarUrl: row.avatar_url,
    health: view.health,
    healthReason: view.healthReason,
    tokenExpiresAt: view.tokenExpiresAt ? view.tokenExpiresAt.toISOString() : null,
    quota: view.quota,
    settings: row.settings ?? {},
    capabilities: row.capabilities ?? {},
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** Channel DTOs for rows of one workspace (one credential and one bucket query for all). */
export async function channelViews(trx: Trx, deps: Pick<AppDeps, 'connectors' | 'now'>, rows: readonly ChannelRow[]): Promise<Channel[]> {
  if (rows.length === 0) return [];
  const now = deps.now();
  const credIds = rows.map((r) => r.credential_id).filter((v): v is string => v !== null);
  const workspaceIds = [...new Set(rows.map((r) => r.workspace_id))];
  const creds = credIds.length
    ? await trx.selectFrom('credential').select(['id', 'expires_at']).where('workspace_id', 'in', workspaceIds).where('id', 'in', credIds).execute()
    : [];
  // rate_bucket has no workspace_id: its keys are built from these rows' own channel and app ids.
  const keys = rows.map((r) => (isConnectorId(r.connector_id) ? quotaBucketFor(deps.connectors[r.connector_id], r)?.key : undefined)).filter((k): k is string => k !== undefined);
  const buckets = keys.length
    ? await trx.selectFrom('rate_bucket').select(['scope_key', 'capacity', 'tokens', 'used', 'window_start', 'blocked_until']).where('scope_key', 'in', keys).execute()
    : [];
  return rows.map((row) => {
    const connector = connectorFor(deps, row.connector_id);
    const expiresAt = creds.find((c) => c.id === row.credential_id)?.expires_at ?? null;
    const qb = quotaBucketFor(connector, row);
    const quota = qb ? quotaFrom(qb.def, buckets.find((b) => b.scope_key === qb.key), now) : null;
    const h = displayHealth(connector, row, expiresAt, now);
    return toChannelDto(row, { health: h.health, healthReason: h.reason, tokenExpiresAt: shownTokenExpiry(connector, expiresAt), quota });
  });
}

export async function channelView(trx: Trx, deps: Pick<AppDeps, 'connectors' | 'now'>, row: ChannelRow): Promise<Channel> {
  const [view] = await channelViews(trx, deps, [row]);
  if (!view) throw new Error('channel view missing');
  return view;
}

// ================================================================================================
// Saving a connected channel (create, or reconnect keeping the channel id)
// ================================================================================================

function toCredentialSecret(s: TokenSecret): CredentialSecret {
  const json = JSON.parse(JSON.stringify(s)) as JsonObject;
  const out: CredentialSecret = { accessToken: s.accessToken };
  for (const [k, v] of Object.entries(json)) if (k !== 'accessToken') out[k] = v;
  return out;
}

export interface SaveChannelInput {
  workspaceId: string;
  connectorId: ConnectorId;
  result: ConnectResult;
  appCredentialId: string | null;
  /** When reconnecting a specific channel: its id (the external id must match). */
  reconnectChannelId?: string | null;
}

export interface SavedChannel {
  row: ChannelRow;
  reconnected: boolean;
}

export class ChannelMismatchError extends ProblemError {
  constructor() {
    super(409, 'Different account', { detail: 'You signed in to a different account than the channel you are reconnecting. Nothing was changed.', code: 'channel_mismatch' });
  }
}

export class MissingRefreshTokenError extends ProblemError {
  constructor() {
    super(422, 'No refresh token', {
      detail: 'The platform did not return a refresh token, so the connection would stop working within the hour. Remove CloudClipp from your account permissions and connect again.',
      code: 'no_refresh_token',
    });
  }
}

/**
 * first-run.md §9: create the channel, or, when the same external id is already connected, update
 * its credential and details and keep the channel id (reconnect). An OAuth reconnect that returns
 * no refresh token keeps the saved one (platforms/youtube.md §7).
 */
export async function saveConnectedChannel(trx: Trx, deps: Pick<AppDeps, 'vault' | 'connectors'>, input: SaveChannelInput): Promise<SavedChannel> {
  const { workspaceId, connectorId, result } = input;
  const connector = deps.connectors[connectorId];
  const existing = await trx
    .selectFrom('channel')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('connector_id', '=', connectorId)
    .where('external_id', '=', result.externalId)
    .where('deleted_at', 'is', null)
    .forUpdate()
    .executeTakeFirst();
  if (input.reconnectChannelId && existing?.id !== input.reconnectChannelId) throw new ChannelMismatchError();

  let secret = result.credential?.secret ?? null;
  if (result.credential && connector.manifest.token.refresh === 'oauth_refresh' && !secret?.refreshToken) {
    const old = existing?.credential_id ? await readCredential(trx, deps.vault, workspaceId, existing.credential_id, tokenSecretSchema) : null;
    if (!old?.secret.refreshToken) throw new MissingRefreshTokenError();
    secret = { ...(secret ?? { accessToken: '' }), refreshToken: old.secret.refreshToken };
  }

  if (existing) {
    let credentialId = existing.credential_id;
    if (result.credential && secret) {
      if (credentialId) {
        await replaceCredentialSecret(trx, deps.vault, { workspaceId, credentialId, secret, expiresAt: result.credential.expiresAt, refreshAfter: result.credential.refreshAfter });
      } else {
        credentialId = await insertCredential(trx, deps.vault, {
          workspaceId,
          ownerKind: 'channel',
          ownerId: existing.id,
          kind: result.credential.kind,
          secret,
          expiresAt: result.credential.expiresAt,
          refreshAfter: result.credential.refreshAfter,
        });
      }
    }
    // No UPDATE … RETURNING on MariaDB: update, then read the row back. `existing` is held FOR
    // UPDATE, so the re-read sees exactly what was written.
    await trx
      .updateTable('channel')
      .set({
        display_name: result.displayName,
        handle: result.handle,
        avatar_url: result.avatarUrl,
        credential_id: credentialId,
        app_credential_id: input.appCredentialId,
        connector_version: connector.manifest.version,
        capabilities: toJson(result.capabilities),
        settings: toJson({ ...(existing.settings ?? {}), ...result.settings }),
        health: 'healthy',
        health_reason: null,
      })
      .where('workspace_id', '=', workspaceId)
      .where('id', '=', existing.id)
      .execute();
    const row = await trx.selectFrom('channel').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', existing.id).executeTakeFirstOrThrow();
    if (!OK_HEALTH.includes(existing.health)) {
      await emitEvent(trx, {
        workspaceId,
        type: 'channel.recovered',
        subjectKind: 'channel',
        subjectId: row.id,
        payload: { channelId: row.id, connectorId, health: 'healthy', previousHealth: existing.health, reason: 'reconnected' },
      });
    }
    return { row, reconnected: true };
  }

  const channelId = randomUUID();
  const credentialId =
    result.credential && secret
      ? await insertCredential(trx, deps.vault, {
          workspaceId,
          ownerKind: 'channel',
          ownerId: channelId,
          kind: result.credential.kind,
          secret,
          expiresAt: result.credential.expiresAt,
          refreshAfter: result.credential.refreshAfter,
        })
      : null;
  const row = await trx
    .insertInto('channel')
    .values({
      id: channelId,
      workspace_id: workspaceId,
      connector_id: connectorId,
      connector_version: connector.manifest.version,
      external_id: result.externalId,
      display_name: result.displayName,
      handle: result.handle,
      avatar_url: result.avatarUrl,
      app_credential_id: input.appCredentialId,
      credential_id: credentialId,
      capabilities: toJson(result.capabilities),
      settings: toJson(result.settings),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  return { row, reconnected: false };
}

// ================================================================================================
// Credentials from a request: app access, single-flight refresh, connector contexts
// ================================================================================================

/**
 * The install's platform app of a channel (ADR 0009 §2), with the secret decrypted on demand. The
 * app is the same for every workspace; a missing app or secret is a problem the user can act on.
 */
export async function appAccessFor(deps: Pick<AppDeps, 'dbs' | 'vault'>, appCredentialId: string): Promise<AppCredentialAccess> {
  return appCredentialAccess(deps.dbs.app, deps.vault, appCredentialId, (what) =>
    what === 'app'
      ? problems.conflict('The platform app this channel uses is missing. The owner adds it in Settings → Platform apps.', { code: 'needs_app_credential' })
      : new ConnectorError('permission_missing', 'The platform app has no client secret saved. The owner adds it in Settings → Platform apps.'),
  );
}

async function setHealth(trx: Trx, row: Pick<ChannelRow, 'id' | 'workspace_id' | 'health' | 'connector_id'>, health: ChannelHealth, reason: string | null): Promise<void> {
  await trx.updateTable('channel').set({ health, health_reason: reason }).where('workspace_id', '=', row.workspace_id).where('id', '=', row.id).execute();
  const wasOk = OK_HEALTH.includes(row.health);
  const isOk = OK_HEALTH.includes(health);
  if (wasOk !== isOk) {
    await emitEvent(trx, {
      workspaceId: row.workspace_id,
      type: isOk ? 'channel.recovered' : 'channel.unhealthy',
      subjectKind: 'channel',
      subjectId: row.id,
      payload: { channelId: row.id, connectorId: row.connector_id, health, previousHealth: row.health, ...(reason ? { reason } : {}) },
    });
  }
}

export interface FreshAccessToken {
  accessToken: string;
  refreshed: boolean;
  expiresAt: Date | null;
}

/**
 * Single-flight credential refresh (engine.md §11.4) from a request: the named lock of the
 * credential (vault/credentials.ts credentialLockPurpose, the one the engine takes), re-read,
 * refresh only when forced or about to expire, compare-and-set write. A definite refusal
 * (auth_revoked / permission_missing) marks the channel needs_reconnect; a transient failure the
 * platform answered changes nothing but `last_refresh_error`, and one it never answered (no
 * connection, the proxy down) changes nothing at all (ADR 0020).
 *
 * The lock lives on a connection of its own and is kept alive while the platform answers. No
 * transaction is open during the platform call (the server closes a connection that is silent
 * for 20 s): the credential is read, the call is made, and the result is saved in a short
 * transaction of its own. The compare-and-set on `version` is what keeps a token from being
 * overwritten should the lock ever be lost.
 */
export async function refreshChannelCredential(
  deps: Pick<AppDeps, 'dbs' | 'vault' | 'http' | 'config' | 'connectors' | 'now'>,
  channel: ChannelRow,
  log: Logger,
  opts: { force: boolean; minValidityMs?: number },
): Promise<FreshAccessToken> {
  const connector = connectorFor(deps, channel.connector_id);
  const credentialId = channel.credential_id;
  const workspaceId = channel.workspace_id;
  if (!credentialId) throw problems.conflict('This channel has no saved credential. Reconnect it.', { code: 'no_credential' });
  type Out = { ok: true; token: FreshAccessToken } | { ok: false; error: ConnectorError };
  const db = deps.dbs.app;
  const currentChannel = () => db.selectFrom('channel').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', channel.id).executeTakeFirst();
  const noRefresh = connector.manifest.token.refresh === 'none';
  if (!opts.force || noRefresh) {
    // A token that is still good needs no lock (the engine reads it the same way, engine/credentials.ts).
    const cred = await readCredential(db, deps.vault, workspaceId, credentialId, tokenSecretSchema);
    if (!cred) throw new ConnectorError('auth_revoked', 'The channel credential is missing. Reconnect it.');
    const fresh = cred.expiresAt === null || cred.expiresAt.getTime() - deps.now().getTime() > (opts.minValidityMs ?? 0);
    if (fresh || noRefresh) return { accessToken: cred.secret.accessToken, refreshed: false, expiresAt: cred.expiresAt };
  }
  const held = await withNamedLock(
    db,
    credentialLockPurpose(credentialId),
    async (lock): Promise<Out> => {
      // 1. Re-read under the lock (single statements, no transaction left open).
      const cred = await readCredential(db, deps.vault, workspaceId, credentialId, tokenSecretSchema);
      if (!cred) return { ok: false, error: new ConnectorError('auth_revoked', 'The channel credential is missing. Reconnect it.') };
      const now = deps.now();
      const fresh = cred.expiresAt === null || cred.expiresAt.getTime() - now.getTime() > (opts.minValidityMs ?? 0);
      if ((!opts.force && fresh) || noRefresh) {
        return { ok: true, token: { accessToken: cred.secret.accessToken, refreshed: false, expiresAt: cred.expiresAt } };
      }
      const before = await currentChannel();
      const app = channel.app_credential_id ? await appCredentialAccess(db, deps.vault, channel.app_credential_id) : undefined;
      const rctx = createRefreshCtx({
        channel: channelRefFromRow(before ?? channel),
        http: deps.http,
        log,
        signal: AbortSignal.timeout(ROUTE_CALL_DEADLINE_MS),
        config: connectorRuntimeConfig(deps.config),
        now: deps.now,
        ...(app ? { app } : {}),
      });
      // 2. The platform call, with no transaction open. If the lock was lost before anything was
      // sent, nothing is sent. Once the request is out it is left to finish: its answer may hold
      // a rotated refresh token, and the compare-and-set below decides whether it is saved.
      lock.throwIfLost();
      let refreshed;
      try {
        refreshed = await connector.refresh(rctx, { kind: cred.kind, secret: toCredentialSecret(cred.secret), expiresAt: cred.expiresAt, refreshAfter: cred.refreshAfter });
      } catch (err) {
        if (!(err instanceof ConnectorError)) throw err;
        const definite = err.kind === 'auth_revoked' || err.kind === 'permission_missing';
        if (definite || !noAnswerFromPlatform(err)) {
          await retryOnDeadlock(db, async (trx) => {
            await trx.updateTable('credential').set({ last_refresh_error: err.userMessage }).where('workspace_id', '=', workspaceId).where('id', '=', credentialId).execute();
            if (definite) await setHealth(trx, before ?? channel, 'needs_reconnect', err.userMessage);
          });
        }
        log.warn({ channel_id: channel.id, kind: err.kind }, 'credential refresh failed');
        return { ok: false, error: err };
      }
      // 3. Save in one short transaction. Database work only, so a deadlock runs it again: the
      // new token is in memory and must not be lost to one.
      const c = refreshed.credential;
      return retryOnDeadlock(db, async (trx): Promise<Out> => {
        const written = await replaceCredentialSecret(trx, deps.vault, { workspaceId, credentialId, secret: c.secret, expiresAt: c.expiresAt, refreshAfter: c.refreshAfter, expectedVersion: cred.version });
        if (!written) {
          const again = await readCredential(trx, deps.vault, workspaceId, credentialId, tokenSecretSchema);
          if (!again) return { ok: false, error: new ConnectorError('auth_revoked', 'The channel credential is missing. Reconnect it.') };
          return { ok: true, token: { accessToken: again.secret.accessToken, refreshed: false, expiresAt: again.expiresAt } };
        }
        if (before && !OK_HEALTH.includes(before.health) && before.health !== 'degraded') await setHealth(trx, before, 'healthy', null);
        log.info({ channel_id: channel.id, expires_at: c.expiresAt ? c.expiresAt.toISOString() : null }, 'credential refreshed');
        return { ok: true, token: { accessToken: c.secret.accessToken, refreshed: true, expiresAt: c.expiresAt } };
      });
    },
    { waitMs: REFRESH_LOCK_WAIT_MS },
  );
  // Another refresh of this credential held the lock for the whole wait. Nothing was sent.
  if (!held.acquired) throw problems.conflict('This channel is being refreshed right now. Try again in a moment.', { code: 'refresh_in_progress' });
  const out = held.value;
  if (!out.ok) throw out.error;
  return out.token;
}

/** A connector Ctx for a request (check / probe). `getAccessToken` refreshes single-flight when needed. */
export async function routeCtx(deps: AppDeps, channel: ChannelRow, log: Logger): Promise<Ctx> {
  const app = channel.app_credential_id ? await appAccessFor(deps, channel.app_credential_id) : undefined;
  // Same rule as the engine (engine/credentials.ts getAccessToken): a channel of a `connect: 'none'`
  // connector (Sandbox) has no credential and gets an empty token; any other channel needs one.
  const noCredential = !channel.credential_id && connectorFor(deps, channel.connector_id).manifest.connect === 'none';
  return createCtx({
    channel: channelRefFromRow(channel),
    http: deps.http,
    log,
    signal: AbortSignal.timeout(ROUTE_CALL_DEADLINE_MS),
    config: connectorRuntimeConfig(deps.config),
    now: deps.now,
    media: deps.media.helpersFor(channel.workspace_id),
    getAccessToken: async () =>
      noCredential ? '' : (await refreshChannelCredential(deps, channel, log, { force: false, minValidityMs: TOKEN_MIN_VALIDITY_MS })).accessToken,
    ...(app ? { app } : {}),
  });
}

async function loadChannel(deps: AppDeps, workspaceId: string, id: string): Promise<ChannelRow> {
  const row = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) =>
    trx.selectFrom('channel').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', id).where('deleted_at', 'is', null).executeTakeFirst(),
  );
  if (!row) throw problems.notFound('Channel');
  return row;
}

// ================================================================================================
// GET /api/connectors
// ================================================================================================

async function connectorInfos(deps: AppDeps, isOwner: boolean): Promise<ConnectorInfo[]> {
  // The install's platform apps (ADR 0009 §2): one per platform, the same for every workspace.
  const apps = await deps.dbs.app.selectFrom('platform_app').select(['platform', 'secret_id']).execute();
  return listConnectors({ sandboxEnabled: deps.config.ENABLE_SANDBOX })
    .map((c) => deps.connectors[c.manifest.id])
    .map((c) => {
      const m = c.manifest;
      const setup = CONNECTOR_SETUP[m.id];
      const issues: ConnectorInfo['setup']['issues'] = [];
      if (m.appCredential === 'required' && !apps.some((a) => a.platform === m.id && a.secret_id !== null)) {
        issues.push({
          code: 'needs_app_credential',
          message: isOwner
            ? `Add your ${m.name} app (client ID and secret) in Settings → Platform apps.`
            : `${m.name} is not set up on this Cloudy yet. Ask the owner to add the ${m.name} app.`,
        });
      }
      if (setup.mediaPublicUrl && !deps.config.MEDIA_PUBLIC_URL) {
        issues.push({ code: 'needs_media_public_url', message: `${m.name} downloads media from a public link. Set MEDIA_PUBLIC_URL (see docs/guides/public-media-tunnel.md).` });
      }
      const apiVersion = setup.apiVersionConfigKey ? { ...m.apiVersion, value: deps.config[setup.apiVersionConfigKey] } : { ...m.apiVersion };
      return {
        id: m.id,
        name: m.name,
        version: m.version,
        connect: m.connect,
        appCredential: m.appCredential,
        scopes: [...m.scopes],
        postTypes: m.postTypes.map((t) => ({ id: t.id, label: t.label, media: { min: t.media.min, max: t.media.max, kinds: [...t.media.kinds] } })),
        capabilities: { ...m.capabilities },
        text: { maxChars: m.text.maxChars, counting: m.text.counting, fields: m.text.fields.map((f) => ({ ...f })) },
        mediaRules: Object.fromEntries(Object.entries(m.mediaRules).map(([k, v]) => [k, JSON.parse(JSON.stringify(v)) as Record<string, unknown>])),
        settingsJsonSchema: settingsJsonSchema(m.id),
        idempotency: m.idempotency,
        apiVersion,
        setup: { ready: issues.length === 0, issues },
      };
    });
}

// ================================================================================================
// routes
// ================================================================================================

export function channelRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();

  r.get('/api/connectors', async (c) => {
    const items = await connectorInfos(deps, c.var.isOwner);
    // Which platforms this Cloudy is set up for is not a visitor's business.
    return respond(c, listConnectorsResponseSchema, { items: c.var.guest ? items.filter((i) => i.id === sandboxPlatform.id) : items });
  });

  r.get('/api/channels', async (c) => {
    // Channels of connectors that are not offered (the Sandbox when ENABLE_SANDBOX is off) are hidden.
    const offered = new Set<string>(listConnectors({ sandboxEnabled: deps.config.ENABLE_SANDBOX }).map((k) => k.manifest.id));
    const workspaceId = c.var.workspaceId;
    const items = await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
      // `id` settles the order of two channels created in the same millisecond.
      const rows = await trx.selectFrom('channel').selectAll().where('workspace_id', '=', workspaceId).where('deleted_at', 'is', null).orderBy('created_at', 'asc').orderBy('id', 'asc').execute();
      return channelViews(trx, deps, rows.filter((row) => offered.has(row.connector_id)));
    });
    return respond(c, listChannelsResponseSchema, { items });
  });

  r.delete('/api/channels/:id', async (c) => {
    const id = uuidParam(c, 'id');
    const workspaceId = c.var.workspaceId;
    await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
      const row = await trx.selectFrom('channel').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', id).where('deleted_at', 'is', null).forUpdate().executeTakeFirst();
      if (!row) throw problems.notFound('Channel');
      // A shared lock on the channel's active deliveries, so the engine cannot move one while this
      // decides. MariaDB spells it LOCK IN SHARE MODE (it has no FOR SHARE). The workspace
      // condition also lets the read go through the delivery index that starts with it.
      const active = await trx
        .selectFrom('delivery')
        .select(['state'])
        .where('workspace_id', '=', workspaceId)
        .where('channel_id', '=', id)
        .where('state', 'in', [...ACTIVE_DELIVERY_STATES])
        .modifyEnd(sql`lock in share mode`)
        .execute();
      const openAttempts = await trx
        .selectFrom('attempt')
        .innerJoin('part', (j) => j.onRef('part.id', '=', 'attempt.part_id').onRef('part.workspace_id', '=', 'attempt.workspace_id'))
        .innerJoin('delivery', (j) => j.onRef('delivery.id', '=', 'part.delivery_id').onRef('delivery.workspace_id', '=', 'part.workspace_id'))
        .select(['attempt.id'])
        .where('attempt.workspace_id', '=', workspaceId)
        .where('part.workspace_id', '=', workspaceId)
        .where('delivery.workspace_id', '=', workspaceId)
        .where('delivery.channel_id', '=', id)
        .where('attempt.outcome', 'in', ['dispatching', 'unknown'])
        .limit(1)
        .execute();
      if (openAttempts.length > 0 || active.some((d) => (IN_FLIGHT_STATES as readonly string[]).includes(d.state))) {
        throw problems.conflict('Posts on this channel are being published right now. Try again when they finish.', { code: 'publishing_in_progress' });
      }
      if (active.length > 0) {
        throw problems.conflict(`${active.length} scheduled or unresolved post${active.length === 1 ? '' : 's'} still use this channel. Cancel or resolve them first.`, {
          code: 'channel_in_use',
          extra: { activeDeliveries: active.length },
        });
      }
      await trx.updateTable('channel').set({ deleted_at: deps.now(), credential_id: null, health: 'revoked', health_reason: 'Removed by the owner.' }).where('workspace_id', '=', workspaceId).where('id', '=', id).execute();
      // The token is useless once the channel is gone: delete it (secrets are not kept for removed channels).
      if (row.credential_id) await trx.deleteFrom('credential').where('workspace_id', '=', workspaceId).where('id', '=', row.credential_id).execute();
    });
    return c.body(null, 204);
  });

  r.post('/api/channels/:id/refresh', async (c) => {
    const id = uuidParam(c, 'id');
    const workspaceId = c.var.workspaceId;
    const row = await loadChannel(deps, workspaceId, id);
    const connector = connectorFor(deps, row.connector_id);
    if (connector.manifest.token.refresh === 'none' || !row.credential_id) {
      throw problems.conflict('This channel has no token to refresh.', { code: 'no_credential' });
    }
    await refreshChannelCredential(deps, row, c.var.log, { force: true });
    const channel = await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
      const fresh = await trx.selectFrom('channel').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', id).executeTakeFirstOrThrow();
      return channelView(trx, deps, fresh);
    });
    return respond(c, channelResponseSchema, { channel });
  });

  r.post('/api/channels/:id/check', async (c) => {
    const id = uuidParam(c, 'id');
    const workspaceId = c.var.workspaceId;
    const row = await loadChannel(deps, workspaceId, id);
    const connector = connectorFor(deps, row.connector_id);
    const log = c.var.log.child({ channel_id: id });
    const ctx = await routeCtx(deps, row, log);
    const probe = await connector.probe(ctx);
    const result = await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
      const current = await trx.selectFrom('channel').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', id).executeTakeFirstOrThrow();
      // `expiring` is derived from the token expiry when shown; the stored health is the probe's verdict.
      await setHealth(trx, current, probe.health === 'expiring' ? 'healthy' : probe.health, probe.health === 'healthy' ? null : (probe.reason ?? null));
      const updated = await trx.selectFrom('channel').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', id).executeTakeFirstOrThrow();
      const view = await channelView(trx, deps, updated);
      const firstBucket = connector.manifest.rate[0];
      const label = view.quota?.label ?? (firstBucket ? quotaLabel(firstBucket) : 'posts');
      const quota: Quota | null = probe.quota
        ? { used: probe.quota.used, total: probe.quota.total, resetAt: probe.quota.resetAt ? probe.quota.resetAt.toISOString() : null, label }
        : view.quota;
      return { channel: { ...view, ...(probe.quota ? { quota } : {}) }, probe: { health: probe.health, reason: probe.reason ?? null, quota } };
    });
    return respond(c, channelCheckResponseSchema, result);
  });

  r.get('/api/channels/:id/places', async (c) => {
    const id = uuidParam(c, 'id');
    const workspaceId = c.var.workspaceId;
    const { q } = parseQuery(c, placeSearchQuerySchema);
    const row = await loadChannel(deps, workspaceId, id);
    const connector = connectorFor(deps, row.connector_id);
    if (!connector.searchPlaces) throw problems.notFound('Place search for this channel');
    const known = await placesUsedBefore(deps, workspaceId, row.connector_id);
    // The search text is not logged (spec §4a): only the channel id goes into the log context.
    const ctx = await routeCtx(deps, row, c.var.log.child({ channel_id: id }));
    const result = await connector.searchPlaces(ctx, { query: q, known });
    return respond(c, placeSearchResponseSchema, result);
  });

  r.get('/api/channels/:id/audio', async (c) => {
    const id = uuidParam(c, 'id');
    const workspaceId = c.var.workspaceId;
    const { type, q } = parseQuery(c, audioSearchQuerySchema);
    const row = await loadChannel(deps, workspaceId, id);
    const connector = connectorFor(deps, row.connector_id);
    if (!connector.searchAudio) throw problems.notFound('Audio search for this channel');
    // The search text is not logged (spec §4b): only the channel id goes into the log context.
    const ctx = await routeCtx(deps, row, c.var.log.child({ channel_id: id }));
    const result = await connector.searchAudio(ctx, { type, query: q });
    return respond(c, audioSearchResponseSchema, result);
  });

  return r;
}

// ================================================================================================
// places used before (platforms/instagram.md §4a)
// ================================================================================================

/** How many of the newest posts with a location are read for the places used before. */
const KNOWN_PLACES_SCAN = 50;

/**
 * The places of the workspace's earlier posts on one platform (the `location` setting of their
 * variants), newest first, each place once. Nothing else stores them.
 */
async function placesUsedBefore(deps: AppDeps, workspaceId: string, connectorId: string): Promise<KnownPlace[]> {
  const rows = await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
    const channels = await trx.selectFrom('channel').select('id').where('workspace_id', '=', workspaceId).where('connector_id', '=', connectorId).execute();
    if (channels.length === 0) return [];
    return trx
      .selectFrom('variant')
      .select('settings')
      .where('workspace_id', '=', workspaceId)
      .where('channel_id', 'in', channels.map((ch) => ch.id))
      .where(sql<boolean>`JSON_CONTAINS_PATH(settings, 'one', '$.location')`)
      .orderBy('updated_at', 'desc')
      .limit(KNOWN_PLACES_SCAN)
      .execute();
  });
  const out: KnownPlace[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const place = knownPlaceOf(r.settings);
    if (!place || seen.has(place.id)) continue;
    seen.add(place.id);
    out.push(place);
  }
  return out;
}

function knownPlaceOf(settings: unknown): KnownPlace | null {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null;
  const location = (settings as Record<string, unknown>).location;
  if (!location || typeof location !== 'object' || Array.isArray(location)) return null;
  const { id, name, address } = location as Record<string, unknown>;
  if (typeof id !== 'string' || typeof name !== 'string') return null;
  return { id, name, address: typeof address === 'string' && address !== '' ? address : null };
}
