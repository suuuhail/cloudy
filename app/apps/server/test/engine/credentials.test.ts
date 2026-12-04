/**
 * Credential refresh (engine.md §11.4): single-flight under concurrency (one refresh call, version
 * compare-and-set), rotated refresh tokens kept, definite refusals mark the channel, proactive
 * refresh jobs from refresh_after. Secrets never reach logs, events or job payloads (I9).
 * A refresh the platform never answered never marks needs_reconnect (ADR 0020).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpTransportError } from '../../src/connectors/http';
import { sandboxConnector } from '../../src/connectors/sandbox/index';
import { ConnectorError, type Connector, type CredentialData } from '../../src/connectors/sdk';
import { getAccessToken, refreshCredential } from '../../src/engine/credentials';
import { claimTasks, QUEUE_NAMES } from '../../src/engine/queues';
import { readCredential, tokenSecretSchema } from '../../src/vault/credentials';
import { useTestDatabase } from '../helpers/db';
import { captureLogger, createHarness, ownerWorkspace, sandboxChannel, type Harness } from './harness';

let refreshCalls = 0;
let refuse = false;
/** How the next refreshes fail: null = they work. */
let failure: 'no_answer' | 'answered' | null = null;

/** What a connector throws when the request never got an answer (the proxy down), as the real connectors do. */
function noAnswer(): ConnectorError {
  const transport = new HttpTransportError('the proxy could not be reached (ETIMEDOUT)', { sent: 'no', phase: 'connect', code: 'EPROXY_UNREACHABLE' });
  return new ConnectorError('transient', 'Could not reach Google (EPROXY_UNREACHABLE); retrying.', { cause: transport });
}

const refreshingSandbox: Connector = {
  ...sandboxConnector,
  manifest: { ...sandboxConnector.manifest, token: { refresh: 'exchange', skewSeconds: 0, refreshWhenRemainingSeconds: 3600 } },
  async refresh(ctx, credential: CredentialData) {
    refreshCalls++;
    await new Promise((r) => setTimeout(r, 50));
    if (refuse) throw new ConnectorError('auth_revoked', 'invalid_grant: the grant was revoked');
    if (failure === 'no_answer') throw noAnswer();
    if (failure === 'answered') throw new ConnectorError('transient', 'Google is having trouble (503); retrying.', { status: 503 });
    return {
      credential: {
        kind: credential.kind,
        secret: { accessToken: `fresh-secret-${refreshCalls}` },
        expiresAt: new Date(ctx.now().getTime() + 60 * 86_400_000),
        refreshAfter: null,
      },
    };
  },
} as Connector;

const tdb = useTestDatabase({ queues: true, workerMax: 12, appMax: 4 });
let h: Harness;
let lines: string[];

beforeAll(async () => {
  const cap = captureLogger('debug');
  lines = cap.lines;
  h = await createHarness(tdb(), { connectors: { sandbox: refreshingSandbox }, log: cap.log });
});
afterAll(async () => {
  await h?.close();
});

async function channelWithExpiringToken(secret: string, expiresInMs: number, refreshToken?: string) {
  const owner = await ownerWorkspace(h.t);
  const ch = await sandboxChannel(h, owner.workspaceId, { token: secret });
  const row = await h.t.dbs.owner.selectFrom('channel').selectAll().where('id', '=', ch).executeTakeFirstOrThrow();
  if (refreshToken) {
    const { replaceCredentialSecret } = await import('../../src/vault/credentials');
    await replaceCredentialSecret(h.t.dbs.owner, h.vault, { workspaceId: owner.workspaceId, credentialId: row.credential_id as string, secret: { accessToken: secret, refreshToken } });
  }
  await h.t.dbs.owner.updateTable('credential').set({ expires_at: new Date(h.clock.t + expiresInMs) }).where('id', '=', row.credential_id as string).execute();
  return { owner, channel: await h.t.dbs.owner.selectFrom('channel').selectAll().where('id', '=', ch).executeTakeFirstOrThrow() };
}

describe('credential refresh', () => {
  it('refreshes single-flight: 8 concurrent callers, one refresh, one new version', async () => {
    refreshCalls = 0;
    const { owner, channel } = await channelWithExpiringToken('old-secret-token', 60_000, 'keep-this-refresh-token');
    const tokens = await Promise.all(Array.from({ length: 8 }, () => getAccessToken(h.engine.core, channel, refreshingSandbox, 10 * 60_000)));
    expect(refreshCalls).toBe(1);
    expect(new Set(tokens)).toEqual(new Set(['fresh-secret-1']));
    const cred = await readCredential(h.t.dbs.owner, h.vault, owner.workspaceId, channel.credential_id as string, tokenSecretSchema);
    expect(cred?.version).toBe(3);
    // The platform did not resend a refresh token: the old one is kept.
    expect(cred?.secret.refreshToken).toBe('keep-this-refresh-token');
  });

  it('a definite refusal marks the channel needs_reconnect; a version mismatch skips the call', async () => {
    refreshCalls = 0;
    refuse = true;
    const { channel } = await channelWithExpiringToken('another-old-token', 60_000);
    await expect(refreshCredential(h.engine.core, channel, refreshingSandbox)).rejects.toThrow(/invalid_grant/);
    const row = await h.t.dbs.owner.selectFrom('channel').select(['health']).where('id', '=', channel.id).executeTakeFirstOrThrow();
    expect(row.health).toBe('needs_reconnect');
    refuse = false;
    // expectedVersion from before a refresh by someone else: no call.
    const before = refreshCalls;
    await refreshCredential(h.engine.core, channel, refreshingSandbox, { expectedVersion: 99 });
    expect(refreshCalls).toBe(before);
  });

  it('the dispatcher enqueues proactive refreshes from refresh_after (ids only in the job)', async () => {
    refreshCalls = 0;
    const { channel } = await channelWithExpiringToken('proactive-old-token', 30 * 60_000);
    await h.t.dbs.owner.updateTable('credential').set({ refresh_after: new Date(h.clock.t - 1000) }).where('id', '=', channel.credential_id as string).execute();
    await h.engine.tick();
    // The refresh job is a queue_job row; claiming it takes it out of the queue (there is no "complete").
    const jobs = await claimTasks<Record<string, unknown>>(h.t.dbs.worker, QUEUE_NAMES.refresh, { limit: 10, now: h.clock.now() });
    expect(jobs).toHaveLength(1);
    expect(Object.keys(jobs[0]?.data ?? {}).sort()).toEqual(['credentialId', 'workspaceId']);
    await h.engine.runJob(QUEUE_NAMES.refresh, jobs[0]?.data as { credentialId: string; workspaceId: string });
    expect(await h.t.dbs.owner.selectFrom('queue_job').select('id').where('queue', '=', QUEUE_NAMES.refresh).execute()).toEqual([]);
    expect(refreshCalls).toBe(1);
    const cred = await h.t.dbs.owner.selectFrom('credential').select(['expires_at', 'refresh_after']).where('id', '=', channel.credential_id as string).executeTakeFirstOrThrow();
    expect(cred.expires_at?.getTime()).toBeGreaterThan(h.clock.t + 59 * 86_400_000);
    expect(cred.refresh_after?.getTime()).toBe((cred.expires_at?.getTime() ?? 0) - 3600_000);
  });

  it('never logs or emits a token', async () => {
    const all = lines.join('\n');
    for (const secret of ['old-secret-token', 'fresh-secret-1', 'keep-this-refresh-token', 'another-old-token', 'proactive-old-token']) {
      expect(all).not.toContain(secret);
    }
    const events = await h.t.dbs.owner.selectFrom('event').select(['payload']).execute();
    expect(JSON.stringify(events)).not.toMatch(/secret|refresh-token|old-token/);
  });
});

describe('a refresh the platform never answered (ADR 0020)', () => {
  async function health(channelId: string) {
    return h.t.dbs.owner.selectFrom('channel').select(['health', 'health_reason']).where('id', '=', channelId).executeTakeFirstOrThrow();
  }
  async function credentialRow(credentialId: string) {
    return h.t.dbs.owner.selectFrom('credential').select(['last_refresh_error', 'refresh_after']).where('id', '=', credentialId).executeTakeFirstOrThrow();
  }
  async function channelEvents(channelId: string) {
    const rows = await h.t.dbs.owner.selectFrom('event').select(['type', 'payload']).where('subject_id', '=', channelId).orderBy('seq').execute();
    return rows.filter((r) => r.type.startsWith('channel.')).map((r) => ({ type: r.type, health: (r.payload as { health?: unknown }).health }));
  }

  it('before expiry: nothing changes but the next try; nothing is remembered as a failed refresh', async () => {
    failure = 'no_answer';
    const { channel } = await channelWithExpiringToken('unanswered-before-expiry', 60_000);
    await expect(refreshCredential(h.engine.core, channel, refreshingSandbox)).rejects.toThrow(/EPROXY_UNREACHABLE/);
    expect(await health(channel.id)).toEqual({ health: 'healthy', health_reason: null });
    const cred = await credentialRow(channel.credential_id as string);
    expect(cred.last_refresh_error).toBeNull();
    expect(cred.refresh_after?.getTime()).toBe(h.clock.t + h.engine.core.opts.refreshRetrySeconds * 1000);
    expect(await channelEvents(channel.id)).toEqual([]);
    failure = null;
  });

  it('past expiry, failing again and again: degraded with the reason, never needs_reconnect; the next refresh that works heals it', async () => {
    failure = 'no_answer';
    const { channel } = await channelWithExpiringToken('unanswered-past-expiry', -60_000);
    for (let i = 0; i < 4; i++) {
      const fresh = await h.t.dbs.owner.selectFrom('channel').selectAll().where('id', '=', channel.id).executeTakeFirstOrThrow();
      await expect(refreshCredential(h.engine.core, fresh, refreshingSandbox)).rejects.toThrow(/EPROXY_UNREACHABLE/);
    }
    expect(await health(channel.id)).toEqual({ health: 'degraded', health_reason: 'Could not reach Google (EPROXY_UNREACHABLE); retrying.' });
    expect((await credentialRow(channel.credential_id as string)).last_refresh_error).toBeNull();
    // channel.unhealthy once, not once per failed try.
    expect(await channelEvents(channel.id)).toEqual([{ type: 'channel.unhealthy', health: 'degraded' }]);

    // The network is back: the next refresh works and the channel is healthy again, with no reconnect.
    failure = null;
    const degraded = await h.t.dbs.owner.selectFrom('channel').selectAll().where('id', '=', channel.id).executeTakeFirstOrThrow();
    const token = await getAccessToken(h.engine.core, degraded, refreshingSandbox, 10 * 60_000);
    expect(token).toMatch(/^fresh-secret-/);
    expect(await health(channel.id)).toEqual({ health: 'healthy', health_reason: null });
    expect(await channelEvents(channel.id)).toEqual([
      { type: 'channel.unhealthy', health: 'degraded' },
      { type: 'channel.recovered', health: 'healthy' },
    ]);
  });

  it('a failure with no answer never turns a later answered failure into "repeated"', async () => {
    const { channel } = await channelWithExpiringToken('unanswered-then-answered', -60_000);
    const row = () => h.t.dbs.owner.selectFrom('channel').selectAll().where('id', '=', channel.id).executeTakeFirstOrThrow();
    failure = 'no_answer';
    await expect(refreshCredential(h.engine.core, await row(), refreshingSandbox)).rejects.toThrow(/EPROXY_UNREACHABLE/);
    failure = 'answered';
    await expect(refreshCredential(h.engine.core, await row(), refreshingSandbox)).rejects.toThrow(/503/);
    // One answered failure so far: not needs_reconnect (it stays degraded from the outage).
    expect((await health(channel.id)).health).toBe('degraded');
    expect((await credentialRow(channel.credential_id as string)).last_refresh_error).toBe('Google is having trouble (503); retrying.');
    failure = null;
  });

  it('two answered failures past expiry still mark needs_reconnect, as before', async () => {
    failure = 'answered';
    const { channel } = await channelWithExpiringToken('answered-twice', -60_000);
    const row = () => h.t.dbs.owner.selectFrom('channel').selectAll().where('id', '=', channel.id).executeTakeFirstOrThrow();
    await expect(refreshCredential(h.engine.core, await row(), refreshingSandbox)).rejects.toThrow(/503/);
    expect((await health(channel.id)).health).toBe('healthy');
    await expect(refreshCredential(h.engine.core, await row(), refreshingSandbox)).rejects.toThrow(/503/);
    expect((await health(channel.id)).health).toBe('needs_reconnect');
    failure = null;
  });

  it('a definite refusal still marks needs_reconnect at once', async () => {
    refuse = true;
    const { channel } = await channelWithExpiringToken('refused-past-expiry', -60_000);
    await expect(refreshCredential(h.engine.core, channel, refreshingSandbox)).rejects.toThrow(/invalid_grant/);
    expect((await health(channel.id)).health).toBe('needs_reconnect');
    refuse = false;
  });
});
