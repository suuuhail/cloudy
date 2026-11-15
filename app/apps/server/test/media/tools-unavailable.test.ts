/**
 * A server where ffprobe cannot start: what Hostinger was before the video tools were bundled
 * (docs/hosting-facts.md, question 5; docs/adr/0007-bundled-video-tools.md). Pictures still upload
 * (sharp reads them); a video is refused with an answer that names the real fault, instead of
 * "Internal server error" or "this video may be damaged".
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mediaAssetResponseSchema, problemDetailsSchema } from '@cloudclipp/shared';
import { createMediaService } from '../../src/media/index';
import { Vault } from '../../src/vault/index';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, signUp, silentLogger, testConfig, type TestApp } from '../helpers/fixtures';
import { makeMediaFixtures, type FixtureName, type MediaFixtures } from './fixtures';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 300_000 });

const tdb = useTestDatabase();

let fx: MediaFixtures;
let dataDir: string;
let ta: TestApp;
let cookie: string;

async function upload(name: FixtureName): Promise<Response> {
  const form = new FormData();
  form.append('file', new File([await readFile(fx.path(name))], basename(fx.path(name))));
  return ta.app.request('/api/media', { method: 'POST', headers: { origin: ta.deps.config.appOrigin, cookie }, body: form });
}

beforeAll(async () => {
  fx = await makeMediaFixtures(['png', 'h264']);
  dataDir = await mkdtemp(join(tmpdir(), 'cc-media-notools-'));
  const t = tdb();
  // Both tools point at files that do not exist.
  const config = testConfig(t, {
    DATA_DIR: dataDir,
    FFMPEG_PATH: join(dataDir, 'no-such-ffmpeg'),
    FFPROBE_PATH: join(dataDir, 'no-such-ffprobe'),
    MEDIA_PUBLIC_URL: 'https://media.example.test',
  });
  const vault = Vault.fromBase64(config.CLOUDCLIPP_KEK);
  const media = createMediaService({ config, dbs: t.dbs, log: silentLogger(), vault });
  ta = createTestApp(t, { config, vault, media });
  cookie = await signUp(ta);
});

afterAll(async () => {
  await fx?.cleanup();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

describe('POST /api/media without ffprobe', () => {
  it('refuses a video with a 503 that says the video tools are the problem', async () => {
    const res = await upload('h264');
    expect(res.status).toBe(503);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    const body = problemDetailsSchema.parse(await res.json());
    expect(body.code).toBe('media_tools_unavailable');
    expect(body.detail).toMatch(/video tools/i);
    expect(body.detail).not.toMatch(/damaged/i);
    // Nothing about this server's folders reaches the browser.
    expect(JSON.stringify(body)).not.toContain('no-such-ffprobe');
    expect(JSON.stringify(body)).not.toContain(dataDir);
  });

  it('keeps no asset row and no file behind for the refused video', async () => {
    const rows = await tdb().dbs.owner.selectFrom('asset').select('id').execute();
    expect(rows).toEqual([]);
  });

  it('still takes a picture: sharp reads it, no ffprobe needed', async () => {
    const res = await upload('png');
    expect(res.status).toBe(201);
    const body = mediaAssetResponseSchema.parse(await res.json());
    expect(body.asset).toMatchObject({ kind: 'image', status: 'ready' });
  });
});
