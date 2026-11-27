import { describe, expect, it } from 'vitest';
import { matchErrorTable, unmappedClientError, type ErrorTable } from '../../src/connectors/error-table';
import { CONNECTORS, getConnector, listConnectors, UnknownConnectorError } from '../../src/connectors/registry';
import { ConnectorContractError, idempotencyStrategyFor, NotImplementedError, outcomes, platformId, validateManifest, type ChannelRef } from '../../src/connectors/sdk';

describe('connector registry and manifests', () => {
  it('registers instagram, youtube, linkedin, facebook and sandbox with valid manifests', () => {
    expect(Object.keys(CONNECTORS).sort()).toEqual(['facebook', 'instagram', 'linkedin', 'sandbox', 'youtube']);
    for (const c of Object.values(CONNECTORS)) {
      expect(validateManifest(c.manifest), c.manifest.id).toEqual({ ok: true });
    }
    expect(CONNECTORS.instagram.manifest.connect).toBe('token_paste');
    expect(CONNECTORS.youtube.manifest.connect).toBe('oauth2_pkce');
    expect(CONNECTORS.linkedin.manifest.connect).toBe('oauth2');
    expect(CONNECTORS.linkedin.manifest.idempotency).toBe('none');
    expect(CONNECTORS.facebook.manifest.connect).toBe('token_paste');
    expect(CONNECTORS.facebook.manifest.idempotency).toBe('container');
    expect(CONNECTORS.sandbox.manifest.connect).toBe('none');
    expect(() => getConnector('mastodon')).toThrow(UnknownConnectorError);
    expect(listConnectors({ sandboxEnabled: false }).map((c) => c.manifest.id)).toEqual(['instagram', 'youtube', 'linkedin', 'facebook']);
  });

  it('refuses to commit without a prepared ref (not_sent, so the engine prepares again)', async () => {
    await expect(CONNECTORS.instagram.commit({} as never, {} as never, {} as never, null, 'cc:x')).resolves.toMatchObject({ outcome: 'not_sent', kind: 'transient' });
  });

  it('declares the engine hooks on the connectors that need them', () => {
    expect(CONNECTORS.instagram.needsPublicMediaUrl).toBe(true);
    expect(typeof CONNECTORS.youtube.nativeScheduleApplies).toBe('function');
    expect(new NotImplementedError('x').name).toBe('NotImplementedError');
  });

  it('lets the sandbox choose its strategy per channel', () => {
    const ch: ChannelRef = { id: 'c', workspaceId: 'w', connectorId: 'sandbox', externalId: 'e', settings: { idempotency: 'lookup' }, appCredentialId: null };
    expect(idempotencyStrategyFor(CONNECTORS.sandbox, ch)).toBe('lookup');
    expect(idempotencyStrategyFor(CONNECTORS.instagram, { ...ch, connectorId: 'instagram' })).toBe('container');
  });
});

describe('outcomes', () => {
  it('cannot build accepted without a platform id (I6)', () => {
    expect(() => outcomes.accepted('')).toThrow(ConnectorContractError);
    expect(() => outcomes.accepted(undefined)).toThrow(ConnectorContractError);
    expect(() => platformId('  ')).toThrow(ConnectorContractError);
    expect(outcomes.accepted(17841400000, 'https://instagram.com/p/x')).toEqual({ outcome: 'accepted', platformId: '17841400000', permalink: 'https://instagram.com/p/x' });
    expect(outcomes.rejected('rate_limited', 'slow down', { retryAt: new Date(0) })).toMatchObject({ outcome: 'rejected', kind: 'rate_limited' });
  });
});

describe('error tables', () => {
  const table: ErrorTable = [
    { match: { messagePattern: /limit/i }, kind: 'quota_exhausted', userMessage: 'by message', retryable: false },
    { match: { status: 401 }, kind: 'auth_expired', userMessage: 'expired', retryable: true },
    { match: { status: 403, reason: ['quotaExceeded', 'dailyLimitExceeded'] }, kind: 'quota_exhausted', userMessage: 'quota', retryable: false },
    { match: { code: 190 }, kind: 'auth_revoked', userMessage: 'revoked', retryable: false },
    { match: { code: 100, subcode: [2207026, '2207004'] }, kind: 'media_rejected', userMessage: 'media', retryable: false },
    { match: { status: { min: 500, max: 599 } }, kind: 'transient', userMessage: '5xx', retryable: true },
  ];

  it('matches status, then structured codes, and message patterns only as a last resort', () => {
    expect(matchErrorTable(table, { status: 401, message: 'limit' })?.userMessage).toBe('expired');
    expect(matchErrorTable(table, { status: 403, reasons: ['dailyLimitExceeded'] })?.userMessage).toBe('quota');
    expect(matchErrorTable(table, { status: 400, code: '190' })?.userMessage).toBe('revoked');
    expect(matchErrorTable(table, { status: 400, code: 100, subcode: '2207004' })?.userMessage).toBe('media');
    expect(matchErrorTable(table, { status: 502 })?.userMessage).toBe('5xx');
    expect(matchErrorTable(table, { status: 400, message: 'Daily limit reached' })?.userMessage).toBe('by message');
    expect(matchErrorTable(table, { status: 400, code: 1 })).toBeUndefined();
  });

  it('turns an unmapped 4xx into a permanent validation error with the raw code', () => {
    const row = unmappedClientError({ status: 400, code: 9007, message: 'weird' });
    expect(row.kind).toBe('validation');
    expect(row.retryable).toBe(false);
    expect(row.userMessage).toContain('400/9007');
  });
});
