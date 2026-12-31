/**
 * API skeleton: health, auth (first-user signup only), session, Origin check, problem+json errors,
 * me/workspace, every first-run.md §8 endpoint mounted (no 501 left) and the separate media listener.
 */
import { describe, expect, it } from 'vitest';
import { endpoints, healthzResponseSchema, meResponseSchema, problemDetailsSchema } from '@cloudclipp/shared';
import { toProblem } from '../../src/api/problem';
import { JSON_MAX_NESTING, jsonNesting, JsonNotStorableError } from '../../src/db/index';
import { createMediaListenerApp } from '../../src/media/listener';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, jsonInit, signUp, silentLogger, type TestApp } from '../helpers/fixtures';

const tdb = useTestDatabase();

async function problem(res: Response) {
  expect(res.headers.get('content-type')).toContain('application/problem+json');
  return problemDetailsSchema.parse(await res.json());
}

describe('API skeleton', () => {
  let ta: TestApp;
  let cookie = '';

  it('answers health and install status without a session', async () => {
    ta = createTestApp(tdb());
    const health = await ta.app.request('/api/health');
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok' });
    const install = await ta.app.request('/api/install');
    expect(await install.json()).toEqual({ hasOwner: false, sandboxEnabled: true, setupKeyRequired: false, guestLogin: false });
  });

  it('requires a session for /api/me', async () => {
    const res = await ta.app.request('/api/me');
    expect(res.status).toBe(401);
    expect((await problem(res)).title).toBe('Not signed in');
  });

  it('refuses mutating requests from another origin', async () => {
    const res = await ta.app.request('/api/auth/sign-up/email', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x', email: 'x@example.com', password: 'password123' }),
    });
    expect(res.status).toBe(403);
    expect((await problem(res)).code).toBe('bad_origin');
    const noOrigin = await ta.app.request('/api/workspace', { method: 'PATCH', body: '{}' });
    expect(noOrigin.status).toBe(403);
  });

  it('signs up the first user as owner of a new workspace in their timezone', async () => {
    cookie = await signUp(ta, { email: 'owner@example.com', timezone: 'Europe/London' });
    const res = await ta.app.request('/api/me', { headers: { cookie } });
    expect(res.status).toBe(200);
    const me = meResponseSchema.parse(await res.json());
    expect(me.user.email).toBe('owner@example.com');
    expect(me.role).toBe('owner');
    expect(me.workspace.timezone).toBe('Europe/London');
    expect(me.workspace.maxLatenessMinutes).toBe(60);
    expect(await (await ta.app.request('/api/install')).json()).toMatchObject({ hasOwner: true });
  });

  it('once an owner exists, sign-up needs an invite (ADR 0009)', async () => {
    const res = await ta.app.request(
      '/api/auth/sign-up/email',
      jsonInit(ta.deps, 'POST', { name: 'Second', email: 'second@example.com', password: 'password12345' }),
    );
    expect(res.status).toBe(403);
    expect(await problem(res)).toMatchObject({ code: 'invite_required', detail: 'Cloudy accounts are by invitation. Ask the owner for an invite link.' });
  });

  it('signs in again with the password', async () => {
    const res = await ta.app.request('/api/auth/sign-in/email', jsonInit(ta.deps, 'POST', { email: 'owner@example.com', password: 'correct-horse-battery' }));
    expect(res.status).toBe(200);
    const bad = await ta.app.request('/api/auth/sign-in/email', jsonInit(ta.deps, 'POST', { email: 'owner@example.com', password: 'wrong-password' }));
    expect(bad.status).toBe(401);
  });

  it('updates the workspace and validates the body', async () => {
    const ok = await ta.app.request('/api/workspace', jsonInit(ta.deps, 'PATCH', { name: 'Acme', maxLatenessMinutes: 90 }, cookie));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ workspace: { name: 'Acme', maxLatenessMinutes: 90 } });
    const bad = await ta.app.request('/api/workspace', jsonInit(ta.deps, 'PATCH', { timezone: 'Mars/Olympus' }, cookie));
    expect(bad.status).toBe(400);
    expect((await problem(bad)).errors?.[0]?.path).toBe('timezone');
    // Saving the same values again changes no row; the answer is still the workspace (the row
    // is read back after the update, there is no UPDATE … RETURNING on MariaDB).
    const same = await ta.app.request('/api/workspace', jsonInit(ta.deps, 'PATCH', { name: 'Acme', maxLatenessMinutes: 90 }, cookie));
    expect(same.status).toBe(200);
    expect(await same.json()).toMatchObject({ workspace: { name: 'Acme', maxLatenessMinutes: 90, timezone: 'Europe/London' } });
  });

  it('answers 422 to a body nested deeper than a JSON column can hold, whatever the route', async () => {
    // MariaDB stores JSON up to JSON_MAX_NESTING (31) levels of lists and objects and refuses
    // more with an unexplained CHECK failure (Postgres had no limit). The API says so itself.
    const nested = (levels: number): unknown => {
      let v: unknown = 'leaf';
      for (let i = 0; i < levels; i++) v = i % 2 === 0 ? [v] : { v };
      return v;
    };
    expect(jsonNesting({ doc: nested(JSON_MAX_NESTING) })).toBe(JSON_MAX_NESTING + 1);
    for (const [method, path] of [
      ['PATCH', '/api/workspace'],
      ['POST', '/api/pieces'],
      ['POST', '/api/campaigns'],
    ] as const) {
      const deep = await ta.app.request(path, jsonInit(ta.deps, method, { doc: nested(JSON_MAX_NESTING) }, cookie));
      expect(deep.status, path).toBe(422);
      expect((await problem(deep)).code, path).toBe('json_too_deep');
    }
    // One level less is an ordinary body again: judged by the route's own schema.
    const fits = await ta.app.request('/api/workspace', jsonInit(ta.deps, 'PATCH', { name: 'Acme', doc: nested(JSON_MAX_NESTING - 1) }, cookie));
    expect(fits.status).not.toBe(422);
    // The backstop for a value that reaches the database layer anyway is a 422 too, not a 500.
    expect(toProblem(new JsonNotStorableError('nested too deep')).status).toBe(422);
  });

  it('does not find an id written in upper case (ids are compared byte for byte)', async () => {
    const res = await ta.app.request('/api/pieces/00000000-0000-4000-8000-00000000ABCD', { headers: { cookie } });
    expect(res.status).toBe(404);
    expect((await problem(res)).code).toBe('not_found');
  });

  it('mounts every first-run.md §8 endpoint (no 501 stubs left)', async () => {
    // Deleting a post exists for guests of the demo only (ADR 0023 §5; guest-access.test.ts tries it as both).
    const routed = Object.values(endpoints).filter((e) => !['/api/health', '/api/healthz', '/api/install'].includes(e.path) && e !== endpoints.deletePiece);
    expect(routed.length).toBeGreaterThan(15);
    const isUnrouted = async (res: Response) => {
      if (res.status === 501) return true;
      if (res.status !== 404 || !(res.headers.get('content-type') ?? '').includes('problem+json')) return false;
      return (await problem(res)).detail === 'Endpoint not found.';
    };
    for (const e of routed) {
      const path = e.path.replace(':id', '00000000-0000-4000-8000-000000000000').replace(':platform', 'youtube');
      const res = await ta.app.request(path, jsonInit(ta.deps, e.method, e.method === 'GET' || e.method === 'DELETE' ? undefined : {}, cookie));
      expect(await isUnrouted(res), `${e.method} ${e.path} answered ${res.status}`).toBe(false);
    }
    for (const [method, path] of [
      ['POST', '/api/media'],
      ['GET', '/api/media/00000000-0000-4000-8000-000000000000/content'],
      ['GET', '/api/connect/youtube/start'],
      ['GET', '/api/connect/youtube/callback'],
    ] as const) {
      const res = await ta.app.request(path, jsonInit(ta.deps, method, undefined, cookie));
      expect(await isUnrouted(res), `${method} ${path} answered ${res.status}`).toBe(false);
    }
    // The catch-all still answers unknown paths with the routing 404.
    expect(await isUnrouted(await ta.app.request('/api/definitely-not-a-route', { headers: { cookie } }))).toBe(true);
  });

  it('never serves signed media on the app port (only the media listener does)', async () => {
    for (const method of ['GET', 'HEAD'] as const) {
      const res = await ta.app.request('/m/some-token', { method });
      expect(res.status).toBe(404);
      expect(res.headers.get('x-cloudclipp-media')).toBeNull();
    }
  });

  it('answers 404 problem+json for unknown API paths', async () => {
    const res = await ta.app.request('/api/nope', { headers: { cookie } });
    expect(res.status).toBe(404);
    expect((await problem(res)).status).toBe(404);
  });

  it('reports deep health (503 until the engine dispatcher ticks)', async () => {
    const res = await ta.app.request('/api/healthz');
    expect(res.status).toBe(503);
    const body = healthzResponseSchema.parse(await res.json());
    expect(body.checks.database.ok).toBe(true);
    expect(body.checks.unclaimed.ok).toBe(true);
    expect(body.checks.dispatcher.ok).toBe(false);
  });

  it('serves the fake platform mount to the Sandbox connector only (per-boot access key)', async () => {
    const { createSandboxPlatform } = await import('../../src/connectors/sandbox/platform');
    const { SANDBOX_KEY_HEADER } = await import('../../src/connectors/sandbox/api');
    const sandbox = createSandboxPlatform();
    const withSandbox = createTestApp(tdb(), { sandbox });
    const key = { [SANDBOX_KEY_HEADER]: sandbox.accessKey };
    // No session or Origin applies; the access key does. The fake platform answers its own 404 for unknown paths.
    const unknown = await withSandbox.app.request('/sandbox-platform/posts', { method: 'POST', headers: key });
    expect(unknown.status).toBe(404);
    const created = await withSandbox.app.request('/sandbox-platform/v1/accounts/acct-1/posts', {
      method: 'POST',
      headers: { ...key, 'content-type': 'application/json', 'idempotency-key': 'cc:test-part' },
      body: JSON.stringify({ text: 'hello from the API test' }),
    });
    expect(created.status).toBe(201);
    // Without the key (any other caller, e.g. a page on another site): refused, nothing stored.
    const forged = await withSandbox.app.request('/sandbox-platform/v1/accounts/acct-1/posts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'forged' }) });
    expect(forged.status).toBe(403);
    const wrongKey = await withSandbox.app.request('/sandbox-platform/v1/accounts/acct-1/posts', { headers: { [SANDBOX_KEY_HEADER]: 'x'.repeat(sandbox.accessKey.length) } });
    expect(wrongKey.status).toBe(403);
    expect(sandbox.posts().map((p) => p.text)).toEqual(['hello from the API test']);
    sandbox.close();
  });
});

describe('media listener', () => {
  it('only answers GET/HEAD /m/:token', async () => {
    const t = tdb();
    const ta = createTestApp(t);
    const app = createMediaListenerApp({ media: ta.deps.media, log: silentLogger() });
    const get = await app.request('/m/some-token');
    expect(get.status).toBe(404); // malformed token
    expect(get.headers.get('x-cloudclipp-media')).toBe('1');
    const head = await app.request('/m/some-token', { method: 'HEAD' });
    expect(head.status).toBe(404);
    expect(head.headers.get('x-cloudclipp-media')).toBe('1');
    expect((await app.request('/m/some-token', { method: 'POST' })).status).toBe(404);
    expect((await app.request('/api/health')).status).toBe(404);
    expect((await app.request('/')).status).toBe(404);
  });
});
