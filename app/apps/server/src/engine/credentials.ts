/**
 * Credentials at call time (engine.md §8 step 3, §11.4). Secrets are decrypted only here, inside the
 * worker, and never leave as job data, rows, events or logs (I9).
 *
 * Single-flight refresh per credential: an advisory transaction lock, a re-read of the version, and
 * a compare-and-set write. A rotated refresh token is committed before the new access token is used.
 * A definite refusal (auth_revoked / permission_missing, e.g. `invalid_grant`) marks the channel
 * `needs_reconnect`; one transient failure never does.
 */
import { sql } from 'kysely';
import type { Trx } from '../db/index';
import type { ChannelRow } from '../db/types';
import { connectorRuntimeConfig, appCredentialAccess, channelRefFromRow, createRefreshCtx } from '../connectors/context';
import { ConnectorError, type Connector, type CredentialData, type CredentialSecret } from '../connectors/sdk';
import { HttpTransportError } from '../connectors/http';
import { emitEvent } from '../events/index';
import { cleanReason } from '../log';
import { readCredential, replaceCredentialSecret, tokenSecretSchema } from '../vault/credentials';
import { addSeconds } from './config';
import type { EngineCore } from './core';
import { rethrowCrash } from './hooks';
import type { EQueryable } from './db';

export interface FreshToken {
  accessToken: string;
  version: number;
  expiresAt: Date | null;
}

function definite(kind: ConnectorError['kind']): boolean {
  return kind === 'auth_revoked' || kind === 'permission_missing';
}

/** Marks a channel as needing reconnection (once) and emits channel.unhealthy. */
export async function markNeedsReconnect(core: EngineCore, trx: EQueryable, channel: Pick<ChannelRow, 'id' | 'workspace_id' | 'health'>, rawReason: string): Promise<void> {
  // Shown on the channel card and sent in the event: masked and bounded first.
  const reason = cleanReason(rawReason);
  const res = await trx
    .updateTable('channel')
    .set({ health: 'needs_reconnect', health_reason: reason })
    .where('id', '=', channel.id)
    .where('workspace_id', '=', channel.workspace_id)
    .where('health', '<>', 'needs_reconnect')
    .executeTakeFirst();
  if (Number(res.numUpdatedRows) === 1) {
    await emitEvent(trx as unknown as Trx, {
      type: 'channel.unhealthy',
      subjectKind: 'channel',
      subjectId: channel.id,
      workspaceId: channel.workspace_id,
      payload: { channelId: channel.id, health: 'needs_reconnect', reason, at: core.now().toISOString() },
    });
  }
}

type RefreshOutcome = { ok: true; token: FreshToken } | { ok: false; error: ConnectorError };

/**
 * Refreshes the channel credential single-flight. With `expectedVersion`, nothing is refreshed when
 * another worker already replaced that version (its token is returned instead).
 */
export async function refreshCredential(
  core: EngineCore,
  channel: ChannelRow,
  connector: Connector,
  opts: { expectedVersion?: number } = {},
): Promise<FreshToken> {
  const credentialId = channel.credential_id;
  if (!credentialId) throw new ConnectorError('auth_revoked', 'This channel has no saved credential. Reconnect it.');
  const { vault } = core.deps;
  const log = core.log.child({ channel_id: channel.id, credential_id: credentialId });
  const outcome: RefreshOutcome = await core.db.transaction().execute(async (etrx) => {
    const trx = etrx as unknown as Trx;
    await sql`select pg_advisory_xact_lock(hashtextextended(${`cc:credential:${credentialId}`}, 0))`.execute(trx);
    const cred = await readCredential(trx, vault, channel.workspace_id, credentialId, tokenSecretSchema);
    if (!cred) return { ok: false, error: new ConnectorError('auth_revoked', 'The channel credential is missing. Reconnect it.') };
    if (opts.expectedVersion !== undefined && cred.version !== opts.expectedVersion) {
      return { ok: true, token: { accessToken: cred.secret.accessToken, version: cred.version, expiresAt: cred.expiresAt } };
    }
    const app = channel.app_credential_id ? await appCredentialAccess(trx, vault, channel.workspace_id, channel.app_credential_id) : undefined;
    const ctx = createRefreshCtx({
      channel: channelRefFromRow(channel),
      http: core.deps.http,
      log,
      signal: AbortSignal.timeout(core.opts.deadlines.refreshMs),
      config: connectorRuntimeConfig(core.deps.config),
      now: core.now,
      ...(app ? { app } : {}),
    });
    const current: CredentialData = { kind: cred.kind, secret: cred.secret as CredentialSecret, expiresAt: cred.expiresAt, refreshAfter: cred.refreshAfter };
    try {
      const res = await connector.refresh(ctx, current);
      const secret: CredentialSecret = { ...res.credential.secret };
      // Never discard a refresh token the platform did not resend (youtube.md §7).
      if (secret.refreshToken === undefined && cred.secret.refreshToken !== undefined) secret.refreshToken = cred.secret.refreshToken;
      let refreshAfter = res.credential.refreshAfter;
      const policy = connector.manifest.token;
      if (refreshAfter === null && res.credential.expiresAt && policy.refreshWhenRemainingSeconds) {
        refreshAfter = addSeconds(res.credential.expiresAt, -policy.refreshWhenRemainingSeconds);
      }
      const ok = await replaceCredentialSecret(trx, vault, {
        workspaceId: channel.workspace_id,
        credentialId,
        secret,
        expiresAt: res.credential.expiresAt,
        refreshAfter,
        expectedVersion: cred.version,
      });
      if (!ok) {
        const again = await readCredential(trx, vault, channel.workspace_id, credentialId, tokenSecretSchema);
        if (!again) return { ok: false, error: new ConnectorError('auth_revoked', 'The channel credential is missing. Reconnect it.') };
        return { ok: true, token: { accessToken: again.secret.accessToken, version: again.version, expiresAt: again.expiresAt } };
      }
      if (channel.health === 'expiring' || channel.health === 'degraded') {
        await trx.updateTable('channel').set({ health: 'healthy', health_reason: null }).where('id', '=', channel.id).where('workspace_id', '=', channel.workspace_id).execute();
        await emitEvent(trx, {
          type: 'channel.recovered',
          subjectKind: 'channel',
          subjectId: channel.id,
          workspaceId: channel.workspace_id,
          payload: { channelId: channel.id, health: 'healthy', at: core.now().toISOString() },
        });
      }
      return { ok: true, token: { accessToken: secret.accessToken, version: cred.version + 1, expiresAt: res.credential.expiresAt } };
    } catch (err) {
      rethrowCrash(err);
      const error =
        err instanceof ConnectorError
          ? err
          : err instanceof HttpTransportError
            ? new ConnectorError('transient', 'Could not reach the platform to refresh the token.')
            : new ConnectorError('transient', 'Token refresh failed.');
      const message = error.userMessage.slice(0, 500);
      const pastExpiry = cred.expiresAt !== null && cred.expiresAt.getTime() <= core.now().getTime();
      const previous = await trx
        .selectFrom('credential')
        .select('last_refresh_error')
        .where('id', '=', credentialId)
        .where('workspace_id', '=', channel.workspace_id)
        .executeTakeFirst();
      const failedBefore = previous?.last_refresh_error != null;
      await trx
        .updateTable('credential')
        .set({ last_refresh_error: message, refresh_after: addSeconds(core.now(), core.opts.refreshRetrySeconds) })
        .where('id', '=', credentialId)
        .where('workspace_id', '=', channel.workspace_id)
        .execute();
      // One transient failure never disconnects; a definite refusal, or failing past expiry, does.
      if (definite(error.kind) || (pastExpiry && failedBefore && error.kind !== 'rate_limited')) {
        await markNeedsReconnect(core, etrx, channel, error.userMessage);
      }
      log.warn({ kind: error.kind }, 'credential refresh failed');
      return { ok: false, error };
    }
  });
  if (!outcome.ok) throw outcome.error;
  return outcome.token;
}

/**
 * A token valid for at least `minValidityMs` (engine.md §8 step 3). Connectors without auth
 * (`connect: 'none'`) and channels without a credential get an empty string.
 */
export async function getAccessToken(core: EngineCore, channel: ChannelRow, connector: Connector, minValidityMs: number): Promise<string> {
  if (!channel.credential_id) {
    if (connector.manifest.connect === 'none') return '';
    throw new ConnectorError('auth_revoked', 'This channel has no saved credential. Reconnect it.');
  }
  const cred = await readCredential(core.db as unknown as Trx, core.deps.vault, channel.workspace_id, channel.credential_id, tokenSecretSchema);
  if (!cred) throw new ConnectorError('auth_revoked', 'The channel credential is missing. Reconnect it.');
  const policy = connector.manifest.token;
  const now = core.now().getTime();
  const needed = now + minValidityMs + policy.skewSeconds * 1000;
  if (cred.expiresAt && cred.expiresAt.getTime() < needed) {
    if (policy.refresh === 'none') {
      if (cred.expiresAt.getTime() <= now) throw new ConnectorError('auth_revoked', 'The access token expired. Reconnect the channel.');
      return cred.secret.accessToken;
    }
    const fresh = await refreshCredential(core, channel, connector, { expectedVersion: cred.version });
    return fresh.accessToken;
  }
  return cred.secret.accessToken;
}
