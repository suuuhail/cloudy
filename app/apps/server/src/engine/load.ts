/**
 * Loads everything the engine needs about one delivery (every query filters by the delivery's
 * workspace, which the caller supplies) and turns parts into connector `PartInput`s.
 *
 * Part text is derived, not stored: the root part uses the channel override or the piece text;
 * thread replies and the first comment come from the variant settings (`thread[]`, `firstComment`)
 * when the connector declares the `threads` / `firstComment` capabilities. Edits are locked while a
 * part is in flight (I7), so the derived text cannot change under a commit.
 */
import { mediaProbeSchema, type DeliveryState, type MediaProbe, type PlatformData } from '@cloudclipp/shared';
import type { Connector, PartInput, PartMedia } from '../connectors/sdk';
import type { AttemptRow, ChannelRow, DeliveryRow, JsonObject, JsonValue, PartRow, PieceRow, VariantRow } from '../db/types';
import { connectorFor, type EngineCore } from './core';
import type { EQueryable } from './db';

export interface PartBundle {
  row: PartRow;
  attempts: AttemptRow[];
  media: PartMedia[];
  /** Set when a media item cannot be used (missing asset, not ready, unreadable probe). */
  mediaProblem: string | null;
  text: string;
}

export interface DeliveryBundle {
  delivery: DeliveryRow;
  channel: ChannelRow;
  piece: PieceRow;
  variant: VariantRow | null;
  connector: Connector;
  /** Settings parsed with the connector's schema (undefined when invalid; see settingsError). */
  settings: unknown;
  settingsError: string | null;
  postTypeId: string;
  parts: PartBundle[];
}

export function isLiveAttempt(a: Pick<AttemptRow, 'outcome'>): boolean {
  return a.outcome === 'accepted' || a.outcome === 'reconciled_found';
}
export function isOpenAttempt(a: Pick<AttemptRow, 'outcome'>): boolean {
  return a.outcome === 'dispatching' || a.outcome === 'unknown';
}
export function partIsLive(p: PartBundle): boolean {
  return p.row.state === 'live' || p.attempts.some(isLiveAttempt);
}
export function bundleAnyPartLive(b: DeliveryBundle): boolean {
  return b.parts.some(partIsLive);
}
export function openAttemptOf(p: PartBundle): AttemptRow | undefined {
  return p.attempts.find(isOpenAttempt);
}
export function bundleInFlight(b: DeliveryBundle): boolean {
  return b.parts.some((p) => openAttemptOf(p) !== undefined);
}

function asObject(v: JsonValue | null | undefined): JsonObject {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as JsonObject) : {};
}

/** Post type: `settings.postType` when the manifest lists it, else the first post type. */
export function postTypeFor(manifest: PlatformData, settings: unknown): string {
  const raw = settings && typeof settings === 'object' ? (settings as Record<string, unknown>).postType : undefined;
  if (typeof raw === 'string' && manifest.postTypes.some((t) => t.id === raw)) return raw;
  return manifest.postTypes[0]?.id ?? 'post';
}

export interface DerivedPart {
  kind: 'root' | 'reply' | 'comment';
  text: string;
  delayAfterPrevSeconds: number;
}

/** The parts a delivery has, from the connector capabilities and the variant settings. */
export function derivePartPlan(manifest: PlatformData, rootText: string, settings: unknown): DerivedPart[] {
  const s = settings && typeof settings === 'object' ? (settings as Record<string, unknown>) : {};
  const parts: DerivedPart[] = [{ kind: 'root', text: rootText, delayAfterPrevSeconds: 0 }];
  if (manifest.capabilities.threads && Array.isArray(s.thread)) {
    for (const item of s.thread as unknown[]) {
      if (item && typeof item === 'object') {
        const it = item as Record<string, unknown>;
        const text = typeof it.text === 'string' ? it.text : '';
        const delay = typeof it.delayAfterPrevSeconds === 'number' && it.delayAfterPrevSeconds >= 0 ? Math.floor(it.delayAfterPrevSeconds) : 0;
        parts.push({ kind: 'reply', text, delayAfterPrevSeconds: delay });
      }
    }
  }
  if (manifest.capabilities.firstComment && typeof s.firstComment === 'string' && s.firstComment.trim() !== '') {
    parts.push({ kind: 'comment', text: s.firstComment, delayAfterPrevSeconds: 0 });
  }
  return parts;
}

export function rootTextOf(piece: Pick<PieceRow, 'base_text'>, variant: Pick<VariantRow, 'overrides'> | null): string {
  const o = asObject(variant?.overrides as JsonValue | undefined);
  return typeof o.text === 'string' ? o.text : piece.base_text;
}

export function parseSettings(connector: Connector, raw: unknown): { settings: unknown; error: string | null } {
  const r = connector.manifest.settingsSchema.safeParse(raw ?? {});
  if (r.success) return { settings: r.data, error: null };
  return { settings: undefined, error: r.error.issues.map((i) => `${i.path.join('.') || '(settings)'}: ${i.message}`).join('; ') };
}

/** Loads the delivery and everything around it. Null when it does not exist in this workspace. */
export async function loadBundle(core: EngineCore, workspaceId: string, deliveryId: string, db: EQueryable = core.db): Promise<DeliveryBundle | null> {
  const delivery = await db.selectFrom('delivery').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', deliveryId).executeTakeFirst();
  if (!delivery) return null;
  const ws = delivery.workspace_id;
  const [channel, piece, variant, partRows] = await Promise.all([
    db.selectFrom('channel').selectAll().where('workspace_id', '=', ws).where('id', '=', delivery.channel_id).executeTakeFirst(),
    db.selectFrom('piece').selectAll().where('workspace_id', '=', ws).where('id', '=', delivery.piece_id).executeTakeFirst(),
    db
      .selectFrom('variant')
      .selectAll()
      .where('workspace_id', '=', ws)
      .where('piece_id', '=', delivery.piece_id)
      .where('channel_id', '=', delivery.channel_id)
      .executeTakeFirst(),
    // Replaced parts (a native schedule the platform never published, superseded by a new part at the
    // person's request) are history only: the engine never looks at them again.
    db.selectFrom('part').selectAll().where('workspace_id', '=', ws).where('delivery_id', '=', delivery.id).where('state', '<>', 'replaced').orderBy('seq').execute(),
  ]);
  if (!channel || !piece) return null;
  const connector = connectorFor(core, channel.connector_id);
  const { settings, error } = parseSettings(connector, variant?.settings ?? {});
  const postTypeId = postTypeFor(connector.manifest, settings ?? variant?.settings);

  const partIds = partRows.map((p) => p.id);
  const [attempts, partAssets, pieceAssets] = await Promise.all([
    partIds.length
      ? db.selectFrom('attempt').selectAll().where('workspace_id', '=', ws).where('part_id', 'in', partIds).orderBy('part_id').orderBy('attempt_no').execute()
      : Promise.resolve([] as AttemptRow[]),
    partIds.length
      ? db.selectFrom('part_asset').selectAll().where('workspace_id', '=', ws).where('part_id', 'in', partIds).orderBy('position').execute()
      : Promise.resolve([]),
    db.selectFrom('piece_asset').selectAll().where('workspace_id', '=', ws).where('piece_id', '=', piece.id).execute(),
  ]);
  const assetIds = [...new Set(partAssets.map((pa) => pa.asset_id))];
  const [assets, renditions] = await Promise.all([
    assetIds.length ? db.selectFrom('asset').selectAll().where('workspace_id', '=', ws).where('id', 'in', assetIds).execute() : Promise.resolve([]),
    assetIds.length
      ? db.selectFrom('rendition').selectAll().where('workspace_id', '=', ws).where('asset_id', 'in', assetIds).execute()
      : Promise.resolve([]),
  ]);
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const pieceAssetByAsset = new Map(pieceAssets.map((pa) => [pa.asset_id, pa]));
  const rules = connector.manifest.mediaRules[postTypeId] ?? {};
  const fixProfiles = new Set([rules.image?.fixProfile, rules.video?.fixProfile].filter((p): p is string => typeof p === 'string'));

  const plan = derivePartPlan(connector.manifest, rootTextOf(piece, variant ?? null), settings ?? variant?.settings);
  let replyIndex = 0;
  const parts: PartBundle[] = partRows.map((row) => {
    let text = '';
    if (row.kind === 'root') text = plan[0]?.text ?? '';
    else if (row.kind === 'reply') {
      const replies = plan.filter((p) => p.kind === 'reply');
      text = replies[replyIndex]?.text ?? '';
      replyIndex++;
    } else {
      text = plan.find((p) => p.kind === 'comment')?.text ?? '';
    }
    const media: PartMedia[] = [];
    let mediaProblem: string | null = null;
    for (const pa of partAssets.filter((x) => x.part_id === row.id)) {
      const asset = assetById.get(pa.asset_id);
      if (!asset) {
        mediaProblem = 'A media file of this post no longer exists.';
        continue;
      }
      if (asset.status !== 'ready') {
        mediaProblem = `Media ${asset.original_name ?? asset.id} is not ready (${asset.status}).`;
        continue;
      }
      let rendition = pa.rendition_id ? renditions.find((r) => r.id === pa.rendition_id) : undefined;
      if (!rendition) rendition = renditions.find((r) => r.asset_id === asset.id && r.status === 'ready' && fixProfiles.has(r.profile));
      const probeRaw = rendition?.status === 'ready' ? (rendition.probe ?? asset.probe) : asset.probe;
      const probe = mediaProbeSchema.safeParse(probeRaw);
      if (!probe.success) {
        mediaProblem = `Media ${asset.original_name ?? asset.id} has no usable probe data.`;
        continue;
      }
      const pieceAsset = pieceAssetByAsset.get(asset.id);
      const useRendition = rendition?.status === 'ready';
      media.push({
        assetId: asset.id,
        renditionId: useRendition && rendition ? rendition.id : null,
        kind: asset.kind,
        mime: useRendition && rendition?.mime ? rendition.mime : asset.mime,
        bytes: Number(useRendition && rendition?.bytes != null ? rendition.bytes : asset.bytes),
        probe: probe.data as MediaProbe,
        altText: pieceAsset?.alt_text ?? null,
        coverMs: pieceAsset?.cover_ms ?? null,
      });
    }
    return { row, attempts: attempts.filter((a) => a.part_id === row.id), media, mediaProblem, text };
  });

  return { delivery, channel, piece, variant: variant ?? null, connector, settings, settingsError: error, postTypeId, parts };
}

/** The connector's view of a part. */
export function partInput(b: DeliveryBundle, p: PartBundle): PartInput {
  const prev = b.parts.filter((x) => x.row.seq < p.row.seq).at(-1);
  return {
    id: p.row.id,
    deliveryId: b.delivery.id,
    seq: p.row.seq,
    kind: p.row.kind,
    text: p.text,
    postTypeId: b.postTypeId,
    media: p.media,
    parentPlatformId: prev ? (prev.row.platform_id ?? prev.attempts.find(isLiveAttempt)?.platform_id ?? null) : null,
    dueAt: b.delivery.due_at,
  };
}

export function mediaBytes(p: PartBundle): number {
  return p.media.reduce((s, m) => s + m.bytes, 0);
}

export const SETTLED: readonly DeliveryState[] = ['published', 'failed', 'missed', 'cancelled', 'needs_review', 'partially_published'];
