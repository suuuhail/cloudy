/**
 * Sandbox connector contract kit (connectors.md §6) against the in-process fake platform, no
 * database: manifest, every error-table row, prepare idempotency, the declared reconcile strategy
 * deciding found / absent, `accepted` always with an id, and no secret in logged lines.
 */
import { describe, expect, it } from 'vitest';
import { sandboxConnector } from '../../src/connectors/sandbox/index';
import { errorTable, mapError } from '../../src/connectors/sandbox/errors';
import { createSandboxPlatform, sandboxFetch } from '../../src/connectors/sandbox/platform';
import { HttpClient, type FetchLike } from '../../src/connectors/http';
import { createCtx } from '../../src/connectors/context';
import { validateManifest, type Ctx, type PartInput } from '../../src/connectors/sdk';
import { matchErrorTable } from '../../src/connectors/error-table';
import { captureLogger, FakeClock, stubMedia } from './harness';

function setup(idempotency: string, token = '') {
  const clock = new FakeClock();
  const platform = createSandboxPlatform({ now: clock.now, seed: 3, slowMs: 1, hangMs: 300 });
  const cap = captureLogger('debug');
  const http = new HttpClient({ fetch: sandboxFetch(platform) as unknown as FetchLike, now: clock.now, log: cap.log, sleep: async () => undefined });
  const ctx: Ctx = createCtx({
    channel: { id: 'c1', workspaceId: 'w1', connectorId: 'sandbox', externalId: 'acct-1', settings: { profile: 'reliable', idempotency }, appCredentialId: null },
    getAccessToken: async () => token,
    media: stubMedia().helpersFor('w1'),
    http,
    log: cap.log,
    signal: AbortSignal.timeout(5_000),
    config: { appUrl: 'http://localhost:5173', mediaPublicUrl: undefined, instagramGraphVersion: 'v25.0', linkedinApiVersion: '202610', sandboxBaseUrl: 'http://127.0.0.1:1/sandbox-platform' },
    now: clock.now,
  });
  return { clock, platform, ctx, lines: cap.lines };
}

function part(id: string, text = 'hello'): PartInput {
  return { id, deliveryId: 'd1', seq: 1, kind: 'root', text, postTypeId: 'post', media: [], parentPlatformId: null, dueAt: new Date('2026-11-11T09:00:00Z') };
}

describe('sandbox connector contract', () => {
  it('has a valid manifest', () => {
    expect(validateManifest(sandboxConnector.manifest)).toEqual({ ok: true });
  });

  it('maps every error-table row', () => {
    const fixtures: { status: number; code?: string; message?: string }[] = [
      { status: 401, code: 'invalid_token' },
      { status: 403, code: 'forbidden' },
      { status: 403, code: 'policy' },
      { status: 429, code: 'quota' },
      { status: 429, code: 'rate_limited' },
      { status: 400, code: 'media' },
      { status: 400, code: 'validation' },
      { status: 410, code: 'container_expired' },
      { status: 503, code: 'unavailable' },
      { status: 500, code: 'internal' },
      { status: 418, message: 'The sandbox is temporarily unavailable' },
    ];
    const hit = new Set<number>();
    for (const f of fixtures) {
      const row = matchErrorTable(errorTable, { status: f.status, ...(f.code ? { code: f.code } : {}), ...(f.message ? { message: f.message } : {}) });
      expect(row, JSON.stringify(f)).toBeDefined();
      hit.add(errorTable.indexOf(row as (typeof errorTable)[number]));
    }
    expect(hit.size).toBe(errorTable.length);
    expect(mapError({ status: 404, json: { error: { code: 'weird', message: 'what' } } }).kind).toBe('validation');
  });

  it('prepare is idempotent: an existing container is reused', async () => {
    const { ctx, platform } = setup('container');
    const first = await sandboxConnector.prepare(ctx, part('p1'), {}, null);
    expect(first.status).toBe('prepared');
    const ref = first.status === 'prepared' ? first.preparedRef : {};
    const again = await sandboxConnector.prepare(ctx, part('p1'), {}, ref);
    expect(again.status === 'prepared' ? again.preparedRef.containerId : null).toBe(ref.containerId);
    expect(platform.counters().requestsByEndpoint['POST /v1/accounts/:account/containers']).toBe(1);
  });

  for (const strategy of ['native_key', 'record_key', 'container', 'lookup'] as const) {
    it(`${strategy}: commit is accepted with an id; reconcile decides found and absent`, async () => {
      const { ctx, clock } = setup(strategy);
      const p = part(`p-${strategy}`, `text ${strategy}`);
      const prep = await sandboxConnector.prepare(ctx, p, {}, null);
      const ref = prep.status === 'prepared' ? prep.preparedRef : null;
      const attempt = { id: 'a1', attemptNo: 1, idemKey: `cc:${p.id}`, outcome: 'unknown' as const, dispatchedAt: clock.now(), deadlineAt: clock.now(), platformId: null };
      if (strategy !== 'native_key') {
        const absent = await sandboxConnector.reconcile(ctx, attempt, p, ref);
        expect('absent' in absent).toBe(true);
      }
      const out = await sandboxConnector.commit(ctx, p, {}, ref, `cc:${p.id}`);
      expect(out.outcome).toBe('accepted');
      if (out.outcome === 'accepted') expect(out.platformId).toBeTruthy();
      clock.advance(61_000);
      const found = await sandboxConnector.reconcile(ctx, attempt, p, ref);
      expect('found' in found && found.found.platformId).toBeTruthy();
      if (out.outcome === 'accepted' && 'found' in found) expect(found.found.platformId).toBe(out.platformId);
    });
  }

  it('none: reconcile is unknowable', async () => {
    const { ctx, clock } = setup('none');
    const r = await sandboxConnector.reconcile(ctx, { id: 'a', attemptNo: 1, idemKey: 'cc:x', outcome: 'unknown', dispatchedAt: clock.now(), deadlineAt: clock.now(), platformId: null }, part('x'), null);
    expect('unknowable' in r).toBe(true);
  });

  it('maps 5xx after create to unknown, 4xx through the table, and never logs the token', async () => {
    const { ctx, platform, lines } = setup('lookup', 'super-secret-sandbox-token');
    platform.injectFault({ partKey: 'cc:p5' }, 'server_error_after_create');
    expect((await sandboxConnector.commit(ctx, part('p5'), {}, null, 'cc:p5')).outcome).toBe('unknown');
    platform.injectFault({ partKey: 'cc:p6' }, 'reject_validation');
    const rejected = await sandboxConnector.commit(ctx, part('p6'), {}, null, 'cc:p6');
    expect(rejected.outcome === 'rejected' && rejected.kind).toBe('validation');
    platform.injectFault({ partKey: 'cc:p7' }, 'rate_limit');
    const limited = await sandboxConnector.commit(ctx, part('p7'), {}, null, 'cc:p7');
    expect(limited.outcome === 'rejected' && limited.kind).toBe('rate_limited');
    expect(limited.outcome === 'rejected' && limited.retryAt?.getTime()).toBe(ctx.now().getTime() + 30_000);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain('super-secret-sandbox-token');
  });

  it('validates text length and media count (pure)', () => {
    const long = 'x'.repeat(501);
    const r = sandboxConnector.validate(part('v', long), {}, []);
    expect(r.map((x) => x.rule)).toContain('text.root.max');
    expect(sandboxConnector.validate(part('v', ''), {}, []).map((x) => x.rule)).toContain('text.empty');
    expect(sandboxConnector.validate(part('v', 'ok'), {}, [])).toEqual([]);
  });
});
