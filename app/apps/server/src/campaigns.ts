/**
 * Campaigns (docs/spec/campaigns.md): owner-managed names that label a piece.
 *
 * This module is deliberately outside `engine/`: a campaign is a label only. Nothing here touches
 * a delivery, a part, an attempt or `content_version`, and the engine never reads `campaign_id`.
 *
 * Every function runs inside the request's withWorkspace() transaction. Nothing in the database
 * limits a query to the caller's workspace: the workspace_id condition in every statement here is
 * what does.
 */
import { randomUUID } from 'node:crypto';
import { CAMPAIGN_LIMIT, campaignNameKey, cleanCampaignName, type Campaign, type CampaignRef } from '@cloudclipp/shared';
import { isDuplicateKey } from './db/errors';
import type { Queryable, Trx } from './db/index';
import type { CampaignRow } from './db/types';

function campaignDto(row: Pick<CampaignRow, 'id' | 'name' | 'created_at'>): Campaign {
  return { id: row.id, name: row.name, createdAt: row.created_at.toISOString() };
}

function refDto(row: Pick<CampaignRow, 'id' | 'name' | 'archived_at'>): CampaignRef {
  return { id: row.id, name: row.name, removed: row.archived_at !== null };
}

/** The campaigns the owner can choose from, by name. */
export async function listCampaigns(trx: Queryable, workspaceId: string): Promise<Campaign[]> {
  const rows = await trx
    .selectFrom('campaign')
    .select(['id', 'name', 'created_at'])
    .where('workspace_id', '=', workspaceId)
    .where('archived_at', 'is', null)
    .orderBy('name_key')
    .execute();
  return rows.map(campaignDto);
}

export type AddCampaignResult = { ok: true; campaign: Campaign } | { ok: false; reason: 'exists' | 'limit' };

/**
 * Adds a name to the list. A name that was removed earlier comes back as the same campaign (with
 * the new spelling), so posts that still carry it show it as current again.
 */
export async function addCampaign(trx: Trx, workspaceId: string, rawName: string): Promise<AddCampaignResult> {
  const name = cleanCampaignName(rawName);
  const key = campaignNameKey(name);
  const existing = await trx.selectFrom('campaign').select(['id', 'archived_at']).where('workspace_id', '=', workspaceId).where('name_key', '=', key).executeTakeFirst();
  if (existing && existing.archived_at === null) return { ok: false, reason: 'exists' };

  const active = await trx
    .selectFrom('campaign')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .where('workspace_id', '=', workspaceId)
    .where('archived_at', 'is', null)
    .executeTakeFirst();
  if (Number(active?.n ?? 0) >= CAMPAIGN_LIMIT) return { ok: false, reason: 'limit' };

  if (existing) {
    // No UPDATE … RETURNING on MariaDB: update, then read the row back in the same transaction.
    await trx.updateTable('campaign').set({ archived_at: null, name }).where('workspace_id', '=', workspaceId).where('id', '=', existing.id).execute();
    const row = await trx.selectFrom('campaign').select(['id', 'name', 'created_at']).where('workspace_id', '=', workspaceId).where('id', '=', existing.id).executeTakeFirstOrThrow();
    return { ok: true, campaign: campaignDto(row) };
  }
  // Two requests adding the same name at once: the unique key (workspace_id, name_key) lets one
  // through and refuses the other with a duplicate-key error, which undoes only this insert.
  try {
    const row = await trx
      .insertInto('campaign')
      .values({ id: randomUUID(), workspace_id: workspaceId, name, name_key: key })
      .returning(['id', 'name', 'created_at'])
      .executeTakeFirstOrThrow();
    return { ok: true, campaign: campaignDto(row) };
  } catch (err) {
    if (isDuplicateKey(err)) return { ok: false, reason: 'exists' };
    throw err;
  }
}

/**
 * Removes a campaign from the selector. If pieces still carry it, the row is kept (archived) so
 * they keep their label; otherwise it is deleted. Returns false when there is no such campaign.
 */
export async function removeCampaign(trx: Trx, workspaceId: string, campaignId: string, now: Date): Promise<boolean> {
  const row = await trx.selectFrom('campaign').select(['id', 'archived_at']).where('workspace_id', '=', workspaceId).where('id', '=', campaignId).executeTakeFirst();
  if (!row) return false;
  const used = await trx.selectFrom('piece').select('id').where('workspace_id', '=', workspaceId).where('campaign_id', '=', campaignId).limit(1).executeTakeFirst();
  if (used) {
    if (row.archived_at === null) await trx.updateTable('campaign').set({ archived_at: now }).where('workspace_id', '=', workspaceId).where('id', '=', campaignId).execute();
  } else {
    await trx.deleteFrom('campaign').where('workspace_id', '=', workspaceId).where('id', '=', campaignId).execute();
  }
  return true;
}

/** The labels for a set of campaign ids (removed ones included), keyed by id. */
export async function campaignRefs(trx: Queryable, workspaceId: string, ids: readonly (string | null)[]): Promise<Map<string, CampaignRef>> {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (!wanted.length) return new Map();
  const rows = await trx.selectFrom('campaign').select(['id', 'name', 'archived_at']).where('workspace_id', '=', workspaceId).where('id', 'in', wanted).execute();
  return new Map(rows.map((r) => [r.id, refDto(r)]));
}

export type AssignCampaignResult = { ok: true; campaign: CampaignRef | null } | { ok: false; reason: 'piece_not_found' | 'campaign_not_found' | 'campaign_removed' };

/**
 * Sets (or clears, with null) the campaign of a piece. Label only: it updates one column of the
 * piece row and nothing else. A removed campaign can stay on a piece that already has it, but
 * cannot be newly chosen.
 */
export async function assignCampaign(trx: Trx, workspaceId: string, pieceId: string, campaignId: string | null): Promise<AssignCampaignResult> {
  const piece = await trx.selectFrom('piece').select(['id', 'campaign_id']).where('workspace_id', '=', workspaceId).where('id', '=', pieceId).executeTakeFirst();
  if (!piece) return { ok: false, reason: 'piece_not_found' };

  let campaign: CampaignRef | null = null;
  if (campaignId !== null) {
    campaign = (await campaignRefs(trx, workspaceId, [campaignId])).get(campaignId) ?? null;
    if (!campaign) return { ok: false, reason: 'campaign_not_found' };
    if (campaign.removed && piece.campaign_id !== campaignId) return { ok: false, reason: 'campaign_removed' };
  }
  if (piece.campaign_id !== campaignId) {
    await trx.updateTable('piece').set({ campaign_id: campaignId }).where('workspace_id', '=', workspaceId).where('id', '=', pieceId).execute();
  }
  return { ok: true, campaign };
}
