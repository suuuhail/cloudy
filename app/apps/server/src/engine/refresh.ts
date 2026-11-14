/**
 * Proactive credential refresh (engine.md §11.4): runs well inside each platform's token lifetime
 * (manifest token policy). One transient failure never disconnects a channel; the single-flight
 * refresh records the error and retries later.
 */
import { addSeconds } from './config';
import { connectorFor, type EngineCore } from './core';
import { refreshCredential } from './credentials';
import { engineTx } from './db';
import { rethrowCrash } from './hooks';
import { emitEvent } from '../events/index';
import type { Trx } from '../db/index';

export interface RefreshJob {
  credentialId: string;
  workspaceId: string;
}

export async function runRefresh(core: EngineCore, job: RefreshJob): Promise<void> {
  const log = core.log.child({ credential_id: job.credentialId, phase: 'refresh' });
  const channel = await core.db
    .selectFrom('channel')
    .selectAll()
    .where('workspace_id', '=', job.workspaceId)
    .where('credential_id', '=', job.credentialId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (!channel || channel.health === 'needs_reconnect' || channel.health === 'revoked') return;
  const connector = connectorFor(core, channel.connector_id);
  const policy = connector.manifest.token;
  if (policy.refresh === 'none') return;
  const cred = await core.db.selectFrom('credential').select(['expires_at', 'version']).where('id', '=', job.credentialId).where('workspace_id', '=', job.workspaceId).executeTakeFirst();
  if (!cred) return;
  const now = core.now();

  // Not yet inside the refresh window: move refresh_after to the window start.
  if (policy.refreshWhenRemainingSeconds && cred.expires_at && cred.expires_at.getTime() - now.getTime() > policy.refreshWhenRemainingSeconds * 1000) {
    await core.db
      .updateTable('credential')
      .set({ refresh_after: addSeconds(cred.expires_at, -policy.refreshWhenRemainingSeconds) })
      .where('id', '=', job.credentialId)
      .where('workspace_id', '=', job.workspaceId)
      .execute();
    return;
  }

  let expiresAt = cred.expires_at;
  try {
    const fresh = await refreshCredential(core, channel, connector, { expectedVersion: cred.version });
    expiresAt = fresh.expiresAt;
  } catch (err) {
    rethrowCrash(err);
    log.warn({ err: err instanceof Error ? err.message : String(err) }, 'proactive refresh failed');
  }

  // Warn ahead of expiry (e.g. 14 and 3 days for long-lived tokens).
  const warnAt = Math.max(0, ...(policy.warnBeforeExpirySeconds ?? []));
  if (expiresAt && warnAt > 0 && expiresAt.getTime() - now.getTime() < warnAt * 1000) {
    // Database work only (the refresh above has finished): safe to run again after a lost lock race.
    await engineTx(core.db, async (etrx) => {
      const trx = etrx as unknown as Trx;
      const res = await trx
        .updateTable('channel')
        .set({ health: 'expiring', health_reason: `The access token expires ${expiresAt.toISOString()}.` })
        .where('id', '=', channel.id)
        .where('workspace_id', '=', channel.workspace_id)
        .where('health', '=', 'healthy')
        .executeTakeFirst();
      if (Number(res.numUpdatedRows) === 1) {
        await emitEvent(trx, {
          type: 'channel.unhealthy',
          subjectKind: 'channel',
          subjectId: channel.id,
          workspaceId: channel.workspace_id,
          payload: { channelId: channel.id, health: 'expiring', reason: 'token_expiring', expiresAt: expiresAt.toISOString(), at: now.toISOString() },
        });
      }
    });
  }
}
