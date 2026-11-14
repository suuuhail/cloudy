/**
 * Media API end to end on a temp database: streaming multipart upload (dedupe, caps, magic-byte
 * types), the validation matrix per connected channel, fixes through real `cc.media` jobs
 * (the `queue_job` table and a QueueWorker), authenticated preview bytes with Range, delete rules
 * and tenant isolation.
 *
 * The service runs on `dbs.app` / `dbs.worker`, which refuse any statement on a tenant table that
 * has no workspace condition: with row-level security gone, that check, the tenancy test at the
 * end and test/media/service.test.ts are the proof that media never crosses workspaces.
 */
import { existsSync } from 'node:fs';
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mediaAssetResponseSchema, mediaFixResponseSchema, meResponseSchema, problemDetailsSchema, type MediaAssetResponse } from '@cloudclipp/shared';
import { createMediaService, type LocalMediaService } from '../../src/media/index';
import { Vault } from '../../src/vault/index';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, createWorkspace, signUp, silentLogger, testConfig, type TestApp } from '../helpers/fixtures';
import { makeMediaFixtures, type FixtureName, type MediaFixtures } from './fixtures';

// ffmpeg work: generous limits even when run under a project with shorter defaults.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 300_000 });

const tdb = useTestDatabase();

let fx: MediaFixtures;
let dataDir: string;
let media: LocalMediaService;
let ta: TestApp;
let cookie: string;
let ws: string;
const ch = { instagram: '', youtube: '', sandbox: '' };

async function problem(res: Response) {
  expect(res.headers.get('content-type')).toContain('application/problem+json');
  return problemDetailsSchema.parse(await res.json());
}

async function upload(app: TestApp, name: FixtureName, fileName?: string): Promise<Response> {
  const buf = await readFile(fx.path(name));
  const form = new FormData();
  form.append('file', new File([buf], fileName ?? basename(fx.path(name))));
  return app.app.request('/api/media', { method: 'POST', headers: { origin: app.deps.config.appOrigin, cookie }, body: form });
}

async function uploadOk(name: FixtureName): Promise<MediaAssetResponse> {
  const res = await upload(ta, name);
  expect([200, 201], await res.clone().text()).toContain(res.status);
  return mediaAssetResponseSchema.parse(await res.json());
}

async function getMedia(id: string): Promise<MediaAssetResponse> {
  const res = await ta.app.request(`/api/media/${id}`, { headers: { cookie } });
  expect(res.status).toBe(200);
  return mediaAssetResponseSchema.parse(await res.json());
}

function post(path: string, body: unknown) {
  return ta.app.request(path, { method: 'POST', headers: { origin: ta.deps.config.appOrigin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

function del(path: string) {
  return ta.app.request(path, { method: 'DELETE', headers: { origin: ta.deps.config.appOrigin, cookie } });
}

async function waitForRendition(assetId: string, profile: string, timeoutMs = 90_000): Promise<MediaAssetResponse> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const m = await getMedia(assetId);
    const r = m.renditions.find((x) => x.profile === profile);
    if (r && (r.status === 'ready' || r.status === 'failed')) return m;
    if (Date.now() > until) throw new Error(`rendition ${profile} not done: ${JSON.stringify(r)}`);
    await new Promise((res) => setTimeout(res, 250));
  }
}

beforeAll(async () => {
  fx = await makeMediaFixtures(['png', 'squareJpeg', 'h264', 'hdr', 'tinyJpeg', 'noiseJpeg', 'gif', 'mkv', 'text', 'wideJpeg']);
  dataDir = await mkdtemp(join(tmpdir(), 'cc-media-data-'));
  const t = tdb();
  const config = testConfig(t, {
    DATA_DIR: dataDir,
    FFMPEG_PATH: fx.tools.ffmpegPath,
    FFPROBE_PATH: fx.tools.ffprobePath,
    MEDIA_PUBLIC_URL: 'https://media.example.test',
  });
  const vault = Vault.fromBase64(config.CLOUDCLIPP_KEK);
  media = createMediaService({ config, dbs: t.dbs, log: silentLogger(), vault });
  ta = createTestApp(t, { config, vault, media });
  cookie = await signUp(ta);
  const me = meResponseSchema.parse(await (await ta.app.request('/api/me', { headers: { cookie } })).json());
  ws = me.workspace.id;
  for (const id of ['instagram', 'youtube', 'sandbox'] as const) {
    const row = await t.dbs.owner
      .insertInto('channel')
      .values({ workspace_id: ws, connector_id: id, external_id: `${id}-1`, display_name: `${id} test` })
      .returning('id')
      .executeTakeFirstOrThrow();
    ch[id] = row.id;
  }
  await media.startWorkers();
});

afterAll(async () => {
  await media?.stopWorkers();
  await fx?.cleanup();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

describe('POST /api/media', () => {
  it('stores an upload content-addressed, probes it and returns the validation matrix', async () => {
    const res = await upload(ta, 'png', 'cover.png');
    expect(res.status).toBe(201);
    const body = mediaAssetResponseSchema.parse(await res.json());
    const bytes = await readFile(fx.path('png'));
    expect(body.asset).toMatchObject({ kind: 'image', mime: 'image/png', bytes: bytes.length, originalName: 'cover.png', status: 'ready', width: 1200, height: 1200, durationMs: null });
    expect(body.asset.contentUrl).toBe(`/api/media/${body.asset.id}/content`);
    const stored = join(dataDir, 'media', body.asset.sha256.slice(0, 2), body.asset.sha256);
    expect(await readFile(stored)).toEqual(bytes);

    const byChannel = Object.fromEntries(body.validation.map((v) => [v.connectorId, v]));
    expect(byChannel.instagram).toMatchObject({ channelId: ch.instagram, postTypeId: 'image', status: 'fixable' });
    expect(byChannel.instagram?.results.map((r) => r.rule)).toEqual(['image.format']);
    expect(byChannel.youtube).toMatchObject({ postTypeId: 'video', status: 'blocking' });
    expect(byChannel.sandbox).toMatchObject({ postTypeId: 'post', status: 'pass' });
    expect(body.renditions).toEqual([]);
  });

  it('deduplicates identical files per workspace (200, same asset)', async () => {
    const first = await uploadOk('squareJpeg');
    const res = await upload(ta, 'squareJpeg', 'again.jpg');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-cloudclipp-deduplicated')).toBe('true');
    const again = mediaAssetResponseSchema.parse(await res.json());
    expect(again.asset.id).toBe(first.asset.id);
  });

  it('detects the type from magic bytes, not the file name', async () => {
    const res = await upload(ta, 'squareJpeg', 'looks-like-a-video.mp4');
    expect(mediaAssetResponseSchema.parse(await res.json()).asset.mime).toBe('image/jpeg');
    const text = await upload(ta, 'text', 'photo.jpg');
    expect(text.status).toBe(415);
    expect((await problem(text)).code).toBe('unsupported_media_type');
    const gif = await upload(ta, 'gif');
    expect(gif.status).toBe(415);
    expect((await problem(gif)).detail).toContain('GIF files are not supported');
    const mkv = await upload(ta, 'mkv');
    expect(mkv.status).toBe(415);
  });

  it('accepts video and reports duration and size', async () => {
    const body = await uploadOk('h264');
    expect(body.asset).toMatchObject({ kind: 'video', mime: 'video/mp4', width: 1080, height: 1920 });
    expect(body.asset.durationMs).toBeGreaterThan(3900);
    const ig = body.validation.find((v) => v.connectorId === 'instagram');
    expect(ig).toMatchObject({ postTypeId: 'reel', status: 'pass' });
    const yt = body.validation.find((v) => v.connectorId === 'youtube');
    expect(yt?.status).toBe('pass');
    expect(yt?.results.map((r) => r.rule)).toContain('video.shorts');
  });

  it('enforces the size caps per kind while streaming, leaving nothing behind', async () => {
    const t = tdb();
    const small = createMediaService({
      config: ta.deps.config,
      dbs: t.dbs,
      log: silentLogger(),
      vault: ta.deps.vault,
      limits: { imageMaxBytes: 50_000, videoMaxBytes: 100_000 },
    });
    const ta2 = createTestApp(t, { config: ta.deps.config, vault: ta.deps.vault, auth: ta.deps.auth, media: small });
    const img = await upload(ta2, 'noiseJpeg');
    expect(img.status).toBe(413);
    const p = await problem(img);
    expect(p).toMatchObject({ code: 'too_large', maxBytes: 50_000, kind: 'image' });
    const vid = await upload(ta2, 'h264');
    expect(vid.status).toBe(413);
    expect((await problem(vid)).maxBytes).toBe(100_000);
    expect(await readdir(join(dataDir, 'media', 'tmp'))).toEqual([]);
  });

  it('keeps the defaults at image 30 MB and video 2 GB, and refuses oversized declared bodies early', async () => {
    expect(media.limits).toEqual({ imageMaxBytes: 30 * 1024 * 1024, videoMaxBytes: 2 * 1024 * 1024 * 1024 });
    const res = await ta.app.request('/api/media', {
      method: 'POST',
      headers: { origin: ta.deps.config.appOrigin, cookie, 'content-type': 'multipart/form-data; boundary=x', 'content-length': String(3 * 1024 * 1024 * 1024) },
      body: '--x--',
    });
    expect(res.status).toBe(413);
  });

  it('refuses non-multipart bodies and forms without the file field', async () => {
    const json = await post('/api/media', { file: 'nope' });
    expect(json.status).toBe(415);
    const form = new FormData();
    form.append('note', 'no file here');
    const res = await ta.app.request('/api/media', { method: 'POST', headers: { origin: ta.deps.config.appOrigin, cookie }, body: form });
    expect(res.status).toBe(400);
    expect((await problem(res)).code).toBe('missing_file');
  });

  it('requires a session and the app Origin', async () => {
    const form = new FormData();
    form.append('file', new File([await readFile(fx.path('png'))], 'x.png'));
    expect((await ta.app.request('/api/media', { method: 'POST', headers: { origin: ta.deps.config.appOrigin }, body: form })).status).toBe(401);
    const form2 = new FormData();
    form2.append('file', new File([await readFile(fx.path('png'))], 'x.png'));
    expect((await ta.app.request('/api/media', { method: 'POST', headers: { cookie }, body: form2 })).status).toBe(403);
  });
});

describe('fixes through cc.media jobs', () => {
  it('converts PNG to JPEG for Instagram; the matrix then passes using the rendition', async () => {
    const up = await uploadOk('png');
    const res = await post(`/api/media/${up.asset.id}/fix`, { channelIds: [ch.instagram] });
    expect(res.status).toBe(202);
    const fix = mediaFixResponseSchema.parse(await res.json());
    expect(fix.renditions).toHaveLength(1);
    expect(fix.renditions[0]).toMatchObject({ assetId: up.asset.id, profile: 'ig_image_jpeg' });

    const done = await waitForRendition(up.asset.id, 'ig_image_jpeg');
    const r = done.renditions.find((x) => x.profile === 'ig_image_jpeg');
    expect(r).toMatchObject({ status: 'ready', mime: 'image/jpeg', error: null });
    expect(r?.probe).toMatchObject({ kind: 'image', format: 'jpeg', width: 1200, height: 1200 });
    const ig = done.validation.find((v) => v.connectorId === 'instagram');
    expect(ig?.status).toBe('pass');
    expect(ig?.results.map((x) => x.rule)).toEqual(['media.rendition']);

    // The pieces API / prechecks get the rendition to publish.
    const [v] = await media.validateForChannel(ws, [up.asset.id], { id: ch.instagram, connector_id: 'instagram', settings: {} }, 'image', {});
    expect(v).toMatchObject({ assetId: up.asset.id, status: 'pass', renditionId: r?.id });

    // Preview bytes of the rendition.
    const content = await ta.app.request(`/api/media/${up.asset.id}/content?rendition=${r?.id}`, { headers: { cookie } });
    expect(content.status).toBe(200);
    expect(content.headers.get('content-type')).toBe('image/jpeg');
    const jpeg = Buffer.from(await content.arrayBuffer());
    expect([...jpeg.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);

    // Cached per (asset, profile): asking again returns the same ready rendition.
    const again = mediaFixResponseSchema.parse(await (await post(`/api/media/${up.asset.id}/fix`, { channelIds: [ch.instagram] })).json());
    expect(again.renditions.map((x) => [x.id, x.status])).toEqual([[r?.id, 'ready']]);
  });

  it('tone-maps an HDR HEVC video to an SDR H.264 reel rendition', async () => {
    const up = await uploadOk('hdr');
    const igBefore = up.validation.find((v) => v.connectorId === 'instagram');
    expect(igBefore).toMatchObject({ postTypeId: 'reel', status: 'fixable' });
    expect(up.validation.find((v) => v.connectorId === 'youtube')?.status).toBe('pass');

    expect((await post(`/api/media/${up.asset.id}/fix`, { channelIds: [ch.instagram, ch.youtube] })).status).toBe(202);
    const done = await waitForRendition(up.asset.id, 'ig_reel_h264');
    // YouTube accepts HDR/HEVC, so only the Instagram profile was produced.
    expect(done.renditions.map((x) => x.profile)).toEqual(['ig_reel_h264']);
    expect(done.renditions[0]).toMatchObject({ status: 'ready', mime: 'video/mp4' });
    expect(done.renditions[0]?.probe).toMatchObject({ videoCodec: 'h264', pixFmt: 'yuv420p', hdr: false, colorTransfer: 'bt709' });
    expect(done.validation.find((v) => v.connectorId === 'instagram')?.status).toBe('pass');
  });

  it('answers 422 when nothing can be fixed and 404 for unknown channels', async () => {
    const tiny = await uploadOk('tinyJpeg');
    const res = await post(`/api/media/${tiny.asset.id}/fix`, { channelIds: [ch.instagram] });
    expect(res.status).toBe(422);
    expect((await problem(res)).code).toBe('nothing_to_fix');
    const png = await uploadOk('png');
    const yt = await post(`/api/media/${png.asset.id}/fix`, { channelIds: [ch.youtube] });
    expect(yt.status).toBe(422);
    const unknown = await post(`/api/media/${png.asset.id}/fix`, { channelIds: ['00000000-0000-4000-8000-000000000000'] });
    expect(unknown.status).toBe(404);
    expect((await problem(unknown)).code).toBe('channel_not_found');
  });

  it('runs a fix requested through the service', async () => {
    const wide = await uploadOk('wideJpeg');
    const rows = await media.requestFix(ws, wide.asset.id, [ch.instagram]);
    expect(rows[0]?.profile).toBe('ig_image_jpeg');
    const done = await waitForRendition(wide.asset.id, 'ig_image_jpeg');
    const probe = done.renditions[0]?.probe as { width: number; height: number };
    expect(probe.width).toBe(1440);
    expect(probe.width / probe.height).toBeLessThanOrEqual(1.91);
  });
});

describe('GET /api/media/:id/content', () => {
  it('serves the bytes with Range and HEAD support', async () => {
    const up = await uploadOk('h264');
    const bytes = await readFile(fx.path('h264'));
    const full = await ta.app.request(`/api/media/${up.asset.id}/content`, { headers: { cookie } });
    expect(full.status).toBe(200);
    expect(full.headers.get('content-type')).toBe('video/mp4');
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(Number(full.headers.get('content-length'))).toBe(bytes.length);
    expect(Buffer.from(await full.arrayBuffer())).toEqual(bytes);

    const part = await ta.app.request(`/api/media/${up.asset.id}/content`, { headers: { cookie, range: 'bytes=100-199' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 100-199/${bytes.length}`);
    expect(Buffer.from(await part.arrayBuffer())).toEqual(bytes.subarray(100, 200));

    const head = await ta.app.request(`/api/media/${up.asset.id}/content`, { method: 'HEAD', headers: { cookie } });
    expect(head.status).toBe(200);
    expect(Number(head.headers.get('content-length'))).toBe(bytes.length);
    expect((await head.arrayBuffer()).byteLength).toBe(0);

    const bad = await ta.app.request(`/api/media/${up.asset.id}/content`, { headers: { cookie, range: `bytes=${bytes.length}-` } });
    expect(bad.status).toBe(416);
    expect(bad.headers.get('content-range')).toBe(`bytes */${bytes.length}`);
  });

  it('requires a session and 404s unknown ids', async () => {
    const up = await uploadOk('squareJpeg');
    expect((await ta.app.request(`/api/media/${up.asset.id}/content`)).status).toBe(401);
    expect((await ta.app.request('/api/media/00000000-0000-4000-8000-000000000000/content', { headers: { cookie } })).status).toBe(404);
    expect((await ta.app.request(`/api/media/${up.asset.id}/content?rendition=nope`, { headers: { cookie } })).status).toBe(404);
  });
});

describe('DELETE /api/media/:id', () => {
  async function pieceWithDelivery(assetId: string, state: string, via: 'piece' | 'part') {
    const owner = tdb().dbs.owner;
    const piece = await owner.insertInto('piece').values({ workspace_id: ws }).returning('id').executeTakeFirstOrThrow();
    const now = new Date();
    const delivery = await owner
      .insertInto('delivery')
      .values({ workspace_id: ws, piece_id: piece.id, channel_id: ch.sandbox, occurrence_at: now, prepare_at: now, due_at: now, state: state as 'scheduled' })
      .returning('id')
      .executeTakeFirstOrThrow();
    if (via === 'piece') {
      await owner.insertInto('piece_asset').values({ workspace_id: ws, piece_id: piece.id, asset_id: assetId, position: 0 }).execute();
    } else {
      const part = await owner.insertInto('part').values({ workspace_id: ws, delivery_id: delivery.id, seq: 1 }).returning('id').executeTakeFirstOrThrow();
      await owner.insertInto('part_asset').values({ workspace_id: ws, part_id: part.id, asset_id: assetId, position: 0 }).execute();
    }
    return delivery.id;
  }

  it('refuses while a non-terminal delivery references the asset, then keeps history', async () => {
    const up = await uploadOk('wideJpeg');
    const deliveryId = await pieceWithDelivery(up.asset.id, 'scheduled', 'piece');
    const res = await del(`/api/media/${up.asset.id}`);
    expect(res.status).toBe(409);
    expect((await problem(res)).code).toBe('asset_in_use');
    await tdb().dbs.owner.updateTable('delivery').set({ state: 'cancelled' }).where('id', '=', deliveryId).execute();
    const later = await del(`/api/media/${up.asset.id}`);
    expect(later.status).toBe(409);
    expect((await problem(later)).code).toBe('asset_in_history');
  });

  it('also sees references through parts', async () => {
    const up = await uploadOk('tinyJpeg');
    await pieceWithDelivery(up.asset.id, 'retry_wait', 'part');
    const res = await del(`/api/media/${up.asset.id}`);
    expect(res.status).toBe(409);
    expect((await problem(res)).code).toBe('asset_in_use');
  });

  it('deletes an unreferenced asset, its renditions and its file unless another workspace shares it', async () => {
    const t = tdb();
    const other = await createWorkspace(t.dbs.owner);
    const shared = await media.saveUpload({ workspaceId: other, stream: createReadStream(fx.path('noiseJpeg')), originalName: 'n.jpg', declaredMime: 'image/jpeg' });
    const mine = await uploadOk('noiseJpeg');
    expect(mine.asset.id).not.toBe(shared.asset.id);
    expect(mine.asset.sha256).toBe(shared.asset.sha256);
    const file = media.storage.resolveKey(shared.asset.storage_key);

    expect((await del(`/api/media/${mine.asset.id}`)).status).toBe(204);
    expect((await ta.app.request(`/api/media/${mine.asset.id}`, { headers: { cookie } })).status).toBe(404);
    expect(existsSync(file)).toBe(true); // still used by the other workspace
    const opened = await media.openStream(other, { assetId: shared.asset.id });
    opened.stream.destroy();

    await media.deleteAsset(other, shared.asset.id);
    expect(existsSync(file)).toBe(false);
  });

  it('removes rendition files with the asset', async () => {
    const up = await uploadOk('png');
    const done = await waitForRendition(up.asset.id, 'ig_image_jpeg').catch(async () => {
      await post(`/api/media/${up.asset.id}/fix`, { channelIds: [ch.instagram] });
      return waitForRendition(up.asset.id, 'ig_image_jpeg');
    });
    expect(done.renditions[0]?.status).toBe('ready');
    const renditionDir = join(dataDir, 'media', 'renditions', up.asset.id);
    expect(existsSync(renditionDir)).toBe(true);
    expect((await del(`/api/media/${up.asset.id}`)).status).toBe(204);
    expect(existsSync(renditionDir)).toBe(false);
  });
});

describe('tenancy', () => {
  it('never shows another workspace’s media', async () => {
    const t = tdb();
    const other = await createWorkspace(t.dbs.owner);
    const theirs = await media.saveUpload({ workspaceId: other, stream: createReadStream(fx.path('tinyJpeg')), originalName: 't.jpg', declaredMime: null });
    expect((await ta.app.request(`/api/media/${theirs.asset.id}`, { headers: { cookie } })).status).toBe(404);
    expect((await ta.app.request(`/api/media/${theirs.asset.id}/content`, { headers: { cookie } })).status).toBe(404);
    expect((await del(`/api/media/${theirs.asset.id}`)).status).toBe(404);
    expect(await media.getAsset(ws, theirs.asset.id)).toBeNull();
    // The same bytes uploaded here become this workspace's own asset (dedupe is per workspace).
    const mine = await uploadOk('tinyJpeg');
    expect(mine.asset.id).not.toBe(theirs.asset.id);
  });
});
