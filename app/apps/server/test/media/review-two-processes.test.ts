/**
 * Two server processes share the database and DATA_DIR (docs/hosting-facts.md, surprise 4).
 *
 * R-MEDIA-1  A media worker that starts puts back only the renditions whose conversion was
 *            interrupted. A rendition another live process is converting right now stays with
 *            that process: it is not converted twice, and a finished rendition (`ready`) always
 *            has its file.
 * R-MEDIA-2  A rendition whose worker is gone is put back and converted (the lease of a media job).
 * R-MEDIA-3  A `cc.media` job that is claimed while the worker is stopping is put back in the
 *            queue, not dropped.
 */
import { createReadStream, existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMediaService, type LocalMediaService } from '../../src/media/index';
import { Vault } from '../../src/vault/index';
import { useTestDatabase } from '../helpers/db';
import { createWorkspace, silentLogger, testConfig } from '../helpers/fixtures';
import { makeMediaFixtures, type MediaFixtures } from './fixtures';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 300_000 });

const tdb = useTestDatabase();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let fx: MediaFixtures;
let dataDir: string;

beforeAll(async () => {
  fx = await makeMediaFixtures(['hevc', 'wideJpeg']);
  dataDir = await mkdtemp(join(tmpdir(), 'cc-media-two-'));
});
afterAll(async () => {
  await fx?.cleanup();
  if (dataDir) await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
});

function service(): LocalMediaService {
  const t = tdb();
  const config = testConfig(t, { DATA_DIR: dataDir, FFMPEG_PATH: fx.tools.ffmpegPath, FFPROBE_PATH: fx.tools.ffprobePath, MEDIA_PUBLIC_URL: 'https://media.example.test' });
  return createMediaService({ config, dbs: t.dbs, log: silentLogger(), vault: Vault.fromBase64(config.CLOUDCLIPP_KEK) });
}

async function pendingRendition(A: LocalMediaService, name: 'hevc' | 'wideJpeg') {
  const owner = tdb().dbs.owner;
  const ws = await createWorkspace(owner);
  const ch = await owner.insertInto('channel').values({ workspace_id: ws, connector_id: 'instagram', external_id: `ig-${ws}`, display_name: 'IG' }).returning('id').executeTakeFirstOrThrow();
  const up = await A.saveUpload({ workspaceId: ws, stream: createReadStream(fx.path(name)), originalName: `${name}.bin`, declaredMime: null });
  const [r] = await A.requestFix(ws, up.asset.id, [ch.id]);
  if (!r) throw new Error('no rendition was requested');
  return { ws, assetId: up.asset.id, renditionId: r.id };
}

const rowOf = (id: string) => tdb().dbs.owner.selectFrom('rendition').select(['status', 'storage_key', 'bytes']).where('id', '=', id).executeTakeFirstOrThrow();
const jobsOf = (ws: string) => tdb().dbs.owner.selectFrom('queue_job').select(['dedupe_key']).where('workspace_id', '=', ws).execute();

describe('two media workers on one database', () => {
  for (const name of ['hevc', 'wideJpeg'] as const) {
    it(`R-MEDIA-1: a worker that starts leaves the rendition another process is converting alone (${name})`, async () => {
      const A = service();
      const B = service();
      await A.capabilities();
      const { ws, assetId, renditionId } = await pendingRendition(A, name);
      // Process A's worker has claimed the job (the row is gone at the claim) and runs it.
      await tdb().dbs.owner.deleteFrom('queue_job').where('workspace_id', '=', ws).execute();
      const running = A.processRendition(ws, renditionId);
      for (let i = 0; i < 400 && (await rowOf(renditionId)).status !== 'processing'; i++) await sleep(5);
      expect((await rowOf(renditionId)).status).toBe('processing');

      await B.startWorkers(); // process B starts
      try {
        // B did not take the rendition over: still A's, and no job was queued for it.
        expect((await rowOf(renditionId)).status).not.toBe('pending');
        expect(await jobsOf(ws)).toEqual([]);
        const done = await running;
        expect(done?.status).toBe('ready');
        await sleep(3000); // time for a second conversion to end, had one been started
        const row = await rowOf(renditionId);
        expect(row.status).toBe('ready');
        expect(row.storage_key).not.toBeNull();
        expect(existsSync(A.storage.resolveKey(row.storage_key as string))).toBe(true);
        const opened = await A.openStream(ws, { assetId, renditionId });
        opened.stream.destroy();
        expect(opened.size).toBe(Number(row.bytes));
      } finally {
        await B.stopWorkers();
      }
    });
  }

  it('R-MEDIA-1: one rendition is converted by one worker at a time', async () => {
    const A = service();
    const B = service();
    await A.capabilities();
    await B.capabilities();
    const { ws, renditionId } = await pendingRendition(A, 'hevc');
    await tdb().dbs.owner.deleteFrom('queue_job').where('workspace_id', '=', ws).execute();
    const running = A.processRendition(ws, renditionId);
    for (let i = 0; i < 400 && (await rowOf(renditionId)).status !== 'processing'; i++) await sleep(5);
    // Whatever put the row back to pending (an old process, a person): B does not convert it
    // while A still does.
    await tdb().dbs.owner.updateTable('rendition').set({ status: 'pending' }).where('id', '=', renditionId).execute();
    expect(await B.processRendition(ws, renditionId)).toBeNull();
    expect((await rowOf(renditionId)).status).toBe('pending');
    await running;
  });

  it('R-MEDIA-2: a rendition whose worker is gone is put back and converted by the worker that starts', async () => {
    const A = service();
    const B = service();
    await A.capabilities();
    const { ws, renditionId } = await pendingRendition(A, 'wideJpeg');
    // The worker that claimed it died: the job row is gone and the rendition says `processing`.
    await tdb().dbs.owner.deleteFrom('queue_job').where('workspace_id', '=', ws).execute();
    await tdb().dbs.owner.updateTable('rendition').set({ status: 'processing' }).where('id', '=', renditionId).execute();
    await B.startWorkers();
    try {
      for (let i = 0; i < 300 && (await rowOf(renditionId)).status !== 'ready'; i++) await sleep(100);
      const row = await rowOf(renditionId);
      expect(row.status).toBe('ready');
      expect(existsSync(B.storage.resolveKey(row.storage_key as string))).toBe(true);
    } finally {
      await B.stopWorkers();
    }
  });

  it('R-MEDIA-3: a job claimed while the worker stops is put back in the queue', async () => {
    const A = service();
    await A.capabilities();
    await A.startWorkers();
    // requestFix queues the job and tells the worker to look now; the stop arrives while it claims.
    const { ws, renditionId } = await pendingRendition(A, 'wideJpeg');
    await A.stopWorkers();
    const row = await rowOf(renditionId);
    if (row.status === 'pending') {
      // Not converted: then its job must still be there for the next worker.
      expect(await jobsOf(ws)).toEqual([{ dedupe_key: `rendition:${renditionId}` }]);
    } else {
      expect(row.status).toBe('ready');
    }
  });
});
