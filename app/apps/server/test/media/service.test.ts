/**
 * The media service on MariaDB, without the HTTP API: the rules that Postgres kept with row-level
 * security, advisory locks and pg-boss, and that the service now keeps itself.
 *
 * - Workspaces: the service runs on `dbs.app` / `dbs.worker`, which refuse any statement on a
 *   tenant table that has no workspace condition; on top of that every method is asked for another
 *   workspace's rows by their real ids.
 * - Content lock: the same file arriving twice at once, and an upload racing the delete of the
 *   same content (a named lock per content hash, with the unique key behind it).
 * - Fix jobs: one `queue_job` row per pending rendition, ids only, committed with the rendition;
 *   the rendition row is the lease that brings a dead worker's job back when the workers start.
 */
import { existsSync } from 'node:fs';
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { claimTasks, QUEUE_NAMES } from '../../src/engine/queues';
import { createMediaService, MediaError, type LocalMediaService } from '../../src/media/index';
import { Vault } from '../../src/vault/index';
import { useTestDatabase } from '../helpers/db';
import { createWorkspace, silentLogger, testConfig } from '../helpers/fixtures';
import { makeMediaFixtures, type FixtureName, type MediaFixtures } from './fixtures';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 300_000 });

const tdb = useTestDatabase();

let fx: MediaFixtures;
let dataDir: string;
let media: LocalMediaService;

async function workspaceWithChannel(): Promise<{ ws: string; channel: string }> {
  const owner = tdb().dbs.owner;
  const ws = await createWorkspace(owner);
  const row = await owner
    .insertInto('channel')
    .values({ workspace_id: ws, connector_id: 'instagram', external_id: `ig-${ws.slice(0, 8)}`, display_name: 'IG' })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { ws, channel: row.id };
}

function send(workspaceId: string, name: FixtureName) {
  return media.saveUpload({ workspaceId, stream: createReadStream(fx.path(name)), originalName: `${name}.bin`, declaredMime: null });
}

function codeOf(p: Promise<unknown>): Promise<string> {
  return p.then(
    () => 'no error',
    (err: unknown) => (err instanceof MediaError ? err.code : String(err)),
  );
}

async function waitForStatus(renditionId: string, timeoutMs = 90_000): Promise<string> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const r = await tdb().dbs.owner.selectFrom('rendition').select(['status', 'error']).where('id', '=', renditionId).executeTakeFirstOrThrow();
    if (r.status === 'ready' || r.status === 'failed') return r.status;
    if (Date.now() > until) throw new Error(`rendition not done: ${JSON.stringify(r)}`);
    await new Promise((res) => setTimeout(res, 200));
  }
}

beforeAll(async () => {
  fx = await makeMediaFixtures(['png', 'squareJpeg', 'tinyJpeg', 'noiseJpeg', 'wideJpeg']);
  dataDir = await mkdtemp(join(tmpdir(), 'cc-media-service-'));
  const t = tdb();
  const config = testConfig(t, { DATA_DIR: dataDir, FFMPEG_PATH: fx.tools.ffmpegPath, FFPROBE_PATH: fx.tools.ffprobePath, MEDIA_PUBLIC_URL: 'https://media.example.test' });
  media = createMediaService({ config, dbs: t.dbs, log: silentLogger(), vault: Vault.fromBase64(config.CLOUDCLIPP_KEK) });
});

afterAll(async () => {
  await media?.stopWorkers();
  await fx?.cleanup();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

describe('what the driver hands the media code', () => {
  it('returns probe as an object, bytes as a number and updated_at as a Date (also through INSERT … RETURNING)', async () => {
    const { ws } = await workspaceWithChannel();
    const up = await send(ws, 'squareJpeg');
    expect(up.deduplicated).toBe(false);
    for (const row of [up.asset, await media.getAsset(ws, up.asset.id)]) {
      expect(typeof row?.id).toBe('string');
      expect(typeof row?.bytes).toBe('number');
      expect(row?.probe).toMatchObject({ kind: 'image' });
      expect(row?.updated_at).toBeInstanceOf(Date);
      expect(row?.workspace_id).toBe(ws);
    }
    // The fast path: the same file again is the same row.
    const again = await send(ws, 'squareJpeg');
    expect(again).toMatchObject({ deduplicated: true, asset: { id: up.asset.id } });
  });
});

describe('the content lock', () => {
  it('stores one row and one file when the same file arrives three times at once', async () => {
    const { ws } = await workspaceWithChannel();
    const results = await Promise.all([send(ws, 'wideJpeg'), send(ws, 'wideJpeg'), send(ws, 'wideJpeg')]);
    expect(new Set(results.map((r) => r.asset.id)).size).toBe(1);
    expect(results.filter((r) => !r.deduplicated)).toHaveLength(1);
    const rows = await tdb().dbs.owner.selectFrom('asset').select(['id', 'storage_key']).where('workspace_id', '=', ws).execute();
    expect(rows).toHaveLength(1);
    expect(existsSync(media.storage.resolveKey(rows[0]?.storage_key ?? ''))).toBe(true);
    expect(await readdir(join(dataDir, 'media', 'tmp'))).toEqual([]);
  });

  it('gives each workspace its own row for the same file, sharing one file on disk', async () => {
    const a = await workspaceWithChannel();
    const b = await workspaceWithChannel();
    const [inA, inB] = await Promise.all([send(a.ws, 'tinyJpeg'), send(b.ws, 'tinyJpeg')]);
    expect(inA.deduplicated).toBe(false);
    expect(inB.deduplicated).toBe(false);
    expect(inA.asset.id).not.toBe(inB.asset.id);
    expect(inA.asset.storage_key).toBe(inB.asset.storage_key);
    const file = media.storage.resolveKey(inA.asset.storage_key);
    await media.deleteAsset(a.ws, inA.asset.id);
    expect(existsSync(file)).toBe(true); // still referenced by workspace b
    await media.deleteAsset(b.ws, inB.asset.id);
    expect(existsSync(file)).toBe(false);
  });

  it('never leaves a row without its file when an upload races the delete of the same content', async () => {
    const a = await workspaceWithChannel();
    const b = await workspaceWithChannel();
    for (let round = 0; round < 5; round++) {
      const first = await send(a.ws, 'noiseJpeg');
      const file = media.storage.resolveKey(first.asset.storage_key);
      const [, second] = await Promise.all([media.deleteAsset(a.ws, first.asset.id), send(b.ws, 'noiseJpeg')]);
      // Whichever went first: workspace b has its row, so the shared file must be there.
      expect(existsSync(file), `round ${round}`).toBe(true);
      const opened = await media.openStream(b.ws, { assetId: second.asset.id });
      opened.stream.destroy();
      await media.deleteAsset(b.ws, second.asset.id);
      expect(existsSync(file), `round ${round}`).toBe(false);
    }
  });
});

describe('fix jobs on the queue table', () => {
  it('queues one job per pending rendition (ids only), together with the rendition', async () => {
    const owner = tdb().dbs.owner;
    const { ws, channel } = await workspaceWithChannel();
    const up = await send(ws, 'png');
    const [first] = await media.requestFix(ws, up.asset.id, [channel]);
    expect(first).toMatchObject({ status: 'pending', profile: 'ig_image_jpeg', workspace_id: ws });
    // Asking again (a double click, a proxy re-send) makes neither a second rendition nor a second job.
    const [again, both] = await Promise.all([media.requestFix(ws, up.asset.id, [channel]), media.requestFix(ws, up.asset.id, [channel, channel])]);
    expect(again.map((r) => r.id)).toEqual([first?.id]);
    expect(both.map((r) => r.id)).toEqual([first?.id]);
    expect(await owner.selectFrom('rendition').select('id').where('workspace_id', '=', ws).execute()).toHaveLength(1);
    const jobs = await owner.selectFrom('queue_job').select(['queue', 'dedupe_key', 'payload']).where('workspace_id', '=', ws).execute();
    expect(jobs).toEqual([{ queue: 'cc.media', dedupe_key: `rendition:${first?.id}`, payload: { workspaceId: ws, renditionId: first?.id } }]);

    // The job's body claims the rendition exactly once.
    const claimed = await claimTasks<{ workspaceId: string; renditionId: string }>(tdb().dbs.worker, QUEUE_NAMES.media, { limit: 10, now: new Date() });
    const mine = claimed.filter((j) => j.workspaceId === ws);
    expect(mine.map((j) => j.data)).toEqual([{ workspaceId: ws, renditionId: first?.id }]);
    const runs = await Promise.all([media.processRendition(ws, first?.id ?? ''), media.processRendition(ws, first?.id ?? '')]);
    expect(runs.filter((r) => r !== null)).toHaveLength(1);
    expect(runs.find((r) => r !== null)).toMatchObject({ id: first?.id, status: 'ready', mime: 'image/jpeg', workspace_id: ws });
    expect(typeof runs.find((r) => r !== null)?.bytes).toBe('number');
    expect(runs.find((r) => r !== null)?.probe).toMatchObject({ kind: 'image', format: 'jpeg' });
    // Cached per (asset, profile): a ready rendition is returned again, with no new job.
    expect((await media.requestFix(ws, up.asset.id, [channel])).map((r) => [r.id, r.status])).toEqual([[first?.id, 'ready']]);
    expect(await owner.selectFrom('queue_job').select('id').where('workspace_id', '=', ws).execute()).toEqual([]);
  });

  it('records a failed fix and queues it again when asked', async () => {
    const owner = tdb().dbs.owner;
    const { ws, channel } = await workspaceWithChannel();
    const up = await send(ws, 'png');
    const [r] = await media.requestFix(ws, up.asset.id, [channel]);
    const id = r?.id ?? '';
    await owner.deleteFrom('queue_job').where('workspace_id', '=', ws).execute();
    // An unknown profile fails the job's body without ffmpeg.
    await owner.updateTable('rendition').set({ profile: 'no_such_profile' }).where('id', '=', id).execute();
    const failed = await media.processRendition(ws, id);
    expect(failed).toMatchObject({ id, status: 'failed' });
    expect(failed?.error).toContain('Unknown fix profile');
    await owner.updateTable('rendition').set({ profile: 'ig_image_jpeg' }).where('id', '=', id).execute();
    const [redo] = await media.requestFix(ws, up.asset.id, [channel]);
    expect(redo).toMatchObject({ id, status: 'pending', error: null });
    expect(await owner.selectFrom('queue_job').select('dedupe_key').where('workspace_id', '=', ws).execute()).toEqual([{ dedupe_key: `rendition:${id}` }]);
    await owner.deleteFrom('queue_job').where('workspace_id', '=', ws).execute();
    await owner.deleteFrom('rendition').where('id', '=', id).execute();
  });

  it('runs queued fixes when the workers start, and brings back what a dead worker left in processing', async () => {
    const owner = tdb().dbs.owner;
    const a = await workspaceWithChannel();
    const b = await workspaceWithChannel();
    const upA = await send(a.ws, 'png');
    const upB = await send(b.ws, 'wideJpeg');
    const [queued] = await media.requestFix(a.ws, upA.asset.id, [a.channel]);
    const [orphan] = await media.requestFix(b.ws, upB.asset.id, [b.channel]);
    // A worker claimed b's job (the claim deletes the job row) and died mid-conversion.
    await owner.deleteFrom('queue_job').where('workspace_id', '=', b.ws).execute();
    await owner.updateTable('rendition').set({ status: 'processing' }).where('id', '=', orphan?.id ?? '').execute();

    expect(media.status().ok).toBe(false);
    await media.startWorkers();
    await media.startWorkers(); // a second call is a no-op
    expect(await waitForStatus(queued?.id ?? '')).toBe('ready');
    expect(await waitForStatus(orphan?.id ?? '')).toBe('ready');
    expect(media.status().ok).toBe(true);
    expect(await owner.selectFrom('queue_job').select('id').where('queue', '=', 'cc.media').execute()).toEqual([]);

    // A fix requested while the workers run starts without waiting for a restart.
    const c = await workspaceWithChannel();
    const upC = await send(c.ws, 'png');
    const [live] = await media.requestFix(c.ws, upC.asset.id, [c.channel]);
    expect(await waitForStatus(live?.id ?? '')).toBe('ready');

    await media.stopWorkers();
    expect(media.status().ok).toBe(false);
  });
});

describe('workspaces', () => {
  // Replaces the row-level-security proof: every media method is asked for another workspace's
  // rows by their real ids and must behave as if they did not exist.
  it('keeps every media method inside its workspace when two workspaces hold the same file', async () => {
    const t = tdb();
    const owner = t.dbs.owner;
    const me = await workspaceWithChannel();
    const them = await workspaceWithChannel();
    const mine = await send(me.ws, 'png');
    const theirs = await send(them.ws, 'png');
    expect(mine.asset.sha256).toBe(theirs.asset.sha256);
    expect(mine.asset.id).not.toBe(theirs.asset.id);
    const [theirRendition] = await media.requestFix(them.ws, theirs.asset.id, [them.channel]);
    const theirRenditionId = theirRendition?.id ?? '';

    // Reads.
    expect(await media.getAsset(me.ws, theirs.asset.id)).toBeNull();
    expect(await media.listRenditions(me.ws, theirs.asset.id)).toEqual([]);
    expect(await codeOf(media.statMedia(me.ws, { assetId: theirs.asset.id }))).toBe('not_found');
    expect(await codeOf(media.openStream(me.ws, { assetId: theirs.asset.id }))).toBe('not_found');
    expect(await codeOf(media.helpersFor(me.ws).size({ assetId: theirs.asset.id }))).toBe('not_found');
    expect(await codeOf(media.validationMatrix(me.ws, theirs.asset.id))).toBe('not_found');
    // The matrix lists a workspace's own channels only.
    expect((await media.validationMatrix(me.ws, mine.asset.id)).map((v) => v.channelId)).toEqual([me.channel]);
    expect((await media.validationMatrix(them.ws, theirs.asset.id)).map((v) => v.channelId)).toEqual([them.channel]);
    // The engine's pre-flight: another workspace's asset is "missing", never validated.
    const [v] = await media.validateForChannel(me.ws, [theirs.asset.id, mine.asset.id], { id: me.channel, connector_id: 'instagram', settings: {} }, 'image', {});
    expect(v).toMatchObject({ status: 'blocking', renditionId: null });
    expect(v?.results.map((r) => r.rule)).toEqual(['media.missing']);

    // Writes.
    expect(await codeOf(media.requestFix(me.ws, theirs.asset.id, [me.channel]))).toBe('not_found');
    expect(await codeOf(media.requestFix(me.ws, mine.asset.id, [them.channel]))).toBe('channel_not_found');
    expect(await codeOf(media.deleteAsset(me.ws, theirs.asset.id))).toBe('not_found');
    expect(await media.processRendition(me.ws, theirRenditionId)).toBeNull();
    expect(await owner.selectFrom('rendition').select(['status', 'workspace_id']).where('id', '=', theirRenditionId).executeTakeFirstOrThrow()).toEqual({
      status: 'pending',
      workspace_id: them.ws,
    });
    expect(await owner.selectFrom('asset').select('id').where('id', '=', theirs.asset.id).execute()).toHaveLength(1);
    expect(await owner.selectFrom('rendition').select('id').where('workspace_id', '=', me.ws).execute()).toEqual([]);

    // A ready rendition of theirs is not reachable through my asset or my workspace.
    const done = await media.processRendition(them.ws, theirRenditionId);
    expect(done?.status).toBe('ready');
    expect(await codeOf(media.statMedia(me.ws, { assetId: mine.asset.id, renditionId: theirRenditionId }))).toBe('not_found');
    expect(await codeOf(media.statMedia(me.ws, { assetId: theirs.asset.id, renditionId: theirRenditionId }))).toBe('not_found');
    expect((await media.statMedia(them.ws, { assetId: theirs.asset.id, renditionId: theirRenditionId })).mime).toBe('image/jpeg');
    // My asset still needs its own fix: their rendition does not count for it.
    const [own] = await media.validateForChannel(me.ws, [mine.asset.id], { id: me.channel, connector_id: 'instagram', settings: {} }, 'image', {});
    expect(own).toMatchObject({ status: 'fixable', renditionId: null });

    // Deleting mine leaves theirs, its rendition and the shared file alone.
    await media.deleteAsset(me.ws, mine.asset.id);
    expect(existsSync(media.storage.resolveKey(theirs.asset.storage_key))).toBe(true);
    expect((await media.listRenditions(them.ws, theirs.asset.id)).map((r) => r.status)).toEqual(['ready']);
    // A signed token of one workspace does not open the other's asset.
    const url = media.publicUrl(me.ws, { assetId: theirs.asset.id });
    const claims = media.verifyToken(url.slice(url.indexOf('/m/') + 3));
    expect(claims?.workspaceId).toBe(me.ws);
    expect(await codeOf(media.statMedia(claims?.workspaceId ?? '', { assetId: claims?.assetId ?? '' }))).toBe('not_found');

    // No statement of all this was refused and swallowed on the way.
    expect(t.workspaceFilter.violations).toEqual([]);
  });

  it('refuses to delete a file a post still uses (foreign key and state checks, by workspace)', async () => {
    const owner = tdb().dbs.owner;
    const { ws, channel } = await workspaceWithChannel();
    const up = await send(ws, 'squareJpeg');
    const piece = await owner.insertInto('piece').values({ workspace_id: ws }).returning('id').executeTakeFirstOrThrow();
    const now = new Date();
    const delivery = await owner
      .insertInto('delivery')
      .values({ workspace_id: ws, piece_id: piece.id, channel_id: channel, occurrence_at: now, prepare_at: now, due_at: now, state: 'scheduled' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await owner.insertInto('piece_asset').values({ workspace_id: ws, piece_id: piece.id, asset_id: up.asset.id, position: 0 }).execute();
    expect(await codeOf(media.deleteAsset(ws, up.asset.id))).toBe('asset_in_use');
    await owner.updateTable('delivery').set({ state: 'cancelled' }).where('id', '=', delivery.id).execute();
    expect(await codeOf(media.deleteAsset(ws, up.asset.id))).toBe('asset_in_history');
    expect(await media.getAsset(ws, up.asset.id)).not.toBeNull();
    expect(existsSync(media.storage.resolveKey(up.asset.storage_key))).toBe(true);
  });
});
