/**
 * Security hardening from the 2026-11-12 review (first-run.md §11-12):
 *   - request bodies are size-limited before anyone is signed in, even when sent without a length;
 *   - sign-up and sign-in answers do not carry the raw session token;
 *   - /api answers are never cached, and HSTS is sent when the app is served over https;
 *   - the Sandbox platform looks a container up as its own key only;
 *   - an image with more pixels than the cap is refused when it is probed;
 *   - logs mask connection-string passwords and signed media links.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import rawSharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';
import { loggablePath } from '../../src/api/middleware';
import { SANDBOX_KEY_HEADER } from '../../src/connectors/sandbox/api';
import { createSandboxPlatform } from '../../src/connectors/sandbox/platform';
import { cleanReason, isSecretKey, REASON_MAX, redactString, REDACTED } from '../../src/log';
import { probeImage } from '../../src/media/probe';
import { MAX_IMAGE_PIXELS } from '../../src/media/sharp';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, jsonInit, testConfig, type TestApp } from '../helpers/fixtures';

const tdb = useTestDatabase();
const OWNER = { name: 'Owner', email: 'owner@example.com', password: 'correct-horse-battery' };

describe('request size limits and session token (sign-in is open to the internet)', () => {
  let ta: TestApp;

  it('refuses an oversized sign-in body, with or without a declared length, before reading it all', async () => {
    ta = createTestApp(tdb());
    const origin = ta.deps.config.appOrigin;
    const big = JSON.stringify({ email: 'owner@example.com', password: 'x'.repeat(40_000) });
    const declared = await ta.app.request('/api/auth/sign-in/email', { method: 'POST', headers: { origin, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(big)) }, body: big });
    expect(declared.status).toBe(413);
    expect(await declared.json()).toMatchObject({ code: 'payload_too_large' });

    // No Content-Length (a chunked body): counted while it streams.
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent++;
        if (sent > 200) controller.close();
        else controller.enqueue(new TextEncoder().encode('x'.repeat(1024)));
      },
    });
    const chunked = await ta.app.request('/api/auth/sign-in/email', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: stream, duplex: 'half' } as RequestInit);
    expect(chunked.status).toBe(413);
    // It stopped reading soon after 16 KB instead of taking all 200 KB.
    expect(sent).toBeLessThan(40);

    // A stranger's body on a route that needs a session is refused before it is read at all.
    let pulled = 0;
    const unread = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        if (pulled > 600) controller.close();
        else controller.enqueue(new TextEncoder().encode('x'.repeat(1024)));
      },
    });
    const stranger = await ta.app.request('/api/pieces', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: unread, duplex: 'half' } as RequestInit);
    expect(stranger.status).toBe(401);
    expect(pulled).toBeLessThan(5);
    // The other public paths get the small limit too.
    const install = await ta.app.request('/api/install', { method: 'POST', headers: { origin, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(big)) }, body: big });
    expect(install.status).toBe(413);
    expect(await tdb().dbs.owner.selectFrom('user').select('id').execute()).toHaveLength(0);
  });

  it('sign-up and sign-in set the cookie but never return the session token to the page', async () => {
    const up = await ta.app.request('/api/auth/sign-up/email', jsonInit(ta.deps, 'POST', OWNER));
    expect(up.status).toBe(200);
    const cookieValue = up.headers.getSetCookie().find((c) => /session_token=/.test(c));
    expect(cookieValue).toBeDefined();
    const upBody = (await up.json()) as Record<string, unknown>;
    expect(upBody).not.toHaveProperty('token');
    expect(upBody).toHaveProperty('user');

    const inRes = await ta.app.request('/api/auth/sign-in/email', jsonInit(ta.deps, 'POST', { email: OWNER.email, password: OWNER.password }));
    expect(inRes.status).toBe(200);
    expect(inRes.headers.getSetCookie().some((c) => /session_token=/.test(c))).toBe(true);
    const text = await inRes.text();
    expect(JSON.parse(text)).not.toHaveProperty('token');
    // The token is the first part of the signed cookie value: it must not be anywhere in the body.
    const token = decodeURIComponent((cookieValue ?? '').split(';')[0]?.split('=')[1] ?? '').split('.')[0] ?? '';
    expect(token.length).toBeGreaterThan(10);
    expect(JSON.stringify(upBody)).not.toContain(token);
  });

  it('refuses a JSON body over 1 MB on other /api routes, and marks /api answers as never cached', async () => {
    const inRes = await ta.app.request('/api/auth/sign-in/email', jsonInit(ta.deps, 'POST', { email: OWNER.email, password: OWNER.password }));
    const cookie = inRes.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const huge = JSON.stringify({ name: 'x'.repeat(1_100_000) });
    const res = await ta.app.request('/api/workspace', { method: 'PATCH', headers: { origin: ta.deps.config.appOrigin, cookie, 'content-type': 'application/json' }, body: huge });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: 'payload_too_large' });
    // The public health answer names no tool versions and no driver text.
    const healthz = (await (await ta.app.request('/api/healthz')).json()) as { checks: Record<string, { ok: boolean; detail?: string }> };
    expect(healthz.checks.media).not.toHaveProperty('detail');

    for (const path of ['/api/health', '/api/me', '/api/channels']) {
      const r = await ta.app.request(path, { headers: { cookie } });
      expect(r.status, path).toBe(200);
      expect(r.headers.get('cache-control'), path).toBe('no-store');
    }
  });

  it('sends HSTS only when the app is served over https', async () => {
    const plain = await ta.app.request('/api/health');
    expect(plain.headers.get('strict-transport-security')).toBeNull();
    const https = createTestApp(tdb(), { config: testConfig(tdb(), { APP_URL: 'https://cloudy.example.com' }) });
    const res = await https.app.request('/api/health', { headers: { host: 'cloudy.example.com' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('strict-transport-security')).toBe('max-age=15552000');
  });
});

describe('Sandbox platform container lookup', () => {
  it('treats __proto__ and other inherited names as unknown ids', async () => {
    const sandbox = createSandboxPlatform({});
    const key = { [SANDBOX_KEY_HEADER]: sandbox.accessKey };
    for (const id of ['__proto__', 'constructor', 'toString']) {
      const read = await sandbox.app.request(`/v1/containers/${id}`, { headers: key });
      expect(read.status, id).toBe(404);
      const publish = await sandbox.app.request(`/v1/containers/${id}/publish`, { method: 'POST', headers: key });
      expect(publish.status, id).toBe(404);
    }
    expect(({} as Record<string, unknown>).status).toBeUndefined();
    expect(({} as Record<string, unknown>).postId).toBeUndefined();
  });
});

describe('image pixel cap', () => {
  let dir: string | null = null;
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('refuses an image over the cap when it is probed, and accepts one under it', async () => {
    dir = await mkdtemp(join(tmpdir(), 'cc-pixels-'));
    // A flat image compresses to a few kilobytes whatever its size: small file, enormous decode.
    const side = Math.ceil(Math.sqrt(MAX_IMAGE_PIXELS)) + 40;
    const huge = join(dir, 'huge.png');
    await rawSharp({ create: { width: side, height: side, channels: 3, background: '#102030' }, limitInputPixels: false }).png({ compressionLevel: 1 }).toFile(huge);
    const tools = { ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' };
    await expect(probeImage(tools, huge)).rejects.toMatchObject({ code: 'unreadable_media', message: expect.stringContaining('megapixels') });

    const ok = join(dir, 'ok.png');
    await rawSharp({ create: { width: 1200, height: 800, channels: 3, background: '#102030' } }).png().toFile(ok);
    expect(await probeImage(tools, ok)).toMatchObject({ kind: 'image', width: 1200, height: 800 });
  });
});

describe('reasons stored on deliveries and channels', () => {
  it('are masked and bounded before they are stored, whatever a platform wrote', () => {
    expect(cleanReason('Posting failed.')).toBe('Posting failed.');
    expect(cleanReason('Instagram could not fetch https://cloudy.example.com/m/AWFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6NTY3OA.q83vEjRWeJCrze8SNFZ4kA')).toBe(`Instagram could not fetch https://cloudy.example.com/m/${REDACTED}`);
    expect(cleanReason('Bad request: access_token=IGQV123456 was refused')).not.toContain('IGQV123456');
    const long = cleanReason('x'.repeat(3_000_000));
    expect(long.length).toBe(REASON_MAX);
    expect(long.endsWith('...')).toBe(true);
  });
});

describe('log redaction (first-run.md §12)', () => {
  it('masks connection-string passwords, signed media links and database URL fields', () => {
    expect(redactString('connect failed: postgres://cloudclipp_app:s3cr3t-pw@127.0.0.1:5432/cloudclipp')).toBe(`connect failed: postgres://cloudclipp_app:${REDACTED}@127.0.0.1:5432/cloudclipp`);
    expect(redactString('mysql://u123_cloudy:pa55@127.0.0.1:3306/u123_db')).toBe(`mysql://u123_cloudy:${REDACTED}@127.0.0.1:3306/u123_db`);
    expect(redactString('fetch https://cloudy.example.com/m/AbCdEfGhIjKlMnOpQrStUvWxYz012345 failed')).toBe(`fetch https://cloudy.example.com/m/${REDACTED} failed`);
    // A real link is <payload>.<signature>: both halves go.
    expect(redactString('GET /m/AWFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6NTY3OA.q83vEjRWeJCrze8SNFZ4kA 200')).toBe(`GET /m/${REDACTED} 200`);
    // A platform may echo the link with JSON-escaped or URL-encoded slashes.
    expect(redactString('{"error":"cannot fetch https:\\/\\/cloudy.example.com\\/m\\/AWFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6NTY3OA.q83vEjRWeJCrze8SNFZ4kA"}')).not.toContain('q83vEjRWeJCrze8SNFZ4kA');
    expect(redactString('url=https%3A%2F%2Fcloudy.example.com%2Fm%2FAWFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6NTY3OA.q83vEjRWeJCrze8SNFZ4kA')).not.toContain('AWFiY2Rl');
    // Passwords holding "@" or quotes, and an empty user name.
    expect(redactString('postgres://user:p@ss@host:5432/db')).toBe(`postgres://user:${REDACTED}@host:5432/db`);
    expect(redactString(`mysql://u:pa'ss"x@h/db`)).toBe(`mysql://u:${REDACTED}@h/db`);
    expect(redactString('redis://:onlypass@host:6379')).toBe(`redis://:${REDACTED}@host:6379`);
    expect(redactString('https://example.com:8080/a@b')).toBe('https://example.com:8080/a@b');
    // The patterns stay fast on hostile input (a long path or platform answer made of "a-a-a-…").
    const hostile = 'a-'.repeat(200_000);
    const started = performance.now();
    redactString(hostile);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(loggablePath(`/${'a-'.repeat(5000)}`).length).toBeLessThan(520);
    // Ordinary URLs and short paths are left alone.
    expect(redactString('GET https://api.linkedin.com/rest/posts took 120 ms')).toBe('GET https://api.linkedin.com/rest/posts took 120 ms');
    expect(redactString('/m/short')).toBe('/m/short');
    for (const key of ['DATABASE_URL', 'APP_DATABASE_URL', 'WORKER_DATABASE_URL']) expect(isSecretKey(key), key).toBe(true);
    expect(loggablePath('/m/AbCdEfGhIjKlMnOpQrStUvWxYz012345')).toBe('/m/[redacted]');
    expect(loggablePath('/api/me')).toBe('/api/me');
  });
});
