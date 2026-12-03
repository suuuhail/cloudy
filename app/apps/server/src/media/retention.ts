/**
 * Files that go by themselves (ADR 0018 §5, ADR 0019 §2 and §3). Media code, outside `engine/`:
 * it only asks whether every post that has a file is finished; it never reads or moves a delivery
 * otherwise. Freeing and deleting go through the media service, which checks its own rules again
 * under the file's content lock.
 *
 * - freeRequestedFiles(): every publisher run. Files that "Remove this campaign's files" marked
 *   (asset.free_requested_at) are freed once every post that has them is finished.
 * - sweepExpiredFiles(): once a day (maintenance/daily.ts). For each workspace whose
 *   `media_keep_days` is above 0: a file whose posts are all finished is freed that many days
 *   after the last of them finished (the delivery row's last change, `delivery.updated_at`), and
 *   an upload no post uses is deleted that many days after it was uploaded.
 *
 * Each statement names its workspace, apart from the two listed scans that find the workspaces
 * and the marked files (test/helpers/cross-workspace-allowed.ts).
 */
import { TERMINAL_STATES, type DeliveryState } from '@cloudclipp/shared';
import type { Kysely } from 'kysely';
import { acrossWorkspaces } from '../db/index';
import type { DB } from '../db/types';
import type { Logger } from '../log';
import { isMediaError } from './errors';
import { waitingPostHas, type MediaService } from './index';

const DAY_MS = 86_400_000;
/** Most files one publisher run frees from the campaign marks. */
export const REQUESTED_FREE_LIMIT = 50;
/** Most files the daily sweep frees or deletes in one go; the rest wait for the next run. */
export const EXPIRED_FILES_LIMIT = 200;

export interface FilesRemoved {
  freed: number;
  deleted: number;
  bytes: number;
}

/** Frees the files "Remove this campaign's files" marked, once their posts are finished. */
export async function freeRequestedFiles(db: Kysely<DB>, media: MediaService, log: Logger, opts: { limit?: number } = {}): Promise<FilesRemoved> {
  const limit = opts.limit ?? REQUESTED_FREE_LIMIT;
  const marked = await acrossWorkspaces({ reason: 'media retention: finds the files marked to be freed in every workspace', tables: ['asset'] }, () =>
    db
      .selectFrom('asset')
      .select(['workspace_id', 'id'])
      .where('free_requested_at', 'is not', null)
      .where('freed_at', 'is', null)
      .orderBy('free_requested_at')
      .limit(limit * 4)
      .execute(),
  );
  const out: FilesRemoved = { freed: 0, deleted: 0, bytes: 0 };
  for (const a of marked) {
    if (out.freed >= limit) break;
    // A post is still being taken back or stopped: next run.
    if (await waitingPostHas(db, a.workspace_id, a.id)) continue;
    try {
      const { freedBytes } = await media.freeAsset(a.workspace_id, a.id);
      out.freed += 1;
      out.bytes += freedBytes;
      log.info({ asset_id: a.id }, 'a campaign file was freed after its posts finished');
    } catch (err) {
      if (!isMediaError(err)) throw err;
      log.warn({ asset_id: a.id, code: err.code }, 'a campaign file could not be freed yet');
    }
  }
  return out;
}

/** The workspaces whose files go after a number of days, with that number. */
export async function workspacesKeepingDays(db: Kysely<DB>): Promise<{ id: string; keepDays: number }[]> {
  const rows = await acrossWorkspaces({ reason: 'media retention: lists the workspaces and how many days each keeps files', tables: ['workspace'] }, () =>
    db.selectFrom('workspace').select(['id', 'media_keep_days']).where('media_keep_days', '>', 0).orderBy('id').execute(),
  );
  return rows.map((r) => ({ id: r.id, keepDays: r.media_keep_days }));
}

interface FileFacts {
  referenced: boolean;
  deliveries: number;
  waiting: boolean;
  lastChange: number;
}

/**
 * The files of one workspace that have passed its days: finished posts' files to free, unused
 * uploads to delete. Oldest first.
 */
export async function expiredFiles(db: Kysely<DB>, workspaceId: string, keepDays: number, now: Date): Promise<{ free: string[]; remove: string[] }> {
  const cutoff = now.getTime() - keepDays * DAY_MS;
  const finished = new Set<DeliveryState>(TERMINAL_STATES);
  const assets = await db
    .selectFrom('asset')
    .select(['id', 'created_at'])
    .where('workspace_id', '=', workspaceId)
    .where('freed_at', 'is', null)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  if (assets.length === 0) return { free: [], remove: [] };

  const facts = new Map<string, FileFacts>();
  const fact = (id: string): FileFacts => {
    let f = facts.get(id);
    if (!f) {
      f = { referenced: false, deliveries: 0, waiting: false, lastChange: 0 };
      facts.set(id, f);
    }
    return f;
  };
  const note = (assetId: string, state: DeliveryState, updatedAt: Date) => {
    const f = fact(assetId);
    f.deliveries += 1;
    if (!finished.has(state)) f.waiting = true;
    f.lastChange = Math.max(f.lastChange, updatedAt.getTime());
  };

  const pieceRefs = await db.selectFrom('piece_asset').select('asset_id').distinct().where('workspace_id', '=', workspaceId).execute();
  const partRefs = await db.selectFrom('part_asset').select('asset_id').distinct().where('workspace_id', '=', workspaceId).execute();
  for (const r of [...pieceRefs, ...partRefs]) fact(r.asset_id).referenced = true;

  const viaPieces = await db
    .selectFrom('piece_asset as pa')
    .innerJoin('delivery as d', (j) => j.onRef('d.workspace_id', '=', 'pa.workspace_id').onRef('d.piece_id', '=', 'pa.piece_id'))
    .select(['pa.asset_id', 'd.state', 'd.updated_at'])
    .where('pa.workspace_id', '=', workspaceId)
    .where('d.workspace_id', '=', workspaceId)
    .execute();
  for (const r of viaPieces) note(r.asset_id, r.state, r.updated_at);
  const viaParts = await db
    .selectFrom('part_asset as pt')
    .innerJoin('part as p', (j) => j.onRef('p.workspace_id', '=', 'pt.workspace_id').onRef('p.id', '=', 'pt.part_id'))
    .innerJoin('delivery as d', (j) => j.onRef('d.workspace_id', '=', 'p.workspace_id').onRef('d.id', '=', 'p.delivery_id'))
    .select(['pt.asset_id', 'd.state', 'd.updated_at'])
    .where('pt.workspace_id', '=', workspaceId)
    .where('p.workspace_id', '=', workspaceId)
    .where('d.workspace_id', '=', workspaceId)
    .execute();
  for (const r of viaParts) note(r.asset_id, r.state, r.updated_at);

  const free: { id: string; at: number }[] = [];
  const remove: { id: string; at: number }[] = [];
  for (const a of assets) {
    const f = facts.get(a.id);
    if (!f?.referenced) {
      if (a.created_at.getTime() < cutoff) remove.push({ id: a.id, at: a.created_at.getTime() });
      continue;
    }
    // A file of a post without any delivery, or with one still to go, stays.
    if (f.deliveries > 0 && !f.waiting && f.lastChange < cutoff) free.push({ id: a.id, at: f.lastChange });
  }
  free.sort((x, y) => x.at - y.at);
  remove.sort((x, y) => x.at - y.at);
  return { free: free.map((x) => x.id), remove: remove.map((x) => x.id) };
}

/**
 * The daily file sweep. Stops at `limit` files or at `deadline` (epoch ms); `done` is false when
 * it stopped early, so the next run goes on.
 */
export async function sweepExpiredFiles(
  db: Kysely<DB>,
  media: MediaService,
  log: Logger,
  now: Date,
  opts: { deadline: number; limit?: number },
): Promise<FilesRemoved & { done: boolean }> {
  const limit = opts.limit ?? EXPIRED_FILES_LIMIT;
  const out = { freed: 0, deleted: 0, bytes: 0, done: true };
  for (const ws of await workspacesKeepingDays(db)) {
    const { free, remove } = await expiredFiles(db, ws.id, ws.keepDays, now);
    for (const id of free) {
      if (out.freed + out.deleted >= limit || Date.now() >= opts.deadline) return { ...out, done: false };
      try {
        const { freedBytes } = await media.freeAsset(ws.id, id);
        out.freed += 1;
        out.bytes += freedBytes;
        log.info({ asset_id: id, keep_days: ws.keepDays }, 'a file of finished posts was freed after the days kept');
      } catch (err) {
        if (!isMediaError(err)) throw err;
        log.warn({ asset_id: id, code: err.code }, 'a file of finished posts could not be freed');
      }
    }
    for (const id of remove) {
      if (out.freed + out.deleted >= limit || Date.now() >= opts.deadline) return { ...out, done: false };
      try {
        const asset = await media.getAsset(ws.id, id);
        await media.deleteAsset(ws.id, id);
        out.deleted += 1;
        out.bytes += Number(asset?.bytes ?? 0);
        log.info({ asset_id: id, keep_days: ws.keepDays }, 'an unused upload was deleted after the days kept');
      } catch (err) {
        if (!isMediaError(err)) throw err;
        log.warn({ asset_id: id, code: err.code }, 'an unused upload could not be deleted');
      }
    }
  }
  return out;
}
