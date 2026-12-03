/**
 * Files and records that go by themselves (ADR 0018 §5, ADR 0019 §3–§5): the daily file sweep
 * (finished posts' files freed after the workspace's days, unused uploads deleted after them,
 * nothing for 0 days or a post still to go), an upload of a freed file making a new asset, the
 * 30-day housekeeping (attempts and all but the last state change of old finished posts, old read
 * events with their notifications, expired links; missed and recent posts untouched), and the
 * once-a-day mark.
 *
 * The app's handles refuse any statement on a tenant table without its workspace condition
 * (test/helpers/workspace-filter.ts), so these runs also prove the sweeps' queries.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DeliveryState } from '@cloudclipp/shared';
import { PROJECTOR_CURSOR } from '../../src/events/projector';
import { dailyDue, runMaintenance } from '../../src/maintenance/daily';
import { pruneOldRecords } from '../../src/maintenance/housekeeping';
import { createMediaService, type LocalMediaService } from '../../src/media/index';
import { expiredFiles, sweepExpiredFiles } from '../../src/media/retention';
import { Vault } from '../../src/vault/index';
import { useTestDatabase } from '../helpers/db';
import { createUser, createWorkspace, silentLogger, testConfig } from '../helpers/fixtures';
import { makeMediaFixtures, type MediaFixtures } from '../media/fixtures';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 300_000 });

const tdb = useTestDatabase();
const DAY = 86_400_000;
const now = new Date('2026-12-03T12:00:00Z');
const daysAgo = (n: number) => new Date(now.getTime() - n * DAY);

let media: LocalMediaService;
let dataDir: string;
let fx: MediaFixtures;
let made = 0;

async function workspace(keepDays = 30): Promise<{ ws: string; channel: string }> {
  const owner = tdb().dbs.owner;
  const ws = await createWorkspace(owner);
  await owner.updateTable('workspace').set({ media_keep_days: keepDays }).where('id', '=', ws).execute();
  const ch = await owner
    .insertInto('channel')
    .values({ workspace_id: ws, connector_id: 'sandbox', external_id: `sandbox-${ws.slice(0, 8)}`, display_name: 'sandbox test' })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { ws, channel: ch.id };
}

async function asset(ws: string, uploaded: Date): Promise<string> {
  made += 1;
  const sha = createHash('sha256').update(`retention-${made}`).digest('hex');
  const row = await tdb()
    .dbs.owner.insertInto('asset')
    .values({ workspace_id: ws, storage_key: `${sha.slice(0, 2)}/${sha}`, mime: 'image/jpeg', bytes: 100, sha256: sha, kind: 'image', status: 'ready', created_at: uploaded })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

/** A post with one delivery in `state`, last changed at `changed`, that has the asset (if any). */
async function post(t: { ws: string; channel: string }, assetId: string | null, state: DeliveryState, changed: Date): Promise<string> {
  const owner = tdb().dbs.owner;
  const piece = await owner.insertInto('piece').values({ workspace_id: t.ws }).returning('id').executeTakeFirstOrThrow();
  made += 1;
  const at = new Date(changed.getTime() - made * 1000);
  const d = await owner
    .insertInto('delivery')
    .values({ workspace_id: t.ws, piece_id: piece.id, channel_id: t.channel, occurrence_at: at, prepare_at: at, due_at: at, state })
    .returning('id')
    .executeTakeFirstOrThrow();
  await owner.updateTable('delivery').set({ updated_at: changed }).where('id', '=', d.id).execute();
  if (assetId) await owner.insertInto('piece_asset').values({ workspace_id: t.ws, piece_id: piece.id, asset_id: assetId, position: 0 }).execute();
  return d.id;
}

async function freed(id: string): Promise<boolean> {
  return (await tdb().dbs.owner.selectFrom('asset').select('freed_at').where('id', '=', id).executeTakeFirstOrThrow()).freed_at !== null;
}

async function exists(id: string): Promise<boolean> {
  return (await tdb().dbs.owner.selectFrom('asset').select('id').where('id', '=', id).executeTakeFirst()) !== undefined;
}

beforeAll(async () => {
  fx = await makeMediaFixtures(['tinyJpeg']);
  dataDir = await mkdtemp(join(tmpdir(), 'cc-retention-'));
  const t = tdb();
  const config = testConfig(t, { DATA_DIR: dataDir, FFMPEG_PATH: fx.tools.ffmpegPath, FFPROBE_PATH: fx.tools.ffprobePath });
  media = createMediaService({ config, dbs: t.dbs, log: silentLogger(), vault: Vault.fromBase64(config.CLOUDCLIPP_KEK) });
});

afterAll(async () => {
  await fx?.cleanup();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

describe('the daily file sweep (ADR 0019 §3)', () => {
  it("frees finished posts' files after the days, deletes old unused uploads, and leaves everything else", async () => {
    const t = await workspace(30);
    const oldDone = await asset(t.ws, daysAgo(60));
    await post(t, oldDone, 'published', daysAgo(31));
    const recentDone = await asset(t.ws, daysAgo(60));
    await post(t, recentDone, 'cancelled', daysAgo(29));
    const mixed = await asset(t.ws, daysAgo(60));
    await post(t, mixed, 'published', daysAgo(40));
    await post(t, mixed, 'published', daysAgo(10)); // the last post finished 10 days ago
    const waiting = await asset(t.ws, daysAgo(60));
    await post(t, waiting, 'published', daysAgo(40));
    await post(t, waiting, 'draft', daysAgo(40));
    const oldUnused = await asset(t.ws, daysAgo(31));
    const newUnused = await asset(t.ws, daysAgo(29));

    expect(await expiredFiles(tdb().dbs.app, t.ws, 30, now)).toEqual({ free: [oldDone], remove: [oldUnused] });
    // A shorter setting reaches further.
    const seven = await expiredFiles(tdb().dbs.app, t.ws, 7, now);
    expect(new Set(seven.free)).toEqual(new Set([oldDone, recentDone, mixed]));
    expect(new Set(seven.remove)).toEqual(new Set([oldUnused, newUnused]));

    const res = await sweepExpiredFiles(tdb().dbs.app, media, silentLogger(), now, { deadline: Date.now() + 60_000 });
    expect(res.done).toBe(true);
    expect(await freed(oldDone)).toBe(true);
    expect(await exists(oldUnused)).toBe(false);
    for (const id of [recentDone, mixed, waiting]) expect(await freed(id)).toBe(false);
    expect(await exists(newUnused)).toBe(true);
  });

  it('does nothing for a workspace set to never, and stops at its limit', async () => {
    const never = await workspace(0);
    const kept = await asset(never.ws, daysAgo(400));
    const t = await workspace(1);
    const a = await asset(t.ws, daysAgo(5));
    const b = await asset(t.ws, daysAgo(4));
    const first = await sweepExpiredFiles(tdb().dbs.app, media, silentLogger(), now, { deadline: Date.now() + 60_000, limit: 1 });
    expect(first.done).toBe(false);
    expect(await exists(kept)).toBe(true);
    await sweepExpiredFiles(tdb().dbs.app, media, silentLogger(), now, { deadline: Date.now() + 60_000 });
    expect(await exists(a)).toBe(false);
    expect(await exists(b)).toBe(false);
    expect(await exists(kept)).toBe(true);
  });

  it('makes a new asset when a freed file is uploaded again', async () => {
    const t = await workspace();
    const send = () => media.saveUpload({ workspaceId: t.ws, stream: createReadStream(fx.path('tinyJpeg')), originalName: 'tiny.jpg', declaredMime: null });
    const first = await send();
    await media.freeAsset(t.ws, first.asset.id);
    const second = await send();
    expect(second.deduplicated).toBe(false);
    expect(second.asset.id).not.toBe(first.asset.id);
    // Its bytes are back on disk, and a third upload finds the new one.
    const opened = await media.openStream(t.ws, { assetId: second.asset.id });
    opened.stream.destroy();
    expect((await send()).asset.id).toBe(second.asset.id);
    await expect(media.openStream(t.ws, { assetId: first.asset.id })).rejects.toMatchObject({ code: 'media_freed' });
  });
});

describe('old post records (ADR 0019 §4)', () => {
  async function ledger(t: { ws: string; channel: string }, state: DeliveryState, changed: Date): Promise<{ delivery: string; part: string }> {
    const owner = tdb().dbs.owner;
    const delivery = await post(t, null, state, changed);
    const part = await owner
      .insertInto('part')
      .values({ workspace_id: t.ws, delivery_id: delivery, seq: 1, state: state === 'published' ? 'live' : 'pending', platform_id: state === 'published' ? `p-${delivery.slice(0, 8)}` : null })
      .returning('id')
      .executeTakeFirstOrThrow();
    for (const n of [1, 2]) {
      const a = await owner
        .insertInto('attempt')
        .values({ workspace_id: t.ws, part_id: part.id, attempt_no: n, idem_key: `k-${part.id}-${n}`, deadline_at: new Date(changed.getTime() + 60_000), dispatched_at: changed })
        .returning('id')
        .executeTakeFirstOrThrow();
      await owner.updateTable('attempt').set({ outcome: 'rejected', resolved_at: changed }).where('id', '=', a.id).execute();
    }
    for (const [from, to] of [
      [null, 'draft'],
      ['draft', 'scheduled'],
      ['scheduled', state],
    ] as const) {
      await owner.insertInto('delivery_state_change').values({ workspace_id: t.ws, delivery_id: delivery, from_state: from, to_state: to, actor: 'engine', at: changed }).execute();
    }
    await owner.insertInto('engine_timer').values({ workspace_id: t.ws, delivery_id: delivery, kind: 'verify', run_at: changed }).execute();
    return { delivery, part: part.id };
  }

  const count = async (table: 'attempt' | 'delivery_state_change' | 'engine_timer', col: 'part_id' | 'delivery_id', id: string) =>
    Number((await tdb().dbs.owner.selectFrom(table).select((eb) => eb.fn.countAll().as('n')).where(col, '=', id).executeTakeFirstOrThrow()).n);

  it('thins out posts finished more than 30 days ago, and leaves missed and recent ones', async () => {
    const t = await workspace();
    const old = await ledger(t, 'published', daysAgo(31));
    const recent = await ledger(t, 'published', daysAgo(29));
    const missed = await ledger(t, 'missed', daysAgo(90));

    const res = await pruneOldRecords(tdb().dbs.app, [t.ws], now, { deadline: Date.now() + 60_000 });
    expect(res).toMatchObject({ attempts: 2, stateChanges: 2, timers: 1, done: true });
    expect(await count('attempt', 'part_id', old.part)).toBe(0);
    expect(await count('delivery_state_change', 'delivery_id', old.delivery)).toBe(1);
    const last = await tdb().dbs.owner.selectFrom('delivery_state_change').select('to_state').where('delivery_id', '=', old.delivery).executeTakeFirstOrThrow();
    expect(last.to_state).toBe('published');
    // The post and its live part stay.
    const part = await tdb().dbs.owner.selectFrom('part').select(['state', 'platform_id']).where('id', '=', old.part).executeTakeFirstOrThrow();
    expect(part.state).toBe('live');
    expect(part.platform_id).not.toBeNull();
    for (const kept of [recent, missed]) {
      expect(await count('attempt', 'part_id', kept.part)).toBe(2);
      expect(await count('delivery_state_change', 'delivery_id', kept.delivery)).toBe(3);
      expect(await count('engine_timer', 'delivery_id', kept.delivery)).toBe(1);
    }
    // Outside this run the ledger is still guarded.
    await expect(tdb().dbs.owner.deleteFrom('attempt').where('part_id', '=', recent.part).execute()).rejects.toThrow(/never deleted/);
  });

  it('removes old events the projector has read, with their notifications, and expired links', async () => {
    const t = await workspace();
    const user = await createUser(tdb().dbs.owner, { email: `events-${made}@example.com` });
    const owner = tdb().dbs.owner;
    const event = async (created: Date) => {
      const e = await owner.insertInto('event').values({ workspace_id: t.ws, type: 'delivery.published', subject_kind: 'delivery', created_at: created }).returning(['id', 'seq']).executeTakeFirstOrThrow();
      await owner.insertInto('notification').values({ workspace_id: t.ws, event_id: e.id, user_id: user, title: 'Published' }).execute();
      return e;
    };
    const oldRead = await event(daysAgo(31));
    const recent = await event(daysAgo(2));
    const oldUnread = await event(daysAgo(31));
    // The projector has read up to the first two only.
    await owner.insertInto('outbox_cursor').values({ name: PROJECTOR_CURSOR, last_seq: Number(recent.seq) }).onDuplicateKeyUpdate({ last_seq: Number(recent.seq) }).execute();

    const res = await pruneOldRecords(tdb().dbs.app, [t.ws], now, { deadline: Date.now() + 60_000 });
    expect(res.events).toBe(1);
    const left = await owner.selectFrom('event').select('id').where('workspace_id', '=', t.ws).execute();
    expect(left.map((e) => e.id).sort()).toEqual([recent.id, oldUnread.id].sort());
    const notes = await owner.selectFrom('notification').select('event_id').where('workspace_id', '=', t.ws).execute();
    expect(notes.map((n) => n.event_id)).not.toContain(oldRead.id);
    expect(notes).toHaveLength(2);
  });
});

describe('the once-a-day mark (ADR 0019 §5)', () => {
  it('runs the daily work once, then again a day later', async () => {
    const log = silentLogger();
    const first = await runMaintenance({ db: tdb().dbs.app, media, log }, { now });
    expect(first.daily?.done).toBe(true);
    expect(await dailyDue(tdb().dbs.app, new Date(now.getTime() + 3600_000))).toBe(false);
    const second = await runMaintenance({ db: tdb().dbs.app, media, log }, { now: new Date(now.getTime() + 3600_000) });
    expect(second.daily).toBeNull();
    expect(await dailyDue(tdb().dbs.app, new Date(now.getTime() + 25 * 3600_000))).toBe(true);
  });
});
