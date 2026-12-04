/**
 * Credentials at call time (engine.md §8 step 3, §11.4). Secrets are decrypted only here, inside the
 * worker, and never leave as job data, rows, events or logs (I9).
 *
 * Single-flight refresh per credential: a named lock on a connection of its own, a re-read of the
 * version under the lock, and a compare-and-set write. The platform is called with no transaction
 * open (a transaction never waits on the network); the result is saved in one short transaction;
 * the lock is released only after that transaction has committed. A rotated refresh token is
 * therefore committed before the new access token is used, and before the next refresher can read
 * the credential.
 * A definite refusal (auth_revoked / permission_missing, e.g. `invalid_grant`) marks the channel
 * `needs_reconnect`; one transient failure never does. A refresh the platform never answered (no
 * connection, the proxy down) never does either: past expiry it marks the channel `degraded`, and
 * the next refresh that works makes it healthy again (ADR 0020).
 */
import type { Kysely } from 'kysely';
import { isConnectionLost } from '../db/errors';
import { withNamedLock, type DB, type Trx } from '../db/index';
import type { ChannelRow } from '../db/types';
import { connectorRuntimeConfig, appCredentialAccess, channelRefFromRow, createRefreshCtx } from '../connectors/context';
import { ConnectorError, type Connector, type CredentialData, type CredentialSecret } from '../connectors/sdk';
import { HttpTransportError, noAnswerFromPlatform } from '../connectors/http';
import { emitEvent } from '../events/index';
import { cleanReason } from '../log';
import { credentialLockPurpose, readCredential, replaceCredentialSecret, tokenSecretSchema, type OpenedCredential, type TokenSecret } from '../vault/credentials';
import { addSeconds } from './config';
import type { EngineCore } from './core';
import { rethrowCrash } from './hooks';
import { engineTx, type EQueryable, type ETrx } from './db';

export interface FreshToken {
  accessToken: string;
  version: number;
  expiresAt: Date | null;
}

/**
 * The purpose of the named lock that makes refreshes of one credential single-flight
 * (`cloudy:<database>:credential.<id>`). One definition, in vault/credentials.ts: every refresher of
 * a credential, in the engine and in the API, takes the lock of this name.
 */
export { credentialLockPurpose };

/** How much longer than the platform call's own deadline a second refresher waits for the lock. */
const REFRESH_LOCK_MARGIN_MS = 15_000;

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

/**
 * Marks a healthy (or expiring) channel `degraded` (once) and emits channel.unhealthy: the platform
 * has not answered a refresh and the access token has run out (ADR 0020). A channel already in a
 * worse or other state is left as it is. saveRefreshed makes it healthy again.
 */
async function markDegraded(core: EngineCore, trx: EQueryable, channel: Pick<ChannelRow, 'id' | 'workspace_id'>, rawReason: string): Promise<void> {
  const reason = cleanReason(rawReason);
  const res = await trx
    .updateTable('channel')
    .set({ health: 'degraded', health_reason: reason })
    .where('id', '=', channel.id)
    .where('workspace_id', '=', channel.workspace_id)
    .where('health', 'in', ['healthy', 'expiring'])
    .executeTakeFirst();
  if (Number(res.numUpdatedRows) === 1) {
    await emitEvent(trx as unknown as Trx, {
      type: 'channel.unhealthy',
      subjectKind: 'channel',
      subjectId: channel.id,
      workspaceId: channel.workspace_id,
      payload: { channelId: channel.id, health: 'degraded', reason, at: core.now().toISOString() },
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
  const log = core.log.child({ channel_id: channel.id, credential_id: credentialId });
  // The lock lives on a connection of its own, kept alive while the platform call runs. A second
  // refresher waits for the first one's call and save, then finds the new version and uses it.
  const held = await withNamedLock(core.db as unknown as Kysely<DB>, credentialLockPurpose(credentialId), () => refreshUnderLock(core, channel, connector, credentialId, opts), {
    waitMs: core.opts.deadlines.refreshMs + REFRESH_LOCK_MARGIN_MS,
  });
  // Nothing was sent to the platform by this caller: it may simply try again.
  if (!held.acquired) throw new ConnectorError('transient', 'Another token refresh for this channel is still running.');
  // The compare-and-set on the version decided what was saved, with or without the lock.
  if (held.lost) log.warn('the credential refresh lock was lost while refreshing');
  if (!held.value.ok) throw held.value.error;
  return held.value.token;
}

/** The refresh itself; the caller holds the credential's named lock. */
async function refreshUnderLock(core: EngineCore, channel: ChannelRow, connector: Connector, credentialId: string, opts: { expectedVersion?: number }): Promise<RefreshOutcome> {
  const { vault } = core.deps;
  const db = core.db as unknown as Kysely<DB>;
  const log = core.log.child({ channel_id: channel.id, credential_id: credentialId });
  // Re-read under the lock.
  const cred = await readCredential(db, vault, channel.workspace_id, credentialId, tokenSecretSchema);
  if (!cred) return { ok: false, error: new ConnectorError('auth_revoked', 'The channel credential is missing. Reconnect it.') };
  if (opts.expectedVersion !== undefined && cred.version !== opts.expectedVersion) {
    return { ok: true, token: { accessToken: cred.secret.accessToken, version: cred.version, expiresAt: cred.expiresAt } };
  }
  const app = channel.app_credential_id ? await appCredentialAccess(db, vault, channel.app_credential_id) : undefined;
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

  // The platform call: no transaction is open and no pooled connection is held.
  let secret: CredentialSecret;
  let expiresAt: Date | null;
  let refreshAfter: Date | null;
  try {
    const res = await connector.refresh(ctx, current);
    secret = { ...res.credential.secret };
    // Never discard a refresh token the platform did not resend (youtube.md §7).
    if (secret.refreshToken === undefined && cred.secret.refreshToken !== undefined) secret.refreshToken = cred.secret.refreshToken;
    expiresAt = res.credential.expiresAt;
    refreshAfter = res.credential.refreshAfter;
    const policy = connector.manifest.token;
    if (refreshAfter === null && expiresAt && policy.refreshWhenRemainingSeconds) {
      refreshAfter = addSeconds(expiresAt, -policy.refreshWhenRemainingSeconds);
    }
  } catch (err) {
    rethrowCrash(err);
    const error =
      err instanceof ConnectorError
        ? err
        : err instanceof HttpTransportError
          ? new ConnectorError('transient', 'Could not reach the platform to refresh the token.', { cause: err })
          : new ConnectorError('transient', 'Token refresh failed.');
    await engineTx(core.db, (trx) => recordRefreshFailure(core, trx, channel, cred, error));
    log.warn({ kind: error.kind }, 'credential refresh failed');
    return { ok: false, error };
  }

  // The platform may have rotated the refresh token: the save must not be lost. It is database work
  // only and a compare-and-set on the version, so it is safe to run again after a lost lock race or
  // a lost connection (if the first try did commit, the second finds the new version and returns it).
  const fresh = { secret, expiresAt, refreshAfter };
  for (let attempt = 1; ; attempt++) {
    try {
      return await engineTx(core.db, (trx) => saveRefreshed(core, trx, channel, cred, fresh), { tries: 6 });
    } catch (err) {
      rethrowCrash(err);
      if (attempt >= 3 || !isConnectionLost(err)) throw err;
    }
  }
}

/** Saves a refreshed secret (compare-and-set on the version) and clears an `expiring` / `degraded` health. */
async function saveRefreshed(
  core: EngineCore,
  etrx: ETrx,
  channel: ChannelRow,
  cred: OpenedCredential<TokenSecret>,
  fresh: { secret: CredentialSecret; expiresAt: Date | null; refreshAfter: Date | null },
): Promise<RefreshOutcome> {
  const trx = etrx as unknown as Trx;
  const { vault } = core.deps;
  const ok = await replaceCredentialSecret(trx, vault, {
    workspaceId: channel.workspace_id,
    credentialId: cred.id,
    secret: fresh.secret,
    expiresAt: fresh.expiresAt,
    refreshAfter: fresh.refreshAfter,
    expectedVersion: cred.version,
  });
  if (!ok) {
    const again = await readCredential(trx, vault, channel.workspace_id, cred.id, tokenSecretSchema);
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
  return { ok: true, token: { accessToken: fresh.secret.accessToken, version: cred.version + 1, expiresAt: fresh.expiresAt } };
}

/**
 * Records a failed refresh: the next try, and what it means for the channel (engine.md §11.4).
 * - A definite refusal marks the channel `needs_reconnect`.
 * - Another failure the platform answered is remembered in `last_refresh_error`; a second one past
 *   the token's expiry marks the channel `needs_reconnect`.
 * - A failure the platform never answered (ADR 0020) is not remembered and never marks
 *   `needs_reconnect`; past expiry it marks the channel `degraded` with the reason.
 */
async function recordRefreshFailure(core: EngineCore, trx: ETrx, channel: ChannelRow, cred: OpenedCredential<TokenSecret>, error: ConnectorError): Promise<void> {
  const message = error.userMessage.slice(0, 500);
  const pastExpiry = cred.expiresAt !== null && cred.expiresAt.getTime() <= core.now().getTime();
  if (!definite(error.kind) && noAnswerFromPlatform(error)) {
    await trx
      .updateTable('credential')
      .set({ refresh_after: addSeconds(core.now(), core.opts.refreshRetrySeconds) })
      .where('id', '=', cred.id)
      .where('workspace_id', '=', channel.workspace_id)
      .execute();
    if (pastExpiry) await markDegraded(core, trx, channel, error.userMessage);
    return;
  }
  const previous = await trx.selectFrom('credential').select('last_refresh_error').where('id', '=', cred.id).where('workspace_id', '=', channel.workspace_id).executeTakeFirst();
  const failedBefore = previous?.last_refresh_error != null;
  await trx
    .updateTable('credential')
    .set({ last_refresh_error: message, refresh_after: addSeconds(core.now(), core.opts.refreshRetrySeconds) })
    .where('id', '=', cred.id)
    .where('workspace_id', '=', channel.workspace_id)
    .execute();
  // One transient failure never disconnects; a definite refusal, or failing past expiry, does.
  if (definite(error.kind) || (pastExpiry && failedBefore && error.kind !== 'rate_limited')) {
    await markNeedsReconnect(core, trx, channel, error.userMessage);
  }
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
