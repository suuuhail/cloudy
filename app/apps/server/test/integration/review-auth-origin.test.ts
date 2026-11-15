/**
 * Regression test from the M1 review: first-user-only signup, session cookie flags, the Origin check on mutating routes, and the
 * unauthenticated /sandbox-platform mount (first-run.md §11, connectors.md §7).
 */
import { describe, expect, it } from 'vitest';
import { createSandboxPlatform } from '../../src/connectors/sandbox/platform';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, jsonInit, signUp, type TestApp } from '../helpers/fixtures';

const tdb = useTestDatabase();

describe('signup, cookies and Origin (first-run.md §11)', () => {
  let ta: TestApp;

  it('session cookie is httpOnly and SameSite=Lax', async () => {
    ta = createTestApp(tdb());
    const res = await ta.app.request(
      '/api/auth/sign-up/email',
      jsonInit(ta.deps, 'POST', { name: 'Owner', email: 'owner@example.com', password: 'correct-horse-battery' }),
    );
    expect(res.status).toBe(200);
    const session = res.headers.getSetCookie().find((c) => /session_token=/.test(c));
    expect(session).toBeDefined();
    expect(session).toMatch(/;\s*HttpOnly/i);
    expect(session).toMatch(/;\s*SameSite=Lax/i);
  });

  it('a second signup without an invite, through path variants, never creates a second user', async () => {
    for (const path of ['/api/auth/sign-up/email', '/api/auth/sign-up/email/', '/api/auth/sign-up/email?x=1']) {
      const res = await ta.app.request(path, jsonInit(ta.deps, 'POST', { name: 'Second', email: `second${path.length}@example.com`, password: 'password12345' }));
      // The exact path gets the 403 problem; Better Auth does not route the trailing-slash variant (404).
      expect([403, 404], path).toContain(res.status);
      if (res.status === 403) expect(await res.text(), path).toContain('"code":"invite_required"');
    }
    const users = await tdb().dbs.owner.selectFrom('user').select('id').execute();
    expect(users).toHaveLength(1);
  });

  it('mutating /api routes refuse look-alike and null origins', async () => {
    const cookie = await (async () => {
      const r = await ta.app.request('/api/auth/sign-in/email', jsonInit(ta.deps, 'POST', { email: 'owner@example.com', password: 'correct-horse-battery' }));
      return r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    })();
    for (const origin of ['null', 'http://localhost:5173.evil.example', 'http://localhost:51730', 'https://localhost:5173', 'http://127.0.0.1:5173']) {
      const res = await ta.app.request('/api/workspace', { method: 'PATCH', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'pwned' }) });
      expect(res.status, origin).toBe(403);
    }
  });
});

describe('/sandbox-platform mount (no session, no Origin check)', () => {
  it('a cross-site page cannot forge Sandbox posts or read the Sandbox feed without a session', async () => {
    const sandbox = createSandboxPlatform({});
    const ta = createTestApp(tdb(), { sandbox });
    // A "simple" CORS request (text/plain, no preflight) from another site, no cookie.
    const forged = await ta.app.request('/sandbox-platform/v1/accounts/acct-1/posts', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'text/plain' },
      body: JSON.stringify({ text: 'forged by another site' }),
    });
    const problems: string[] = [];
    // Expected: refused like every other mutating route (first-run.md §11 Origin check).
    if (forged.status !== 403) problems.push(`cross-site text/plain POST -> ${forged.status}`);
    if (sandbox.posts().some((p) => p.text === 'forged by another site')) problems.push('forged post stored in the Sandbox feed');

    // A DNS-rebinding page (Host: attacker, no cookie) reads posts by account or by sequential id.
    const byAccount = await ta.app.request('/sandbox-platform/v1/accounts/acct-1/posts', { headers: { host: 'attacker.example:8787' } });
    if (byAccount.status === 200) problems.push(`rebinding read of an account's posts -> 200 ${(await byAccount.text()).slice(0, 80)}`);
    const byId = await ta.app.request('/sandbox-platform/v1/posts/sp_000001', { headers: { host: 'attacker.example:8787' } });
    if (byId.status === 200) problems.push(`rebinding read by sequential id -> 200 ${(await byId.text()).slice(0, 80)}`);
    sandbox.close();
    expect(problems).toEqual([]);
  });
});
