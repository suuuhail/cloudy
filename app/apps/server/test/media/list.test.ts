/**
 * GET /api/media (the Media page): every upload of the workspace with its size and fixed copies,
 * whether DELETE /api/media/:id would take it, the totals and the storage meter, and nothing of
 * another workspace. The rows are made directly (no files): the list reads only the database.
 *
 * The app's handles refuse any statement on a tenant table without its workspace condition
 * (test/helpers/workspace-filter.ts), so every test here also proves the list's queries.
 */
import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { listMediaResponseSchema, meResponseSchema, problemDetailsSchema, type DeliveryState, type ListMediaResponse, type MediaListItem } from '@cloudclipp/shared';
import { toJson } from '../../src/db/index';
import { listWorkspaceMedia } from '../../src/media/list';
import { storageUsedBytes } from '../../src/media/storage-cap';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, createWorkspace, signUp, type TestApp } from '../helpers/fixtures';

const tdb = useTestDatabase();

let ta: TestApp;
let cookie = '';
let ws = '';
let other = '';
const channel: Record<string, string> = {};

const VIDEO_PROBE = {
  kind: 'video',
  container: 'mp4',
  formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
  durationSec: 31.4,
  bytes: 4_000_000,
  bitrate: 1_000_000,
  width: 1080,
  height: 1920,
  rotation: 0,
  fps: 30,
  videoCodec: 'h264',
  videoCodecName: 'h264',
  videoProfile: 'High',
  pixFmt: 'yuv420p',
  colorTransfer: null,
  colorPrimaries: null,
  hdr: false,
  videoBitrate: 900_000,
  audio: null,
};

let made = 0;
const base = Date.parse('2026-11-01T10:00:00Z');

/** An asset row (no file); `minutes` sets its upload time, so the order is known. */
async function asset(workspaceId: string, o: { kind?: 'image' | 'video'; bytes?: number; name?: string | null; minutes?: number; probe?: object } = {}): Promise<string> {
  made += 1;
  const sha = createHash('sha256').update(`media-list-${made}`).digest('hex');
  const row = await tdb()
    .dbs.owner.insertInto('asset')
    .values({
      workspace_id: workspaceId,
      storage_key: `${sha.slice(0, 2)}/${sha}`,
      original_name: o.name === undefined ? `file-${made}.jpg` : o.name,
      mime: o.kind === 'video' ? 'video/mp4' : 'image/jpeg',
      bytes: o.bytes ?? 1000,
      sha256: sha,
      kind: o.kind ?? 'image',
      probe: o.probe ? toJson(o.probe) : null,
      status: 'ready',
      created_at: new Date(base + (o.minutes ?? made) * 60_000),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

async function rendition(workspaceId: string, assetId: string, profile: string, bytes: number | null): Promise<void> {
  await tdb()
    .dbs.owner.insertInto('rendition')
    .values({ workspace_id: workspaceId, asset_id: assetId, profile, bytes, status: bytes === null ? 'pending' : 'ready', storage_key: bytes === null ? null : `renditions/${assetId}/${profile}.mp4` })
    .execute();
}

/** A post with one delivery in `state` that has the asset, through the piece or through a part. */
async function post(workspaceId: string, assetId: string, state: DeliveryState, via: 'piece' | 'part' = 'piece'): Promise<string> {
  const owner = tdb().dbs.owner;
  const piece = await owner.insertInto('piece').values({ workspace_id: workspaceId }).returning('id').executeTakeFirstOrThrow();
  const now = new Date();
  const channelId = channel[workspaceId];
  if (!channelId) throw new Error('no channel for this workspace');
  const delivery = await owner
    .insertInto('delivery')
    .values({ workspace_id: workspaceId, piece_id: piece.id, channel_id: channelId, occurrence_at: now, prepare_at: now, due_at: now, state })
    .returning('id')
    .executeTakeFirstOrThrow();
  if (via === 'piece') {
    await owner.insertInto('piece_asset').values({ workspace_id: workspaceId, piece_id: piece.id, asset_id: assetId, position: 0 }).execute();
  } else {
    const part = await owner.insertInto('part').values({ workspace_id: workspaceId, delivery_id: delivery.id, seq: 1 }).returning('id').executeTakeFirstOrThrow();
    await owner.insertInto('part_asset').values({ workspace_id: workspaceId, part_id: part.id, asset_id: assetId, position: 0 }).execute();
  }
  return delivery.id;
}

async function addChannel(workspaceId: string): Promise<void> {
  const row = await tdb()
    .dbs.owner.insertInto('channel')
    .values({ workspace_id: workspaceId, connector_id: 'sandbox', external_id: `sandbox-${workspaceId.slice(0, 8)}`, display_name: 'sandbox test' })
    .returning('id')
    .executeTakeFirstOrThrow();
  channel[workspaceId] = row.id;
}

async function list(withCookie = cookie): Promise<ListMediaResponse> {
  const res = await ta.app.request('/api/media', { headers: { cookie: withCookie } });
  expect(res.status, await res.clone().text()).toBe(200);
  return listMediaResponseSchema.parse(await res.json());
}

function byId(body: ListMediaResponse, id: string): MediaListItem {
  const item = body.items.find((i) => i.id === id);
  if (!item) throw new Error(`asset ${id} not listed`);
  return item;
}

function del(id: string) {
  return ta.app.request(`/api/media/${id}`, { method: 'DELETE', headers: { origin: ta.deps.config.appOrigin, cookie } });
}

async function clearMedia(workspaceId: string): Promise<void> {
  const owner = tdb().dbs.owner;
  await owner.deleteFrom('part_asset').where('workspace_id', '=', workspaceId).execute();
  await owner.deleteFrom('piece_asset').where('workspace_id', '=', workspaceId).execute();
  await owner.deleteFrom('rendition').where('workspace_id', '=', workspaceId).execute();
  await owner.deleteFrom('asset').where('workspace_id', '=', workspaceId).execute();
}

beforeAll(async () => {
  ta = createTestApp(tdb());
  cookie = await signUp(ta, { email: 'media-list@example.com' });
  ws = meResponseSchema.parse(await (await ta.app.request('/api/me', { headers: { cookie } })).json()).workspace.id;
  other = await createWorkspace(tdb().dbs.owner, { name: 'Other' });
  await addChannel(ws);
  await addChannel(other);
});

describe('GET /api/media', () => {
  it('lists nothing for a new workspace', async () => {
    const body = await list();
    expect(body).toEqual({ items: [], total: { count: 0, bytes: 0 }, more: false, storage: { usedBytes: 0, limitMb: null }, campaigns: [], retention: { keepDays: 30 } });
  });

  it('lists every upload newest first, with its fixed copies, size facts and the storage meter', async () => {
    await clearMedia(ws);
    const older = await asset(ws, { bytes: 2_000, name: 'cover.jpg', minutes: 1 });
    const video = await asset(ws, { kind: 'video', bytes: 4_000_000, name: 'clip.mp4', minutes: 2, probe: VIDEO_PROBE });
    const unnamed = await asset(ws, { bytes: 500, name: null, minutes: 3 });
    await rendition(ws, video, 'ig_reel', 3_000_000);
    await rendition(ws, video, 'yt_short', 1_000_000);
    await rendition(ws, video, 'other', null); // still pending: no bytes yet

    const body = await list();
    expect(body.items.map((i) => i.id)).toEqual([unnamed, video, older]);
    expect(byId(body, video)).toEqual({
      id: video,
      kind: 'video',
      mime: 'video/mp4',
      originalName: 'clip.mp4',
      width: 1080,
      height: 1920,
      durationMs: 31_400,
      bytes: 4_000_000,
      copies: 3,
      copiesBytes: 4_000_000,
      posts: 0,
      use: 'unused',
      freedAt: null,
      freeRequested: false,
      campaignIds: [],
      contentUrl: `/api/media/${video}/content`,
      createdAt: new Date(base + 2 * 60_000).toISOString(),
    });
    expect(byId(body, unnamed)).toMatchObject({ originalName: null, width: null, height: null, durationMs: null, copies: 0, copiesBytes: 0 });
    expect(body.total).toEqual({ count: 3, bytes: 4_002_500 });
    expect(body.more).toBe(false);
    // The meter is the storage cap's own count: uploads plus fixed copies.
    expect(body.storage).toEqual({ usedBytes: 8_002_500, limitMb: null });
    expect(body.storage.usedBytes).toBe(await storageUsedBytes(tdb().dbs.owner, ws));
  });

  it('shows the cap an invited user has', async () => {
    await tdb().dbs.owner.updateTable('workspace').set({ storage_limit_mb: 5120 }).where('id', '=', ws).execute();
    try {
      expect((await list()).storage.limitMb).toBe(5120);
    } finally {
      await tdb().dbs.owner.updateTable('workspace').set({ storage_limit_mb: null }).where('id', '=', ws).execute();
    }
  });

  it('tells which uploads a delete would take, by the same rules as DELETE /api/media/:id', async () => {
    await clearMedia(ws);
    const free = await asset(ws);
    const scheduled = await asset(ws);
    const draft = await asset(ws);
    const viaPart = await asset(ws);
    const published = await asset(ws);
    const cancelledPart = await asset(ws);
    const mixed = await asset(ws);
    await post(ws, scheduled, 'scheduled');
    await post(ws, draft, 'draft');
    await post(ws, viaPart, 'retry_wait', 'part');
    await post(ws, published, 'published');
    await post(ws, published, 'failed');
    await post(ws, cancelledPart, 'cancelled', 'part');
    await post(ws, mixed, 'published');
    await post(ws, mixed, 'scheduled');

    const body = await list();
    const use = Object.fromEntries(body.items.map((i) => [i.id, i.use]));
    expect(use).toEqual({
      [free]: 'unused',
      [scheduled]: 'in_use',
      [draft]: 'in_use',
      [viaPart]: 'in_use',
      [published]: 'kept',
      [cancelledPart]: 'kept',
      [mixed]: 'in_use',
    });
    expect(byId(body, published).posts).toBe(2);
    expect(byId(body, mixed).posts).toBe(2);
    expect(byId(body, cancelledPart).posts).toBe(0); // reached through a part only

    // The delete route agrees with every label.
    const expected = { in_use: 'asset_in_use', kept: 'asset_in_history', freed: 'asset_in_history' } as const;
    for (const item of body.items) {
      const res = await del(item.id);
      if (item.use === 'unused') {
        expect(res.status, item.id).toBe(204);
      } else {
        expect(res.status, item.id).toBe(409);
        expect(problemDetailsSchema.parse(await res.json()).code).toBe(expected[item.use]);
      }
    }
    const after = await list();
    expect(after.items.map((i) => i.id)).not.toContain(free);
    expect(after.items).toHaveLength(6);
  });

  it('lists only the newest uploads past the limit, and says so', async () => {
    await clearMedia(ws);
    for (let i = 1; i <= 5; i += 1) await asset(ws, { bytes: 100, minutes: 100 + i });
    const t = tdb();
    const body = await t.dbs.app.transaction().execute((trx) => listWorkspaceMedia(trx, ws, 2));
    expect(body.items).toHaveLength(2);
    expect(body.more).toBe(true);
    expect(body.total).toEqual({ count: 5, bytes: 500 });
    expect(body.items[0]?.createdAt).toBe(new Date(base + 105 * 60_000).toISOString());
    const all = await t.dbs.app.transaction().execute((trx) => listWorkspaceMedia(trx, ws, 5));
    expect(all.more).toBe(false);
  });

  it('never lists, counts or labels another workspace’s media', async () => {
    await clearMedia(ws);
    await clearMedia(other);
    const mine = await asset(ws, { bytes: 10 });
    const theirs = await asset(other, { bytes: 99_999 });
    await rendition(other, theirs, 'ig_reel', 77_777);
    await post(other, theirs, 'scheduled');
    const body = await list();
    expect(body.items.map((i) => i.id)).toEqual([mine]);
    expect(byId(body, mine)).toMatchObject({ use: 'unused', copies: 0, posts: 0 });
    expect(body.total).toEqual({ count: 1, bytes: 10 });
    expect(body.storage.usedBytes).toBe(10);
  });

  it('needs a session', async () => {
    const res = await ta.app.request('/api/media');
    expect(res.status).toBe(401);
  });
});
