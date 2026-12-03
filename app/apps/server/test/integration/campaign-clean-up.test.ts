/**
 * Cleaning a campaign up (ADR 0019 §1, §2) and freeing a file by hand (ADR 0018), through the API:
 * the counts for the confirm dialogs, the person's Cancel for every post of the campaign not yet
 * posted (published posts untouched, a post with a live part refused), removing the campaign's
 * files (now, or once their posts finish; a file another campaign still waits on stays), the
 * freed file's answers (410, storage 0, a post cannot take it, Publish now refused), removed
 * campaigns, keys refused, and each workspace on its own.
 *
 * The app's handles refuse any statement on a tenant table without its workspace condition
 * (test/helpers/workspace-filter.ts), so every test here also proves the queries.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  campaignCleanUpPreviewSchema,
  cancelPostsResultSchema,
  listMediaResponseSchema,
  meResponseSchema,
  problemDetailsSchema,
  removeCampaignFilesResultSchema,
  type DeliveryState,
} from '@cloudclipp/shared';
import { freeRequestedFiles } from '../../src/media/retention';
import { storageUsedBytes } from '../../src/media/storage-cap';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, createWorkspace, jsonInit, silentLogger, signUp, type TestApp } from '../helpers/fixtures';

const tdb = useTestDatabase();

let ta: TestApp;
let cookie = '';
let ws = '';
let other = '';
const channel: Record<string, string> = {};
let made = 0;

/** An asset row with a real file on disk (and one fixed copy), so freeing can be seen there too. */
async function asset(workspaceId: string, bytes = 1000): Promise<{ id: string; key: string; copyKey: string }> {
  made += 1;
  const sha = createHash('sha256').update(`clean-up-${made}-${workspaceId}`).digest('hex');
  const storage = (ta.deps.media as unknown as { storage: { originalKey(s: string): string; renditionKey(a: string, p: string, e: string): string; resolveKey(k: string): string } }).storage;
  const key = storage.originalKey(sha);
  const row = await tdb()
    .dbs.owner.insertInto('asset')
    .values({ workspace_id: workspaceId, storage_key: key, original_name: `clip-${made}.mp4`, mime: 'video/mp4', bytes, sha256: sha, kind: 'video', status: 'ready' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const copyKey = storage.renditionKey(row.id, 'ig_reel', 'mp4');
  for (const [k, n] of [
    [key, bytes],
    [copyKey, 500],
  ] as const) {
    const path = storage.resolveKey(k);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, Buffer.alloc(n, 1));
  }
  await tdb().dbs.owner.insertInto('rendition').values({ workspace_id: workspaceId, asset_id: row.id, profile: 'ig_reel', bytes: 500, status: 'ready', storage_key: copyKey, mime: 'video/mp4' }).execute();
  return { id: row.id, key, copyKey };
}

function onDisk(key: string): boolean {
  const storage = (ta.deps.media as unknown as { storage: { resolveKey(k: string): string } }).storage;
  return existsSync(storage.resolveKey(key));
}

async function campaign(workspaceId: string, name: string): Promise<string> {
  const row = await tdb().dbs.owner.insertInto('campaign').values({ workspace_id: workspaceId, name, name_key: name.toLowerCase() }).returning('id').executeTakeFirstOrThrow();
  return row.id;
}

/** A post of the campaign (or none) with one delivery in `state` that has the asset. */
async function post(workspaceId: string, campaignId: string | null, assetId: string, state: DeliveryState, opts: { livePart?: boolean } = {}): Promise<string> {
  const owner = tdb().dbs.owner;
  const piece = await owner.insertInto('piece').values({ workspace_id: workspaceId, campaign_id: campaignId, title: `post ${state}` }).returning('id').executeTakeFirstOrThrow();
  const now = new Date();
  const due = new Date(now.getTime() + 3600_000);
  const channelId = channel[workspaceId];
  if (!channelId) throw new Error('no channel');
  const d = await owner
    .insertInto('delivery')
    .values({ workspace_id: workspaceId, piece_id: piece.id, channel_id: channelId, occurrence_at: due, prepare_at: due, due_at: due, state, ...(state === 'published' ? { published_at: now } : {}) })
    .returning('id')
    .executeTakeFirstOrThrow();
  await owner.insertInto('piece_asset').values({ workspace_id: workspaceId, piece_id: piece.id, asset_id: assetId, position: 0 }).execute();
  if (opts.livePart) {
    await owner.insertInto('part').values({ workspace_id: workspaceId, delivery_id: d.id, seq: 1, state: 'live', platform_id: `live-${d.id.slice(0, 8)}` }).execute();
    await owner.insertInto('part').values({ workspace_id: workspaceId, delivery_id: d.id, seq: 2, state: 'failed' }).execute();
  }
  return d.id;
}

async function stateOf(id: string): Promise<DeliveryState> {
  return (await tdb().dbs.owner.selectFrom('delivery').select('state').where('id', '=', id).executeTakeFirstOrThrow()).state;
}

async function freedAt(id: string): Promise<Date | null> {
  return (await tdb().dbs.owner.selectFrom('asset').select('freed_at').where('id', '=', id).executeTakeFirstOrThrow()).freed_at;
}

const get = (path: string, c = cookie) => ta.app.request(path, { headers: { cookie: c } });
const postTo = (path: string, c = cookie) => ta.app.request(path, jsonInit(ta.deps, 'POST', undefined, c));

beforeAll(async () => {
  ta = createTestApp(tdb());
  cookie = await signUp(ta, { email: 'clean-up@example.com' });
  ws = meResponseSchema.parse(await (await get('/api/me')).json()).workspace.id;
  other = await createWorkspace(tdb().dbs.owner, { name: 'Other' });
  for (const w of [ws, other]) {
    const row = await tdb()
      .dbs.owner.insertInto('channel')
      .values({ workspace_id: w, connector_id: 'sandbox', external_id: `sandbox-${w.slice(0, 8)}`, display_name: 'sandbox test' })
      .returning('id')
      .executeTakeFirstOrThrow();
    channel[w] = row.id;
  }
});

describe('cancel every post of a campaign not yet posted (ADR 0019 §1)', () => {
  it('counts first, then cancels drafts and scheduled posts, leaves published ones, and refuses one with a live part', async () => {
    const c = await campaign(ws, 'Ended campaign');
    const a = await asset(ws);
    const draft = await post(ws, c, a.id, 'draft');
    const scheduled = await post(ws, c, a.id, 'scheduled');
    const ready = await post(ws, c, a.id, 'ready');
    const published = await post(ws, c, a.id, 'published');
    const partly = await post(ws, c, a.id, 'retry_wait', { livePart: true });
    const elsewhere = await post(ws, null, (await asset(ws)).id, 'scheduled');

    const preview = campaignCleanUpPreviewSchema.parse(await (await get(`/api/campaigns/${c}/clean-up`)).json());
    expect(preview.campaign).toEqual({ id: c, name: 'Ended campaign', removed: false });
    expect(preview.posts).toEqual({ waiting: 4, scheduled: 3, drafts: 1, live: 1 });
    expect(preview.files).toEqual({ count: 1, bytes: 1500, shared: 0 });

    const res = await postTo(`/api/campaigns/${c}/cancel-posts`);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = cancelPostsResultSchema.parse(await res.json());
    expect(body).toMatchObject({ cancelled: 3, takingBack: 0, stopping: 0 });
    expect(body.refused.map((r) => r.deliveryId)).toEqual([partly]);
    for (const id of [draft, scheduled, ready]) expect(await stateOf(id)).toBe('cancelled');
    expect(await stateOf(published)).toBe('published');
    expect(await stateOf(partly)).toBe('retry_wait');
    expect(await stateOf(elsewhere)).toBe('scheduled');
    // The person's own Cancel: recorded as theirs.
    const change = await tdb().dbs.owner.selectFrom('delivery_state_change').select(['actor', 'to_state']).where('delivery_id', '=', scheduled).orderBy('seq', 'desc').executeTakeFirstOrThrow();
    expect(change).toEqual({ actor: 'user', to_state: 'cancelled' });

    // Pressed again: nothing left to cancel but the refused one.
    const again = cancelPostsResultSchema.parse(await (await postTo(`/api/campaigns/${c}/cancel-posts`)).json());
    expect(again).toMatchObject({ cancelled: 0 });
    expect(again.refused).toHaveLength(1);
  });

  it('is 404 for a campaign of another workspace, and refused to an API key', async () => {
    const theirs = await campaign(other, 'Not yours');
    expect((await get(`/api/campaigns/${theirs}/clean-up`)).status).toBe(404);
    expect((await postTo(`/api/campaigns/${theirs}/cancel-posts`)).status).toBe(404);
    expect((await postTo(`/api/campaigns/${theirs}/remove-files`)).status).toBe(404);
    const keyRes = await ta.app.request('/api/api-keys', jsonInit(ta.deps, 'POST', { name: 'pc', scopes: ['read', 'media', 'schedule'] }, cookie));
    expect(keyRes.status, await keyRes.clone().text()).toBe(201);
    const { secret: key } = (await keyRes.json()) as { secret: string };
    const mine = await campaign(ws, 'Keyed');
    for (const path of [`/api/campaigns/${mine}/clean-up`, `/api/campaigns/${mine}/cancel-posts`, `/api/campaigns/${mine}/remove-files`]) {
      const r = await ta.app.request(path, { method: path.endsWith('clean-up') ? 'GET' : 'POST', headers: { authorization: `Bearer ${key}` } });
      expect(r.status, path).toBe(403);
    }
  });
});

describe("remove a campaign's files (ADR 0019 §2)", () => {
  it('cancels, frees the files of finished posts now, keeps a file another campaign waits on, and frees a waiting one once its post finishes', async () => {
    const c = await campaign(ws, 'Kitsch');
    const theOther = await campaign(ws, 'Still running');
    const done = await asset(ws, 2000); // published only
    const sched = await asset(ws, 3000); // scheduled: cancelled, then freed
    const shared = await asset(ws, 4000); // also in a scheduled post of another campaign
    const stuck = await asset(ws, 5000); // a post with a live part: cannot be cancelled
    await post(ws, c, done.id, 'published');
    await post(ws, c, sched.id, 'scheduled');
    await post(ws, c, shared.id, 'published');
    const keeps = await post(ws, theOther, shared.id, 'scheduled');
    const stuckPost = await post(ws, c, stuck.id, 'retry_wait', { livePart: true });

    // The dialog's counts: the shared file is counted apart and left out of the bytes.
    const preview = campaignCleanUpPreviewSchema.parse(await (await get(`/api/campaigns/${c}/clean-up`)).json());
    expect(preview.files).toEqual({ count: 4, bytes: 2500 + 3500 + 5500, shared: 1 });
    const before = await storageUsedBytes(tdb().dbs.owner, ws);
    const res = await postTo(`/api/campaigns/${c}/remove-files`);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = removeCampaignFilesResultSchema.parse(await res.json());
    expect(body).toMatchObject({ cancelled: 1, freed: 2, freedBytes: 2000 + 500 + 3000 + 500, waiting: 1, shared: 1 });
    expect(body.refused.map((r) => r.deliveryId)).toEqual([stuckPost]);

    for (const f of [done, sched]) {
      expect(await freedAt(f.id)).toBeInstanceOf(Date);
      expect(onDisk(f.key)).toBe(false);
      expect(onDisk(f.copyKey)).toBe(false);
    }
    expect(await freedAt(shared.id)).toBeNull();
    expect(onDisk(shared.key)).toBe(true);
    expect(await stateOf(keeps)).toBe('scheduled');
    expect(await freedAt(stuck.id)).toBeNull();
    expect(await storageUsedBytes(tdb().dbs.owner, ws)).toBe(before - 6000);

    // The Media page says so.
    const list = listMediaResponseSchema.parse(await (await get('/api/media')).json());
    const item = (id: string) => list.items.find((i) => i.id === id);
    expect(item(done.id)).toMatchObject({ use: 'freed', freeRequested: false, campaignIds: [c] });
    expect(item(stuck.id)).toMatchObject({ use: 'in_use', freeRequested: true });
    expect(item(shared.id)).toMatchObject({ use: 'in_use', freeRequested: false });
    expect(list.campaigns.map((x) => x.name)).toEqual(expect.arrayContaining(['Kitsch', 'Still running']));

    // A freed file: 410 for its bytes, and Publish now on a post that had it is refused.
    expect((await get(`/api/media/${done.id}/content`)).status).toBe(410);

    // The stuck post finishes (the person skipped the rest): the next run frees its file.
    const log = silentLogger();
    expect((await freeRequestedFiles(tdb().dbs.app, ta.deps.media, log)).freed).toBe(0);
    await tdb().dbs.owner.updateTable('delivery').set({ state: 'published' }).where('id', '=', stuckPost).execute();
    expect(await freeRequestedFiles(tdb().dbs.app, ta.deps.media, log)).toMatchObject({ freed: 1, bytes: 5500 });
    expect(await freedAt(stuck.id)).toBeInstanceOf(Date);
    expect(onDisk(stuck.key)).toBe(false);
  });

  it('works for a removed campaign too', async () => {
    const c = await campaign(ws, 'Removed one');
    const a = await asset(ws);
    const p = await post(ws, c, a.id, 'scheduled');
    expect((await ta.app.request(`/api/campaigns/${c}`, jsonInit(ta.deps, 'DELETE', undefined, cookie))).status).toBe(204);
    const preview = campaignCleanUpPreviewSchema.parse(await (await get(`/api/campaigns/${c}/clean-up`)).json());
    expect(preview.campaign.removed).toBe(true);
    const body = removeCampaignFilesResultSchema.parse(await (await postTo(`/api/campaigns/${c}/remove-files`)).json());
    expect(body).toMatchObject({ cancelled: 1, freed: 1 });
    expect(await stateOf(p)).toBe('cancelled');
  });
});

describe('a freed file (ADR 0018)', () => {
  it('is freed by hand only when its posts are finished, and a missed post that had it cannot be published now', async () => {
    const a = await asset(ws);
    const waiting = await post(ws, null, a.id, 'scheduled');
    const refused = await postTo(`/api/media/${a.id}/free`);
    expect(refused.status).toBe(409);
    expect(problemDetailsSchema.parse(await refused.json()).code).toBe('asset_in_use');

    await tdb().dbs.owner.updateTable('delivery').set({ state: 'missed' }).where('id', '=', waiting).execute();
    expect((await postTo(`/api/media/${a.id}/free`)).status).toBe(204);
    expect((await postTo(`/api/media/${a.id}/free`)).status).toBe(204); // again: no error
    expect(await freedAt(a.id)).toBeInstanceOf(Date);

    const publish = await ta.app.request(`/api/deliveries/${waiting}/actions`, jsonInit(ta.deps, 'POST', { action: 'publish_now' }, cookie));
    expect(publish.status).toBe(409);
    expect(problemDetailsSchema.parse(await publish.json()).code).toBe('media_freed');
    expect(await stateOf(waiting)).toBe('missed');

    // The Delete button still keeps it for its post's record.
    const del = await ta.app.request(`/api/media/${a.id}`, jsonInit(ta.deps, 'DELETE', undefined, cookie));
    expect(problemDetailsSchema.parse(await del.json()).code).toBe('asset_in_history');
  });

  it('is 404 for another workspace', async () => {
    const theirs = await asset(other);
    expect((await postTo(`/api/media/${theirs.id}/free`)).status).toBe(404);
    expect(onDisk(theirs.key)).toBe(true);
  });
});

describe('how long files stay (ADR 0019 §3)', () => {
  it('starts at 30 days and takes 0 to 365', async () => {
    const list = listMediaResponseSchema.parse(await (await get('/api/media')).json());
    expect(list.retention).toEqual({ keepDays: 30 });
    const put = (keepDays: unknown) => ta.app.request('/api/media/settings', jsonInit(ta.deps, 'PUT', { keepDays }, cookie));
    expect((await put(7)).status).toBe(200);
    expect(listMediaResponseSchema.parse(await (await get('/api/media')).json()).retention).toEqual({ keepDays: 7 });
    expect((await put(0)).status).toBe(200);
    expect((await put(366)).status).toBe(400);
    expect((await put(-1)).status).toBe(400);
    expect((await put(30)).status).toBe(200);
    const theirs = await tdb().dbs.owner.selectFrom('workspace').select('media_keep_days').where('id', '=', other).executeTakeFirstOrThrow();
    expect(theirs.media_keep_days).toBe(30);
  });
});
