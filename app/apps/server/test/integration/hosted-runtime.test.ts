/**
 * The Hostinger runtime (docs/PLAN.md §3.1, §3.4, §3.5; ADR 0002):
 *   - HOSTING=hostinger refuses development defaults and an install anyone could claim;
 *   - the owner account can only be created with the setup key;
 *   - /api/healthz judges the publisher by its heartbeat file, not by this process;
 *   - signed media is served on the main address, with its own headers;
 *   - the cron publisher runs the engine once, and two runs never work side by side.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SETUP_KEY_HEADER } from '@cloudclipp/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/config/index';
import { HttpClient } from '../../src/connectors/http';
import { withNamedLock } from '../../src/db/index';
import { publisherLockPurpose, runPublisher } from '../../src/cron/publisher';
import { createMediaService } from '../../src/media/index';
import { MEDIA_LISTENER_HEADER } from '../../src/media/reachability';
import { PUBLISHER_HEARTBEAT, readHeartbeat, writeHeartbeat } from '../../src/runtime/heartbeat';
import { Vault } from '../../src/vault/index';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, jsonInit, silentLogger, testConfig } from '../helpers/fixtures';

const tdb = useTestDatabase();
const OWNER = { name: 'Owner', email: 'owner@example.com', password: 'correct-horse-battery' };
const SETUP_KEY = 'setup-key-for-tests-0123456789';
const SITE = 'https://cloudy.example.com';

let dataDir: string;
beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'cc-hosted-'));
});
afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

const hosted = (extra: Record<string, string> = {}) =>
  testConfig(tdb(), { HOSTING: 'hostinger', APP_URL: SITE, SETUP_KEY, DATA_DIR: dataDir, ENABLE_SANDBOX: '', ...extra });

describe('HOSTING=hostinger settings', () => {
  it('refuses development defaults, a relative data folder and a missing setup key', () => {
    const problems = (overrides: Record<string, string>): string[] => {
      try {
        hosted(overrides);
        return [];
      } catch (err) {
        if (!(err instanceof ConfigError)) throw err;
        return err.issues.map((i) => i.path);
      }
    };
    expect(problems({})).toEqual([]);
    expect(problems({ APP_URL: 'http://cloudy.example.com' })).toContain('APP_URL');
    expect(problems({ SETUP_KEY: '' })).toContain('SETUP_KEY');
    expect(problems({ SETUP_KEY: 'short' })).toContain('SETUP_KEY');
    expect(problems({ DATA_DIR: './.data' })).toContain('DATA_DIR');
    expect(problems({ DATABASE_URL: 'mysql://root:cloudy-dev-only@127.0.0.1:33306/cloudy' })).toContain('DATABASE_URL');
  });

  it('fills in what follows from the mode: no Sandbox unless asked for, media on the main address', () => {
    const c = hosted();
    expect(c.hosted).toBe(true);
    expect(c.ENABLE_SANDBOX).toBe(false);
    // Its posts are in the database, so it works across the website and the cron job (ADR 0023 §7).
    expect(hosted({ ENABLE_SANDBOX: 'true' }).ENABLE_SANDBOX).toBe(true);
    expect(c.mediaOnMainAddress).toBe(true);
    expect(c.MEDIA_PUBLIC_URL).toBe(SITE);
    // Locally nothing changes: the Sandbox is on and media keeps its own listener.
    const local = testConfig(tdb(), { ENABLE_SANDBOX: '' });
    expect(local.hosted).toBe(false);
    expect(local.ENABLE_SANDBOX).toBe(true);
    expect(local.mediaOnMainAddress).toBe(false);
    expect(local.MEDIA_PUBLIC_URL).toBeUndefined();
  });

  it('hands out media links on the relay (MEDIA_RELAY_URL) while still serving /m/… on the main address', async () => {
    const c = hosted({ MEDIA_RELAY_URL: 'https://media.example.com/' });
    expect(c.mediaOnMainAddress).toBe(true);
    expect(c.MEDIA_RELAY_URL).toBe('https://media.example.com');
    expect(c.MEDIA_PUBLIC_URL).toBe('https://media.example.com');
    // The relay forwards with the site's own Host header, so the main app must still answer /m/….
    const ta = createTestApp(tdb(), { config: c });
    const res = await ta.app.request('/m/not-a-real-token', { method: 'HEAD', headers: { host: 'cloudy.example.com' } });
    expect(res.status).not.toBe(421);
    expect(res.headers.get(MEDIA_LISTENER_HEADER)).toBe('1');
  });

  it('refuses a relay that cannot work', () => {
    const problems = (overrides: Record<string, string>): string[] => {
      try {
        hosted(overrides);
        return [];
      } catch (err) {
        if (!(err instanceof ConfigError)) throw err;
        return err.issues.map((i) => i.path);
      }
    };
    expect(problems({ MEDIA_RELAY_URL: 'http://media.example.com' })).toContain('MEDIA_RELAY_URL');
    expect(problems({ MEDIA_RELAY_URL: 'https://media.example.com/m' })).toContain('MEDIA_RELAY_URL');
    expect(problems({ MEDIA_RELAY_URL: 'https://user:pass@media.example.com' })).toContain('MEDIA_RELAY_URL');
    expect(problems({ MEDIA_RELAY_URL: 'https://media.example.com', MEDIA_PUBLIC_URL: 'https://tunnel.example.com' })).toContain('MEDIA_RELAY_URL');
  });
});

describe('claiming the install with the setup key', () => {
  it('asks for the key, refuses a wrong one, accepts the right one, and never asks again', async () => {
    const config = hosted();
    const ta = createTestApp(tdb(), { config });
    const install = async () => (await (await ta.app.request('/api/install', { headers: { host: 'cloudy.example.com' } })).json()) as Record<string, unknown>;
    expect(await install()).toMatchObject({ hasOwner: false, setupKeyRequired: true, sandboxEnabled: false });

    const signUp = (key?: string) => {
      const init = jsonInit(ta.deps, 'POST', OWNER);
      const headers = new Headers(init.headers);
      headers.set('host', 'cloudy.example.com');
      if (key !== undefined) headers.set(SETUP_KEY_HEADER, key);
      return ta.app.request('/api/auth/sign-up/email', { ...init, headers });
    };
    for (const wrong of [undefined, '', 'x'.repeat(SETUP_KEY.length), `${SETUP_KEY}x`]) {
      const res = await signUp(wrong);
      expect(res.status).toBe(403);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ code: 'setup_key_required' });
      // The answer never repeats the key.
      expect(JSON.stringify(body)).not.toContain(SETUP_KEY);
    }
    expect(await tdb().dbs.owner.selectFrom('user').select('id').execute()).toHaveLength(0);

    expect((await signUp(SETUP_KEY)).status).toBe(200);
    expect(await tdb().dbs.owner.selectFrom('user').select('id').execute()).toHaveLength(1);
    expect(await install()).toMatchObject({ hasOwner: true, setupKeyRequired: false });
    // With an owner in place the key opens nothing: a later account needs an invite (ADR 0009).
    const again = await signUp(SETUP_KEY);
    expect(again.status).toBe(403);
    expect(await again.json()).toMatchObject({ code: 'invite_required' });
  });
});

describe('health on Hostinger follows the publisher heartbeat', () => {
  it('fails without a heartbeat, passes with a fresh one, fails again when it is older than 90 s', async () => {
    const config = hosted();
    let now = new Date();
    const ta = createTestApp(tdb(), { config, now: () => now });
    const healthz = async () => {
      const res = await ta.app.request('/api/healthz', { headers: { host: 'cloudy.example.com' } });
      return { status: res.status, body: (await res.json()) as { checks: { dispatcher: { ok: boolean; detail?: string } }; dispatcherLastTickAt: string | null } };
    };
    const none = await healthz();
    expect(none.status).toBe(503);
    expect(none.body.checks.dispatcher).toMatchObject({ ok: false });
    expect(none.body.dispatcherLastTickAt).toBeNull();

    const beatAt = new Date();
    await writeHeartbeat(dataDir, PUBLISHER_HEARTBEAT, beatAt);
    expect((await readHeartbeat(dataDir, PUBLISHER_HEARTBEAT))?.at.toISOString()).toBe(beatAt.toISOString());
    now = new Date(beatAt.getTime() + 60_000);
    const fresh = await healthz();
    expect(fresh.body.checks.dispatcher).toEqual({ ok: true });
    expect(fresh.body.dispatcherLastTickAt).toBe(beatAt.toISOString());

    now = new Date(beatAt.getTime() + 91_000);
    const stale = await healthz();
    expect(stale.status).toBe(503);
    expect(stale.body.checks.dispatcher.ok).toBe(false);
  });
});

describe('signed media on the main address', () => {
  it('answers /m/:token itself with the media headers; locally the main app still refuses it', async () => {
    const config = hosted();
    const ta = createTestApp(tdb(), { config });
    const bad = await ta.app.request('/m/not-a-token', { headers: { host: 'cloudy.example.com' } });
    expect(bad.status).toBe(404);
    // Answered by the media handler (reachability checks look for this), not by the app's own 404.
    expect(bad.headers.get(MEDIA_LISTENER_HEADER)).toBe('1');
    expect(bad.headers.get('cache-control')).toBe('no-store');
    // Other methods and deeper paths never reach it.
    const post = await ta.app.request('/m/not-a-token', { method: 'POST', headers: { host: 'cloudy.example.com', origin: SITE } });
    expect(post.status).toBe(404);
    expect(post.headers.get(MEDIA_LISTENER_HEADER)).toBeNull();

    const local = createTestApp(tdb());
    const refused = await local.app.request('/m/not-a-token');
    expect(refused.status).toBe(404);
    expect(refused.headers.get(MEDIA_LISTENER_HEADER)).toBeNull();
  });
});

describe('the cron publisher', () => {
  it('runs the engine once and writes its heartbeat; a second run beside it does nothing', async () => {
    const config = hosted();
    const log = silentLogger();
    const vault = Vault.fromBase64(config.CLOUDCLIPP_KEK);
    const dbs = tdb().dbs;
    const deps = () => ({ config, dbs, log, vault, media: createMediaService({ config, dbs, log, vault }), http: new HttpClient({ log }) });

    await rm(join(dataDir, 'heartbeat'), { recursive: true, force: true });
    const first = runPublisher(deps(), { runMs: 2_500, graceMs: 5_000 });
    // Give the first run time to take the lock, then start a second one.
    await new Promise((r) => setTimeout(r, 800));
    const second = await runPublisher(deps(), { runMs: 500, graceMs: 1_000 });
    expect(second).toEqual({ ran: false, reason: 'another_run_is_working' });

    const done = await first;
    expect(done.ran).toBe(true);
    if (done.ran) {
      expect(done.lockLost).toBe(false);
      expect(done.summary.stoppedBy).toBe('deadline');
      expect(done.summary.sweeps).toBeGreaterThanOrEqual(1);
      expect(done.summary.ticks).toBeGreaterThanOrEqual(1);
    }
    expect(await readHeartbeat(dataDir, PUBLISHER_HEARTBEAT)).not.toBeNull();

    // The lock is free again, and it is not a name a stranger could guess.
    const purpose = publisherLockPurpose(config.AUTH_SECRET);
    expect(purpose).toMatch(/^publisher-[0-9a-f]{24}$/);
    expect(purpose).not.toBe(publisherLockPurpose(`${config.AUTH_SECRET}x`));
    const after = await withNamedLock(dbs.worker, purpose, async () => 'free');
    expect(after).toMatchObject({ acquired: true, value: 'free' });
  });

  it('ends early on a stop signal', async () => {
    const config = hosted();
    const log = silentLogger();
    const vault = Vault.fromBase64(config.CLOUDCLIPP_KEK);
    const dbs = tdb().dbs;
    const stop = new AbortController();
    const started = Date.now();
    const run = runPublisher({ config, dbs, log, vault, media: createMediaService({ config, dbs, log, vault }), http: new HttpClient({ log }) }, { runMs: 60_000, graceMs: 5_000, signal: stop.signal });
    setTimeout(() => stop.abort(), 1_000);
    const res = await run;
    expect(res.ran).toBe(true);
    if (res.ran) expect(res.summary.stoppedBy).toBe('signal');
    expect(Date.now() - started).toBeLessThan(20_000);
  });
});
