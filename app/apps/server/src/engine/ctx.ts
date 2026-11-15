/**
 * Connector contexts for engine operations (connectors.md §3): channel, single-flight
 * `getAccessToken`, the shared HTTP client, media helpers bound to the workspace, the owner's app
 * credential when the channel has one, the engine clock and an AbortSignal for the deadline.
 */
import type { Trx } from '../db/index';
import { appCredentialAccess, channelRefFromRow, connectorRuntimeConfig, createCtx } from '../connectors/context';
import type { Ctx, PreparedRef } from '../connectors/sdk';
import type { Logger } from '../log';
import type { EngineCore } from './core';
import { getAccessToken } from './credentials';
import type { DeliveryBundle } from './load';

export interface OpCtx {
  ctx: Ctx;
  deadlineMs: number;
}

export interface EngineCtxOptions {
  /** commit / nativeSchedule only: persist `part.prepared_ref` in a committed transaction (sdk.ts `Ctx.checkpoint`). */
  checkpoint?: (ref: PreparedRef) => Promise<void>;
}

export async function engineCtx(core: EngineCore, b: DeliveryBundle, deadlineMs: number, log: Logger, opts: EngineCtxOptions = {}): Promise<OpCtx> {
  const channel = b.channel;
  const app = channel.app_credential_id ? await appCredentialAccess(core.db as unknown as Trx, core.deps.vault, channel.workspace_id, channel.app_credential_id) : undefined;
  const minValidity = deadlineMs + core.opts.tokenFreshMarginSeconds * 1000;
  const ctx = createCtx({
    channel: channelRefFromRow(channel),
    getAccessToken: () => getAccessToken(core, channel, b.connector, minValidity),
    media: core.deps.media.helpersFor(channel.workspace_id),
    http: core.deps.http,
    log,
    signal: AbortSignal.timeout(Math.max(1, deadlineMs)),
    config: connectorRuntimeConfig(core.deps.config),
    now: core.now,
    ...(app ? { app } : {}),
    ...(opts.checkpoint ? { checkpoint: opts.checkpoint } : {}),
  });
  return { ctx, deadlineMs };
}
