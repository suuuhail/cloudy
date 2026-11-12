/**
 * Regression test from the M1 review: no open redirect on PORT (task: "redirect handling"). Every 3xx the app answers must stay
 * on APP_URL's origin or go to the fixed Google consent host.
 */
import { describe, expect, it } from 'vitest';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, signUp } from '../helpers/fixtures';

const tdb = useTestDatabase();
const EVIL = 'https://evil.example/phish';

describe('redirects', () => {
  it('no GET under /api redirects to a host other than APP_URL or accounts.google.com', async () => {
    const ta = createTestApp(tdb());
    const cookie = await signUp(ta);
    const enc = encodeURIComponent(EVIL);
    const paths = [
      `/api/auth/reset-password/not-a-token?callbackURL=${enc}`,
      `/api/auth/verify-email?token=x&callbackURL=${enc}`,
      `/api/auth/error?error=x&callbackURL=${enc}`,
      `/api/auth/callback/google?state=x&code=y&callbackURL=${enc}`,
      `/api/connect/youtube/start?reconnectChannelId=${enc}`,
      `/api/connect/youtube/start?redirect=${enc}&next=${enc}`,
      `/api/connect/youtube/callback?state=AAAAAAAAAAAAAAAAAAAAAA&code=x&redirect_uri=${enc}`,
      `//evil.example/`,
      `/\\evil.example/`,
    ];
    const bad: string[] = [];
    for (const p of paths) {
      for (const c of [cookie, '']) {
        const res = await ta.app.request(p, { headers: c ? { cookie: c } : {} });
        const loc = res.headers.get('location');
        if (res.status >= 300 && res.status < 400 && loc) {
          const u = new URL(loc, ta.deps.config.APP_URL);
          if (u.origin !== ta.deps.config.appOrigin && u.origin !== 'https://accounts.google.com') bad.push(`${p} (${c ? 'signed in' : 'anonymous'}) -> ${res.status} ${loc}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('exposes only the Better Auth routes M1 uses; get-session carries no raw token; foreign callbackURL refused', async () => {
    const ta = createTestApp(tdb());
    const cookie = await signUp(ta).catch(async () => {
      // An owner may already exist in this file's database: sign in instead.
      const r = await ta.app.request('/api/auth/sign-in/email', { method: 'POST', headers: { origin: ta.deps.config.appOrigin, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.com', password: 'correct-horse-battery' }) });
      return r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    });
    for (const p of ['/api/auth/reset-password/x', '/api/auth/verify-email?token=x', '/api/auth/list-sessions', '/api/auth/error', '/api/auth/ok']) {
      const res = await ta.app.request(p, { headers: { cookie } });
      expect(res.status, p).toBe(404);
    }
    const s = await ta.app.request('/api/auth/get-session', { headers: { cookie } });
    expect(s.status).toBe(200);
    const body = (await s.json()) as { session?: Record<string, unknown>; user?: unknown };
    expect(body.user).toBeTruthy();
    expect(body.session).toBeTruthy();
    expect(body.session && 'token' in body.session).toBe(false);
    const evil = await ta.app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { origin: ta.deps.config.appOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@example.com', password: 'whatever-123', callbackURL: EVIL }),
    });
    expect(evil.status).toBe(400);
  });
});
