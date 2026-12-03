/**
 * Cleaning a campaign up (ADR 0019 §1, §2). Campaign code, outside `engine/`.
 *
 * - cancelCampaignPosts(): the person's own Cancel (the same applyDeliveryAction as the Cancel
 *   button of a post), once for every post that carries the campaign and is not finished, each in
 *   a transaction of its own, so every engine rule holds for each post: a draft or scheduled post
 *   is cancelled at once, a post YouTube already holds is taken back first (ADR 0014), a post that
 *   is publishing stops after its current part, and a post the engine is working on, or one with a
 *   live part, is refused and listed with its reason. The label itself still changes nothing:
 *   this only chooses which posts the person's Cancel applies to. The engine never reads it.
 * - removeCampaignFiles(): the same, then every file of the campaign's posts is marked to be
 *   freed (ADR 0018) and freed at once when all its posts are finished; the rest are freed by the
 *   publisher's next runs (media/retention.ts). A file that a post of another campaign, or of no
 *   campaign, still waits on is left alone.
 *
 * Removed campaigns count too: a finished campaign is usually taken out of the list first.
 * Every statement names the workspace.
 */
import { TERMINAL_STATES, TransitionError, type CampaignCleanUpPreview, type CancelPostsResult, type DeliveryState, type RemoveCampaignFilesResult } from '@cloudclipp/shared';
import type { Kysely } from 'kysely';
import { withWorkspaceOn, type Queryable } from './db/index';
import type { DB } from './db/types';
import { applyDeliveryAction } from './engine/actions';
import type { EngineCore } from './engine/core';
import { ServiceError } from './engine/service';
import type { Logger } from './log';
import { isMediaError } from './media/errors';
import { waitingPostHas, type MediaService } from './media/index';

const DRAFT_STATES: readonly DeliveryState[] = ['draft', 'changes_requested'];
const LIVE_STATES: readonly DeliveryState[] = ['published', 'partially_published'];

export class CampaignNotFoundError extends Error {
  constructor() {
    super('Campaign not found.');
    this.name = 'CampaignNotFoundError';
  }
}

async function campaignOf(db: Queryable, workspaceId: string, campaignId: string): Promise<{ id: string; name: string; removed: boolean }> {
  const c = await db.selectFrom('campaign').select(['id', 'name', 'archived_at']).where('workspace_id', '=', workspaceId).where('id', '=', campaignId).executeTakeFirst();
  if (!c) throw new CampaignNotFoundError();
  return { id: c.id, name: c.name, removed: c.archived_at !== null };
}

/** The campaign's deliveries with their state and their post's title. */
async function campaignDeliveries(db: Queryable, workspaceId: string, campaignId: string) {
  return db
    .selectFrom('delivery as d')
    .innerJoin('piece as p', (j) => j.onRef('p.workspace_id', '=', 'd.workspace_id').onRef('p.id', '=', 'd.piece_id'))
    .select(['d.id', 'd.state', 'd.due_at', 'p.title'])
    .where('d.workspace_id', '=', workspaceId)
    .where('p.workspace_id', '=', workspaceId)
    .where('p.campaign_id', '=', campaignId)
    .orderBy('d.due_at')
    .orderBy('d.id')
    .execute();
}

/** The files of the campaign's posts that still have their bytes, with what they take. */
async function campaignFiles(db: Queryable, workspaceId: string, campaignId: string): Promise<{ id: string; bytes: number }[]> {
  const viaPieces = await db
    .selectFrom('piece_asset as pa')
    .innerJoin('piece as p', (j) => j.onRef('p.workspace_id', '=', 'pa.workspace_id').onRef('p.id', '=', 'pa.piece_id'))
    .select('pa.asset_id')
    .distinct()
    .where('pa.workspace_id', '=', workspaceId)
    .where('p.workspace_id', '=', workspaceId)
    .where('p.campaign_id', '=', campaignId)
    .execute();
  const viaParts = await db
    .selectFrom('part_asset as pt')
    .innerJoin('part as pr', (j) => j.onRef('pr.workspace_id', '=', 'pt.workspace_id').onRef('pr.id', '=', 'pt.part_id'))
    .innerJoin('delivery as d', (j) => j.onRef('d.workspace_id', '=', 'pr.workspace_id').onRef('d.id', '=', 'pr.delivery_id'))
    .innerJoin('piece as p', (j) => j.onRef('p.workspace_id', '=', 'd.workspace_id').onRef('p.id', '=', 'd.piece_id'))
    .select('pt.asset_id')
    .distinct()
    .where('pt.workspace_id', '=', workspaceId)
    .where('pr.workspace_id', '=', workspaceId)
    .where('d.workspace_id', '=', workspaceId)
    .where('p.workspace_id', '=', workspaceId)
    .where('p.campaign_id', '=', campaignId)
    .execute();
  const ids = [...new Set([...viaPieces, ...viaParts].map((r) => r.asset_id))];
  if (ids.length === 0) return [];
  const assets = await db.selectFrom('asset').select(['id', 'bytes']).where('workspace_id', '=', workspaceId).where('id', 'in', ids).where('freed_at', 'is', null).execute();
  const copies = await db
    .selectFrom('rendition')
    .select((eb) => ['asset_id', eb.fn.sum<number | string | null>('bytes').as('n')])
    .where('workspace_id', '=', workspaceId)
    .where('asset_id', 'in', ids)
    .groupBy('asset_id')
    .execute();
  const copiesBy = new Map(copies.map((c) => [c.asset_id, Number(c.n ?? 0)]));
  return assets.map((a) => ({ id: a.id, bytes: Number(a.bytes) + (copiesBy.get(a.id) ?? 0) }));
}

/**
 * Does a post that does NOT carry this campaign, and is not finished, have this file? Then the
 * campaign's clean-up leaves the file alone.
 */
async function otherWaitingPostHas(db: Queryable, workspaceId: string, campaignId: string, assetId: string): Promise<boolean> {
  const finished = [...TERMINAL_STATES];
  const viaPiece = await db
    .selectFrom('piece_asset as pa')
    .innerJoin('piece as p', (j) => j.onRef('p.workspace_id', '=', 'pa.workspace_id').onRef('p.id', '=', 'pa.piece_id'))
    .innerJoin('delivery as d', (j) => j.onRef('d.workspace_id', '=', 'p.workspace_id').onRef('d.piece_id', '=', 'p.id'))
    .select('d.id')
    .where('pa.workspace_id', '=', workspaceId)
    .where('p.workspace_id', '=', workspaceId)
    .where('d.workspace_id', '=', workspaceId)
    .where('pa.asset_id', '=', assetId)
    .where('d.state', 'not in', finished)
    .where((eb) => eb.or([eb('p.campaign_id', 'is', null), eb('p.campaign_id', '<>', campaignId)]))
    .limit(1)
    .executeTakeFirst();
  if (viaPiece) return true;
  const viaPart = await db
    .selectFrom('part_asset as pt')
    .innerJoin('part as pr', (j) => j.onRef('pr.workspace_id', '=', 'pt.workspace_id').onRef('pr.id', '=', 'pt.part_id'))
    .innerJoin('delivery as d', (j) => j.onRef('d.workspace_id', '=', 'pr.workspace_id').onRef('d.id', '=', 'pr.delivery_id'))
    .innerJoin('piece as p', (j) => j.onRef('p.workspace_id', '=', 'd.workspace_id').onRef('p.id', '=', 'd.piece_id'))
    .select('d.id')
    .where('pt.workspace_id', '=', workspaceId)
    .where('pr.workspace_id', '=', workspaceId)
    .where('d.workspace_id', '=', workspaceId)
    .where('p.workspace_id', '=', workspaceId)
    .where('pt.asset_id', '=', assetId)
    .where('d.state', 'not in', finished)
    .where((eb) => eb.or([eb('p.campaign_id', 'is', null), eb('p.campaign_id', '<>', campaignId)]))
    .limit(1)
    .executeTakeFirst();
  return viaPart !== undefined;
}

export async function campaignCleanUpPreview(db: Queryable, workspaceId: string, campaignId: string): Promise<CampaignCleanUpPreview> {
  const campaign = await campaignOf(db, workspaceId, campaignId);
  const deliveries = await campaignDeliveries(db, workspaceId, campaignId);
  const finished = new Set<DeliveryState>(TERMINAL_STATES);
  const waiting = deliveries.filter((d) => !finished.has(d.state));
  const files = await campaignFiles(db, workspaceId, campaignId);
  // Files another campaign still waits on stay: they are counted apart, and not in the bytes.
  let shared = 0;
  let bytes = 0;
  for (const f of files) {
    if (await otherWaitingPostHas(db, workspaceId, campaignId, f.id)) shared += 1;
    else bytes += f.bytes;
  }
  return {
    campaign,
    posts: {
      waiting: waiting.length,
      drafts: waiting.filter((d) => DRAFT_STATES.includes(d.state)).length,
      scheduled: waiting.filter((d) => !DRAFT_STATES.includes(d.state)).length,
      live: deliveries.filter((d) => LIVE_STATES.includes(d.state)).length,
    },
    files: { count: files.length, bytes, shared },
  };
}

function refusalReason(err: unknown): string | null {
  if (err instanceof ServiceError) {
    if (err.code === 'publishing_in_progress') return 'Cloudy is sending this post right now. Look at it again in a minute.';
    return err.message;
  }
  if (err instanceof TransitionError) return 'Part of this post is already live, so it cannot be cancelled. Open the post to decide.';
  return null;
}

/** The person's Cancel for every post of the campaign that has not gone out. */
export async function cancelCampaignPosts(core: EngineCore, db: Kysely<DB>, workspaceId: string, campaignId: string, log: Logger): Promise<CancelPostsResult> {
  const deliveries = await withWorkspaceOn(db, workspaceId, async (trx) => {
    await campaignOf(trx, workspaceId, campaignId);
    return campaignDeliveries(trx, workspaceId, campaignId);
  });
  const finished = new Set<DeliveryState>(TERMINAL_STATES);
  const out: CancelPostsResult = { cancelled: 0, takingBack: 0, stopping: 0, refused: [] };
  for (const d of deliveries) {
    if (finished.has(d.state)) continue;
    try {
      const after = await withWorkspaceOn(db, workspaceId, (trx) => applyDeliveryAction(core, trx, { workspaceId }, d.id, { action: 'cancel' }));
      if (after.state === 'cancelled') out.cancelled += 1;
      else if (after.state === 'publishing') out.stopping += 1;
      else if (finished.has(after.state)) out.cancelled += 1;
      else out.takingBack += 1;
    } catch (err) {
      const reason = refusalReason(err);
      if (reason === null) throw err;
      out.refused.push({ deliveryId: d.id, title: d.title, reason });
    }
  }
  log.info({ campaign_id: campaignId, cancelled: out.cancelled, taking_back: out.takingBack, stopping: out.stopping, refused: out.refused.length }, 'campaign posts cancelled by the person');
  return out;
}

/** Cancels the campaign's posts not yet posted, then frees its files (now, or once their posts finish). */
export async function removeCampaignFiles(
  core: EngineCore,
  db: Kysely<DB>,
  media: MediaService,
  workspaceId: string,
  campaignId: string,
  log: Logger,
  now: () => Date,
): Promise<RemoveCampaignFilesResult> {
  const cancel = await cancelCampaignPosts(core, db, workspaceId, campaignId, log);
  const files = await withWorkspaceOn(db, workspaceId, (trx) => campaignFiles(trx, workspaceId, campaignId));
  const out: RemoveCampaignFilesResult = { ...cancel, freed: 0, freedBytes: 0, waiting: 0, shared: 0 };
  for (const f of files) {
    const shared = await withWorkspaceOn(db, workspaceId, (trx) => otherWaitingPostHas(trx, workspaceId, campaignId, f.id));
    if (shared) {
      out.shared += 1;
      continue;
    }
    await withWorkspaceOn(db, workspaceId, (trx) =>
      trx.updateTable('asset').set({ free_requested_at: now() }).where('workspace_id', '=', workspaceId).where('id', '=', f.id).where('freed_at', 'is', null).execute(),
    );
    const waiting = await withWorkspaceOn(db, workspaceId, (trx) => waitingPostHas(trx, workspaceId, f.id));
    if (waiting) {
      out.waiting += 1;
      continue;
    }
    try {
      const { freedBytes } = await media.freeAsset(workspaceId, f.id);
      out.freed += 1;
      out.freedBytes += freedBytes;
    } catch (err) {
      if (!isMediaError(err)) throw err;
      // A post took it meanwhile, or the file is busy: the mark stays, the next runs free it.
      out.waiting += 1;
    }
  }
  log.info({ campaign_id: campaignId, freed: out.freed, waiting: out.waiting, shared: out.shared }, "campaign files removed by the person");
  return out;
}
