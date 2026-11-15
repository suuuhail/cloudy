/**
 * Building connector contexts (connectors.md §3) from rows and process services. Used by the engine
 * (prepare/commit/reconcile/verify/refresh jobs) and by the connect/check API routes.
 *
 *   const ctx = createCtx({
 *     channel: channelRefFromRow(row),
 *     http: deps.http, log: log.child({ delivery_id, attempt_id, job_id }),
 *     signal: AbortSignal.timeout(deadlineMs),
 *     config: connectorRuntimeConfig(deps.config),
 *     getAccessToken: () => engineRefresh.freshToken(row.credential_id),   // single-flight refresh (engine)
 *     media: deps.media.helpersFor(row.workspace_id),
 *     app: row.app_credential_id ? await appCredentialAccess(db, vault, row.app_credential_id) : undefined,
 *   });
 *
 * A channel's app is the install's platform app (ADR 0009 §2, ./platform-apps.ts), the same for
 * every workspace.
 */
import { CONNECTOR_IDS, type ConnectorId } from '@cloudclipp/shared';
import type { Config } from '../config/index';
import type { ChannelRow } from '../db/types';
import type { Logger } from '../log';
import type { HttpClient } from './http';
import { sandboxBaseUrl } from './sandbox/api';
import type { AppCredentialAccess, ChannelRef, ConnectCtx, ConnectorRuntimeConfig, Ctx, MediaHelpers, PreparedRef, RefreshCtx } from './sdk';

export function connectorRuntimeConfig(config: Pick<Config, 'APP_URL' | 'MEDIA_PUBLIC_URL' | 'INSTAGRAM_GRAPH_VERSION' | 'LINKEDIN_API_VERSION' | 'PORT'>): ConnectorRuntimeConfig {
  return {
    appUrl: config.APP_URL,
    mediaPublicUrl: config.MEDIA_PUBLIC_URL,
    instagramGraphVersion: config.INSTAGRAM_GRAPH_VERSION,
    linkedinApiVersion: config.LINKEDIN_API_VERSION,
    sandboxBaseUrl: sandboxBaseUrl(config.PORT),
  };
}

export function channelRefFromRow(row: Pick<ChannelRow, 'id' | 'workspace_id' | 'connector_id' | 'external_id' | 'settings' | 'app_credential_id'>): ChannelRef {
  if (!(CONNECTOR_IDS as readonly string[]).includes(row.connector_id)) throw new Error(`channel ${row.id} has unknown connector ${row.connector_id}`);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    connectorId: row.connector_id as ConnectorId,
    externalId: row.external_id,
    settings: row.settings,
    appCredentialId: row.app_credential_id,
  };
}

/** Platform app access with the client secret decrypted only when asked for (./platform-apps.ts). */
export { appCredentialAccess } from './platform-apps';

interface BaseCtxInput {
  http: HttpClient;
  log: Logger;
  signal: AbortSignal;
  config: ConnectorRuntimeConfig;
  now?: () => Date;
  app?: AppCredentialAccess;
}

export function createCtx(
  input: BaseCtxInput & { channel: ChannelRef; getAccessToken(): Promise<string>; media: MediaHelpers; checkpoint?: (ref: PreparedRef) => Promise<void> },
): Ctx {
  return {
    channel: input.channel,
    getAccessToken: input.getAccessToken,
    media: input.media,
    http: input.http,
    log: input.log,
    signal: input.signal,
    config: input.config,
    now: input.now ?? (() => new Date()),
    ...(input.app ? { app: input.app } : {}),
    ...(input.checkpoint ? { checkpoint: input.checkpoint } : {}),
  };
}

export function createConnectCtx(input: BaseCtxInput & { workspaceId: string }): ConnectCtx {
  return {
    workspaceId: input.workspaceId,
    http: input.http,
    log: input.log,
    signal: input.signal,
    config: input.config,
    now: input.now ?? (() => new Date()),
    ...(input.app ? { app: input.app } : {}),
  };
}

export function createRefreshCtx(input: BaseCtxInput & { channel: ChannelRef }): RefreshCtx {
  return {
    channel: input.channel,
    http: input.http,
    log: input.log,
    signal: input.signal,
    config: input.config,
    now: input.now ?? (() => new Date()),
    ...(input.app ? { app: input.app } : {}),
  };
}
