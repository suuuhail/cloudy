/**
 * Campaign details (ADR 0012, docs/spec/campaigns.md "Campaign details"): a campaign's posting
 * rules, the channels it posts to, and its Active switch.
 *
 * Outside `engine/`, like the rest of the campaign code: the engine never reads any of this, and
 * nothing here changes a piece, a delivery, a part or an attempt (pieces and deliveries are only
 * read, to count each campaign's clips left to post). Active = No is read by the PC's
 * hand-off and runs only; posts already scheduled in Cloudy still go out (the owner's choice,
 * 2026-11-25).
 *
 * Every function runs inside the request's withWorkspace() transaction, and every statement names
 * the workspace in its own condition.
 */
import {
  CLOUDY_POSTED_PLATFORMS,
  campaignDetailsSchema,
  emptyCampaignDetails,
  type CampaignChannel,
  type CampaignDetailView,
  type CampaignDetails,
  type ClipsLeft,
  type ConnectorId,
  type DeliveryState,
} from '@cloudclipp/shared';
import { toJson, type Queryable, type Trx } from './db/index';
import type { CampaignRow } from './db/types';
import { submitTarget } from './submissions/rules';

const COLUMNS = ['id', 'name', 'active', 'active_changed_at', 'details', 'details_updated_at', 'auto_submit_from', 'auto_submit_dry_run', 'created_at'] as const;
type DetailRow = Pick<CampaignRow, (typeof COLUMNS)[number]>;

/**
 * The stored details as they are shown. Keys a later version added get their empty value; a
 * stored value that no longer passes the rules (they never get looser) is shown as never saved.
 */
export function readDetails(row: Pick<CampaignRow, 'details' | 'details_updated_at'>): { details: CampaignDetails; saved: boolean } {
  const raw: unknown = typeof row.details === 'string' ? JSON.parse(row.details) : row.details;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { details: emptyCampaignDetails(), saved: false };
  const parsed = campaignDetailsSchema.safeParse({ ...emptyCampaignDetails(), ...raw });
  return parsed.success ? { details: parsed.data, saved: row.details_updated_at !== null } : { details: emptyCampaignDetails(), saved: false };
}

/** The channels named by a set of campaigns, keyed by id. A channel that is gone shows as removed. */
async function channelsById(trx: Queryable, workspaceId: string, ids: readonly string[]): Promise<Map<string, CampaignChannel>> {
  const wanted = [...new Set(ids)];
  const out = new Map<string, CampaignChannel>();
  if (wanted.length === 0) return out;
  const rows = await trx
    .selectFrom('channel')
    .select(['id', 'connector_id', 'display_name', 'handle', 'avatar_url', 'deleted_at'])
    .where('workspace_id', '=', workspaceId)
    .where('id', 'in', wanted)
    .execute();
  for (const r of rows) {
    out.set(r.id, {
      id: r.id,
      connectorId: r.connector_id as ConnectorId,
      displayName: r.display_name,
      handle: r.handle,
      avatarUrl: r.avatar_url,
      removed: r.deleted_at !== null,
    });
  }
  for (const id of wanted) {
    if (!out.has(id)) out.set(id, { id, connectorId: null, displayName: 'Removed channel', handle: null, avatarUrl: null, removed: true });
  }
  return out;
}

/** States of a delivery that has not gone out yet and still may. */
export const WAITING_STATES = [
  'draft',
  'awaiting_approval',
  'changes_requested',
  'scheduled',
  'preparing',
  'ready',
  'blocked',
  'publishing',
  'retry_wait',
  'paused',
] as const satisfies readonly DeliveryState[];
/** Of those, the ones with no time to go out. */
const NO_TIME_STATES: ReadonlySet<DeliveryState> = new Set<DeliveryState>(['draft', 'changes_requested']);

/**
 * Each campaign's clips left to post: the videos of its pieces that have a delivery in a waiting
 * state. A clip is its piece's first video or picture, so a clip posted to Instagram and YouTube
 * (two pieces, one upload) counts once until both are out; a piece without media counts as one.
 */
export async function countClipsLeft(trx: Queryable, workspaceId: string, campaignIds: readonly string[]): Promise<Map<string, ClipsLeft>> {
  const out = new Map<string, ClipsLeft>(campaignIds.map((id) => [id, { total: 0, drafts: 0 }]));
  if (campaignIds.length === 0) return out;
  const rows = await trx
    .selectFrom('delivery as d')
    .innerJoin('piece as p', (j) => j.onRef('p.id', '=', 'd.piece_id').onRef('p.workspace_id', '=', 'd.workspace_id'))
    .select(['p.campaign_id', 'd.piece_id', 'd.state'])
    .where('d.workspace_id', '=', workspaceId)
    .where('p.workspace_id', '=', workspaceId)
    .where('p.campaign_id', 'in', [...campaignIds])
    .where('d.state', 'in', [...WAITING_STATES])
    .execute();
  if (rows.length === 0) return out;

  const pieceIds = [...new Set(rows.map((r) => r.piece_id))];
  const media = await trx.selectFrom('piece_asset').select(['piece_id', 'asset_id', 'position']).where('workspace_id', '=', workspaceId).where('piece_id', 'in', pieceIds).execute();
  const firstAsset = new Map<string, { assetId: string; position: number }>();
  for (const m of media) {
    const seen = firstAsset.get(m.piece_id);
    if (!seen || m.position < seen.position) firstAsset.set(m.piece_id, { assetId: m.asset_id, position: m.position });
  }

  // campaign -> clip -> whether one of its waiting posts has a time
  const clips = new Map<string, Map<string, boolean>>();
  for (const r of rows) {
    if (r.campaign_id === null) continue;
    const clip = firstAsset.get(r.piece_id)?.assetId ?? `piece:${r.piece_id}`;
    const ofCampaign = clips.get(r.campaign_id) ?? new Map<string, boolean>();
    ofCampaign.set(clip, (ofCampaign.get(clip) ?? false) || !NO_TIME_STATES.has(r.state));
    clips.set(r.campaign_id, ofCampaign);
  }
  for (const [campaignId, ofCampaign] of clips) {
    out.set(campaignId, { total: ofCampaign.size, drafts: [...ofCampaign.values()].filter((timed) => !timed).length });
  }
  return out;
}

async function views(trx: Queryable, workspaceId: string, rows: readonly DetailRow[]): Promise<CampaignDetailView[]> {
  const read = rows.map((row) => ({ row, ...readDetails(row) }));
  const channels = await channelsById(
    trx,
    workspaceId,
    read.flatMap((r) => r.details.channelIds),
  );
  const left = await countClipsLeft(
    trx,
    workspaceId,
    rows.map((r) => r.id),
  );
  return read.map(({ row, details, saved }) => ({
    id: row.id,
    name: row.name,
    active: row.active,
    activeChangedAt: row.active_changed_at ? row.active_changed_at.toISOString() : null,
    details,
    detailsUpdatedAt: saved && row.details_updated_at ? row.details_updated_at.toISOString() : null,
    channels: details.channelIds.flatMap((id) => {
      const ch = channels.get(id);
      return ch ? [ch] : [];
    }),
    clipsLeft: left.get(row.id) ?? { total: 0, drafts: 0 },
    autoSubmit: {
      on: row.auto_submit_from !== null,
      since: row.auto_submit_from ? row.auto_submit_from.toISOString() : null,
      dryRun: row.auto_submit_dry_run,
      possible: saved && submitTarget(details) !== null,
    },
    createdAt: row.created_at.toISOString(),
  }));
}

/** Every campaign in the selector with its details, by name. */
export async function listCampaignDetails(trx: Queryable, workspaceId: string): Promise<CampaignDetailView[]> {
  const rows = await trx.selectFrom('campaign').select(COLUMNS).where('workspace_id', '=', workspaceId).where('archived_at', 'is', null).orderBy('name_key').execute();
  return views(trx, workspaceId, rows);
}

/** One campaign with its details; null when there is none in the selector (unknown or removed). */
export async function getCampaignDetails(trx: Queryable, workspaceId: string, campaignId: string): Promise<CampaignDetailView | null> {
  const row = await trx
    .selectFrom('campaign')
    .select(COLUMNS)
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', campaignId)
    .where('archived_at', 'is', null)
    .executeTakeFirst();
  if (!row) return null;
  const [view] = await views(trx, workspaceId, [row]);
  return view ?? null;
}

/** Why a set of details cannot be saved, with the field it is about. */
export interface DetailsRefusal {
  code: 'campaign_not_found' | 'channel_not_found' | 'channel_not_routed' | 'one_per_platform';
  path: string;
  message: string;
}

const PLATFORM_NAMES: Readonly<Record<string, string>> = { instagram: 'Instagram', youtube: 'YouTube', linkedin: 'LinkedIn', facebook: 'Facebook', sandbox: 'Sandbox' };

/**
 * Checks the channels against the user's own workspace: each must be connected (not removed),
 * on a platform set to "Cloudy posts it", and with "one account per platform" at most one per
 * platform. Returns the channel ids without repeats, or why they cannot be saved.
 */
async function checkChannels(trx: Queryable, workspaceId: string, details: CampaignDetails): Promise<{ ok: true; channelIds: string[] } | { ok: false; refusal: DetailsRefusal }> {
  const ids = [...new Set(details.channelIds)];
  if (ids.length === 0) return { ok: true, channelIds: [] };
  const rows = await trx
    .selectFrom('channel')
    .select(['id', 'connector_id', 'display_name'])
    .where('workspace_id', '=', workspaceId)
    .where('id', 'in', ids)
    .where('deleted_at', 'is', null)
    .execute();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const perPlatform = new Map<string, number>();
  for (const [i, id] of ids.entries()) {
    const ch = byId.get(id);
    if (!ch) return { ok: false, refusal: { code: 'channel_not_found', path: `details.channelIds.${i}`, message: 'That channel is not connected (any more). Pick it again on the page.' } };
    const platform = ch.connector_id;
    const routed = (CLOUDY_POSTED_PLATFORMS as readonly string[]).includes(platform) && details.platforms[platform as (typeof CLOUDY_POSTED_PLATFORMS)[number]] === 'cloudy';
    if (!routed) {
      const name = PLATFORM_NAMES[platform] ?? platform;
      return {
        ok: false,
        refusal: { code: 'channel_not_routed', path: `details.channelIds.${i}`, message: `${ch.display_name} is a ${name} channel, but ${name} is not set to "Cloudy posts it".` },
      };
    }
    const n = (perPlatform.get(platform) ?? 0) + 1;
    perPlatform.set(platform, n);
    if (details.onePerPlatform && n > 1) {
      const name = PLATFORM_NAMES[platform] ?? platform;
      return { ok: false, refusal: { code: 'one_per_platform', path: `details.channelIds.${i}`, message: `One account per platform is on: pick one ${name} channel.` } };
    }
  }
  return { ok: true, channelIds: ids };
}

export type SaveDetailsResult = { ok: true; campaign: CampaignDetailView } | { ok: false; refusal: DetailsRefusal };

/** Replaces a campaign's details with a checked set. */
export async function saveCampaignDetails(trx: Trx, workspaceId: string, campaignId: string, details: CampaignDetails, now: Date): Promise<SaveDetailsResult> {
  const exists = await trx.selectFrom('campaign').select('id').where('workspace_id', '=', workspaceId).where('id', '=', campaignId).where('archived_at', 'is', null).executeTakeFirst();
  if (!exists) return { ok: false, refusal: { code: 'campaign_not_found', path: 'id', message: 'Campaign not found.' } };
  const channels = await checkChannels(trx, workspaceId, details);
  if (!channels.ok) return channels;
  const stored: CampaignDetails = { ...details, channelIds: channels.channelIds };
  await trx.updateTable('campaign').set({ details: toJson(stored), details_updated_at: now }).where('workspace_id', '=', workspaceId).where('id', '=', campaignId).execute();
  const view = await getCampaignDetails(trx, workspaceId, campaignId);
  if (!view) throw new Error('campaign vanished inside its own transaction');
  return { ok: true, campaign: view };
}

/** Sets the Active switch. Returns null when there is no such campaign in the selector. */
export async function setCampaignActive(trx: Trx, workspaceId: string, campaignId: string, active: boolean, now: Date): Promise<CampaignDetailView | null> {
  const row = await trx.selectFrom('campaign').select(['id', 'active']).where('workspace_id', '=', workspaceId).where('id', '=', campaignId).where('archived_at', 'is', null).executeTakeFirst();
  if (!row) return null;
  if (row.active !== active) {
    await trx.updateTable('campaign').set({ active, active_changed_at: now }).where('workspace_id', '=', workspaceId).where('id', '=', campaignId).execute();
  }
  return getCampaignDetails(trx, workspaceId, campaignId);
}

/**
 * "Submit automatically" to Content Rewards (ADR 0013). Turning it on records the moment: only
 * posts that go live from then on are submitted by themselves. Refused when the campaign's saved
 * details do not allow it. Returns null when there is no such campaign in the selector.
 */
export async function setCampaignAutoSubmit(
  trx: Trx,
  workspaceId: string,
  campaignId: string,
  want: { on: boolean; dryRun: boolean },
  now: Date,
): Promise<CampaignDetailView | 'not_submittable' | null> {
  const row = await trx
    .selectFrom('campaign')
    .select(['id', 'details', 'details_updated_at', 'auto_submit_from'])
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', campaignId)
    .where('archived_at', 'is', null)
    .executeTakeFirst();
  if (!row) return null;
  const { details, saved } = readDetails(row);
  if (want.on && !(saved && submitTarget(details))) return 'not_submittable';
  const from = want.on ? (row.auto_submit_from ?? now) : null;
  await trx.updateTable('campaign').set({ auto_submit_from: from, auto_submit_dry_run: want.dryRun }).where('workspace_id', '=', workspaceId).where('id', '=', campaignId).execute();
  return getCampaignDetails(trx, workspaceId, campaignId);
}
