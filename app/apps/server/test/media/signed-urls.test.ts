/**
 * Signed media URLs and the media listener (MEDIA_PORT app): HMAC tokens with expiry, tamper and
 * key checks, GET/HEAD/Range on /m/:token, 404 for everything else, and the public reachability
 * checks used by prechecks and the doctor.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Config } from '../../src/config/index';
import { createMediaListenerApp } from '../../src/media/listener';
import { createMediaService, type LocalMediaService } from '../../src/media/index';
import { checkMediaListenerReachable, checkSignedMediaUrl, MEDIA_LISTENER_HEADER, type FetchLike } from '../../src/media/reachability';
import { signMediaToken, verifyMediaToken } from '../../src/media/signing';
import { Vault } from '../../src/vault/index';
import { useTestDatabase } from '../helpers/db';
import { createWorkspace, silentLogger, testConfig } from '../helpers/fixtures';
import { makeMediaFixtures, type MediaFixtures } from './fixtures';

// ffmpeg work: generous limits even when run under a project with shorter defaults.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 300_000 });

const tdb = useTestDatabase();

describe('media tokens', () => {
  const key = randomBytes(32);
  const claims = { workspaceId: randomUUID(), assetId: randomUUID(), renditionId: null, expiresAt: new Date(Date.now() + 3600_000) };
  const now = new Date();

  it('round-trips asset and rendition claims', () => {
    const t = signMediaToken(key, claims);
    expect(t).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const v = verifyMediaToken(key, t, now);
    expect(v).toEqual({ ...claims, expiresAt: new Date(Math.floor(claims.expiresAt.getTime() / 1000) * 1000) });
    const withRendition = { ...claims, renditionId: randomUUID() };
    expect(verifyMediaToken(key, signMediaToken(key, withRendition), now)?.renditionId).toBe(withRendition.renditionId);
  });

  it('rejects expired tokens', () => {
    const t = signMediaToken(key, { ...claims, expiresAt: new Date(now.getTime() + 60_000) });
    expect(verifyMediaToken(key, t, new Date(now.getTime() + 59_000))).not.toBeNull();
    expect(verifyMediaToken(key, t, new Date(now.getTime() + 61_000))).toBeNull();
  });

  it('rejects tampered payloads, tags, other keys and malformed input', () => {
    const t = signMediaToken(key, claims);
    const [p = '', s = ''] = t.split('.');
    const flip = (str: string, i: number) => str.slice(0, i) + (str[i] === 'A' ? 'B' : 'A') + str.slice(i + 1);
    for (let i = 0; i < p.length; i += 7) expect(verifyMediaToken(key, `${flip(p, i)}.${s}`, now), `payload char ${i}`).toBeNull();
    expect(verifyMediaToken(key, `${p}.${flip(s, 3)}`, now)).toBeNull();
    expect(verifyMediaToken(randomBytes(32), t, now)).toBeNull();
    // A different asset id cannot be swapped in, even with a valid-looking structure.
    const other = signMediaToken(key, { ...claims, assetId: randomUUID() });
    expect(verifyMediaToken(key, `${other.split('.')[0]}.${s}`, now)).toBeNull();
    for (const bad of ['', '.', 'abc', 'a.b.c', `${p}.`, `.${s}`, `${p}.${s}=`, 'x'.repeat(400)]) expect(verifyMediaToken(key, bad, now), bad).toBeNull();
  });
});

describe('media listener and public URLs', () => {
  let fx: MediaFixtures;
  let dataDir: string;
  let config: Config;
  let vault: Vault;
  let media: LocalMediaService;
  let ws: string;
  let assetId: string;
  let bytes: Buffer;
  let token: string;
  let listener: ReturnType<typeof createMediaListenerApp>;

  const tokenOf = (url: string) => url.slice(url.indexOf('/m/') + 3);

  beforeAll(async () => {
    fx = await makeMediaFixtures(['h264', 'png']);
    dataDir = await mkdtemp(join(tmpdir(), 'cc-media-url-'));
    const t = tdb();
    config = testConfig(t, { DATA_DIR: dataDir, FFMPEG_PATH: fx.tools.ffmpegPath, FFPROBE_PATH: fx.tools.ffprobePath, MEDIA_PUBLIC_URL: 'https://tunnel.example.test' });
    vault = Vault.fromBase64(config.CLOUDCLIPP_KEK);
    media = createMediaService({ config, dbs: t.dbs, log: silentLogger(), vault });
    ws = await createWorkspace(t.dbs.owner);
    const saved = await media.saveUpload({ workspaceId: ws, stream: createReadStream(fx.path('h264')), originalName: 'clip.mp4', declaredMime: 'video/mp4' });
    assetId = saved.asset.id;
    bytes = await readFile(fx.path('h264'));
    const url = media.publicUrl(ws, { assetId });
    expect(url.startsWith('https://tunnel.example.test/m/')).toBe(true);
    token = tokenOf(url);
    listener = createMediaListenerApp({ media, log: silentLogger() });
  });
  afterAll(async () => {
    await fx?.cleanup();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it('serves a valid token with the right type and length', async () => {
    expect(media.verifyToken(token)).toMatchObject({ workspaceId: ws, assetId, renditionId: null });
    const res = await listener.request(`/m/${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('video/mp4');
    expect(Number(res.headers.get('content-length'))).toBe(bytes.length);
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get(MEDIA_LISTENER_HEADER)).toBe('1');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
  });

  it('answers HEAD without a body', async () => {
    const res = await listener.request(`/m/${token}`, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(Number(res.headers.get('content-length'))).toBe(bytes.length);
    expect((await res.arrayBuffer()).byteLength).toBe(0);
  });

  it('supports byte ranges, suffix ranges and 416', async () => {
    const r1 = await listener.request(`/m/${token}`, { headers: { range: 'bytes=0-99' } });
    expect(r1.status).toBe(206);
    expect(r1.headers.get('content-range')).toBe(`bytes 0-99/${bytes.length}`);
    expect(r1.headers.get('content-length')).toBe('100');
    expect(Buffer.from(await r1.arrayBuffer())).toEqual(bytes.subarray(0, 100));

    const r2 = await listener.request(`/m/${token}`, { headers: { range: 'bytes=-64' } });
    expect(r2.status).toBe(206);
    expect(Buffer.from(await r2.arrayBuffer())).toEqual(bytes.subarray(bytes.length - 64));

    const r3 = await listener.request(`/m/${token}`, { headers: { range: `bytes=${bytes.length - 10}-${bytes.length + 500}` } });
    expect(r3.status).toBe(206);
    expect(r3.headers.get('content-range')).toBe(`bytes ${bytes.length - 10}-${bytes.length - 1}/${bytes.length}`);

    const r4 = await listener.request(`/m/${token}`, { headers: { range: `bytes=${bytes.length}-` } });
    expect(r4.status).toBe(416);
    expect(r4.headers.get('content-range')).toBe(`bytes */${bytes.length}`);

    // Multi-range and malformed headers fall back to the full file.
    const r5 = await listener.request(`/m/${token}`, { headers: { range: 'bytes=0-1,5-9' } });
    expect(r5.status).toBe(200);
    await r5.arrayBuffer();
  });

  it('404s invalid, tampered and expired tokens', async () => {
    expect((await listener.request('/m/not-a-token')).status).toBe(404);
    const [p = '', s = ''] = token.split('.');
    expect((await listener.request(`/m/${p}.${s.slice(0, -2)}AA`)).status).toBe(404);
    // Same KEK, clock 25 h later: the default 24 h token has expired.
    const later = createMediaService({ config, dbs: tdb().dbs, log: silentLogger(), vault, now: () => new Date(Date.now() + 25 * 3600_000) });
    const lateListener = createMediaListenerApp({ media: later, log: silentLogger() });
    expect((await lateListener.request(`/m/${token}`)).status).toBe(404);
    // Another KEK: the HMAC no longer verifies.
    const otherConfig = testConfig(tdb(), { DATA_DIR: dataDir, MEDIA_PUBLIC_URL: 'https://tunnel.example.test' });
    const rekeyed = createMediaService({ config: otherConfig, dbs: tdb().dbs, log: silentLogger(), vault: Vault.fromBase64(otherConfig.CLOUDCLIPP_KEK) });
    expect((await createMediaListenerApp({ media: rekeyed, log: silentLogger() }).request(`/m/${token}`)).status).toBe(404);
  });

  it('honours a custom TTL', async () => {
    const short = tokenOf(media.publicUrl(ws, { assetId }, 60));
    const exp = media.verifyToken(short)?.expiresAt.getTime() ?? 0;
    expect(exp - Date.now()).toBeLessThanOrEqual(60_000);
    expect(exp - Date.now()).toBeGreaterThan(50_000);
  });

  it('404s a valid token whose asset is gone', async () => {
    const ghost = signMediaToken(vault.deriveKey('media-url'), { workspaceId: ws, assetId: randomUUID(), renditionId: null, expiresAt: new Date(Date.now() + 60_000) });
    expect((await listener.request(`/m/${ghost}`)).status).toBe(404);
  });

  it('serves nothing else: every other path and method is 404', async () => {
    for (const path of ['/', '/api/health', '/api/media', '/m', '/m/', `/m/${token}/x`, '/sandbox-platform/x']) {
      const res = await listener.request(path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get(MEDIA_LISTENER_HEADER)).toBe('1');
    }
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      expect((await listener.request(`/m/${token}`, { method })).status, method).toBe(404);
    }
  });

  it('serves renditions through their own tokens', async () => {
    const t = tdb();
    const png = await media.saveUpload({ workspaceId: ws, stream: createReadStream(fx.path('png')), originalName: 'p.png', declaredMime: null });
    const channel = await t.dbs.owner
      .insertInto('channel')
      .values({ workspace_id: ws, connector_id: 'instagram', external_id: 'ig-1', display_name: 'IG' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const [pending] = await media.requestFix(ws, png.asset.id, [channel.id]); // no worker started: stays pending
    expect(pending?.status).toBe('pending');
    // Its job waits in the queue table, committed with the rendition.
    expect(await t.dbs.owner.selectFrom('queue_job').select(['queue', 'dedupe_key']).where('workspace_id', '=', ws).execute()).toEqual([
      { queue: 'cc.media', dedupe_key: `rendition:${pending?.id}` },
    ]);
    const done = await media.processRendition(ws, pending?.id ?? '');
    expect(done).toMatchObject({ status: 'ready', mime: 'image/jpeg' });
    // A second run is a no-op (claimed only from pending).
    expect(await media.processRendition(ws, pending?.id ?? '')).toBeNull();

    const url = media.publicUrl(ws, { assetId: png.asset.id, renditionId: done?.id ?? null });
    const res = await listener.request(`/m/${tokenOf(url)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    expect(Number(res.headers.get('content-length'))).toBe(done?.bytes);
    await res.arrayBuffer();
    // The original's token does not unlock the rendition and vice versa (different claims).
    expect(media.verifyToken(tokenOf(url))?.renditionId).toBe(done?.id);
  });

  it('refuses to build public URLs without MEDIA_PUBLIC_URL', async () => {
    const noUrl = testConfig(tdb(), { DATA_DIR: dataDir });
    const m = createMediaService({ config: noUrl, dbs: tdb().dbs, log: silentLogger(), vault });
    expect(() => m.publicUrl(ws, { assetId })).toThrow(/MEDIA_PUBLIC_URL/);
    expect(await m.checkPublicUrl(ws, { assetId })).toMatchObject({ ok: false, status: null });
    expect(await m.checkPublicAccess()).toMatchObject({ ok: false });
  });

  it('checks reachability through the public base (prechecks and doctor)', async () => {
    // A "tunnel" that forwards to the listener.
    const viaTunnel: FetchLike = async (input, init) => {
      const u = new URL(String(input));
      return listener.request(`${u.pathname}${u.search}`, init);
    };
    const reachable = createMediaService({ config, dbs: tdb().dbs, log: silentLogger(), vault, fetch: viaTunnel });
    expect(await reachable.checkPublicUrl(ws, { assetId })).toMatchObject({ ok: true, status: 200 });
    expect(await reachable.checkPublicAccess()).toMatchObject({ ok: true, status: 404 });

    const tunnelDown: FetchLike = async () => new Response('bad gateway', { status: 502 });
    expect(await checkSignedMediaUrl(media.publicUrl(ws, { assetId }), { fetch: tunnelDown })).toMatchObject({ ok: false, status: 502 });
    expect(await checkMediaListenerReachable('https://tunnel.example.test', { fetch: tunnelDown })).toMatchObject({ ok: false, status: 502 });

    const offline: FetchLike = async () => {
      throw new TypeError('fetch failed');
    };
    const res = await checkSignedMediaUrl(media.publicUrl(ws, { assetId }), { fetch: offline });
    expect(res).toMatchObject({ ok: false, status: null });
    // The detail never contains the token.
    expect(res.detail).not.toContain(token.slice(0, 20));
  });
});
