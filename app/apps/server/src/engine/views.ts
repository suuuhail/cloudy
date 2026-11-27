/**
 * Response views for the pieces / deliveries API (packages/shared api/deliveries.ts schemas).
 * Run inside the request's withWorkspace() transaction. Every query filters by `workspace_id`
 * itself: nothing in the database does it for us.
 */
import {
  allowedActions,
  displaySize,
  mediaProbeSchema,
  type Attempt,
  type CampaignRef,
  type Channel,
  type DeliverySummary,
  type Part,
  type Piece,
  type StateChange,
  type ValidationResult,
  type Variant,
  TAKE_BACK_REQUEST_CUTOFF_MS,
} from '@cloudclipp/shared';
import { validationResultSchema } from '@cloudclipp/shared';
import { campaignRefs } from '../campaigns';
import { getConnector, isKnownConnector } from '../connectors/registry';
import type { Queryable } from '../db/index';
import type { AssetRow, AttemptRow, ChannelRow, DeliveryRow, DeliveryStateChangeRow, JsonObject, PartRow, PieceRow, VariantRow } from '../db/types';
import { redactString } from '../log';

const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);

/** `campaign` is the piece's label (docs/spec/campaigns.md); callers that have not looked it up pass nothing. */
export function pieceDto(p: PieceRow, campaign: CampaignRef | null = null): Piece {
  return {
    id: p.id,
    title: p.title,
    doc: p.base_doc as Record<string, unknown>,
    text: p.base_text,
    contentVersion: p.content_version,
    source: p.source,
    authorId: p.author_id,
    campaign,
    createdAt: iso(p.created_at),
    updatedAt: iso(p.updated_at),
  };
}

export function validationList(v: unknown): ValidationResult[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x) => {
    const r = validationResultSchema.safeParse(x);
    return r.success ? [r.data] : [];
  });
}

export function variantDto(v: VariantRow): Variant {
  const o = (v.overrides ?? {}) as JsonObject;
  return {
    id: v.id,
    channelId: v.channel_id,
    overrides: typeof o.text === 'string' ? { text: o.text } : {},
    settings: v.settings as Record<string, unknown>,
    settingsSchemaVersion: v.settings_schema_version,
    validation: validationList(v.validation),
  };
}

export function assetDto(a: AssetRow) {
  const probe = mediaProbeSchema.safeParse(a.probe);
  const size = probe.success ? displaySize(probe.data) : null;
  return {
    id: a.id,
    kind: a.kind,
    mime: a.mime,
    bytes: Number(a.bytes),
    originalName: a.original_name,
    sha256: a.sha256 ?? '',
    status: a.status,
    probe: (a.probe ?? null) as Record<string, unknown> | null,
    width: size ? size.width : null,
    height: size ? size.height : null,
    durationMs: probe.success && probe.data.kind === 'video' ? Math.round(probe.data.durationSec * 1000) : null,
    contentUrl: `/api/media/${a.id}/content`,
    createdAt: iso(a.created_at),
  };
}

export function partDto(p: PartRow): Part {
  return {
    id: p.id,
    seq: p.seq,
    kind: p.kind,
    state: p.state,
    delayAfterPrevSeconds: p.delay_after_prev_seconds,
    platformId: p.platform_id,
    permalink: p.permalink,
    acceptedAt: isoOrNull(p.accepted_at),
    preparedExpiresAt: isoOrNull(p.prepared_expires_at),
  };
}

export function attemptDto(a: AttemptRow): Attempt {
  return {
    id: a.id,
    partId: a.part_id,
    attemptNo: a.attempt_no,
    outcome: a.outcome,
    errorKind: a.error_kind,
    platformCode: a.platform_code,
    message: a.message === null ? null : redactString(a.message),
    responseExcerpt: a.response_excerpt === null ? null : redactString(a.response_excerpt),
    dispatchedAt: iso(a.dispatched_at),
    deadlineAt: iso(a.deadline_at),
    resolvedAt: isoOrNull(a.resolved_at),
    platformId: a.platform_id,
    permalink: a.permalink,
  };
}

export function stateChangeDto(s: DeliveryStateChangeRow): StateChange {
  return { id: s.id, fromState: s.from_state, toState: s.to_state, reason: s.reason, actor: s.actor, at: iso(s.at) };
}

export function channelDto(c: ChannelRow, tokenExpiresAt: Date | null): Channel {
  return {
    id: c.id,
    connectorId: c.connector_id as Channel['connectorId'],
    externalId: c.external_id,
    displayName: c.display_name,
    handle: c.handle,
    avatarUrl: c.avatar_url,
    health: c.health,
    healthReason: c.health_reason,
    tokenExpiresAt: isoOrNull(tokenExpiresAt),
    quota: null,
    settings: c.settings as Record<string, unknown>,
    capabilities: c.capabilities as Record<string, unknown>,
    createdAt: iso(c.created_at),
    updatedAt: iso(c.updated_at),
  };
}

/** In flight (I7): being prepared or committed, or a part has an open attempt awaiting reconcile. */
export function isInFlight(state: DeliveryRow['state'], openAttempts: number): boolean {
  if (state === 'preparing' || state === 'publishing') return true;
  // needs_review parks its unknown attempt for a person: the user's choices stay available.
  return openAttempts > 0 && state !== 'needs_review';
}

/**
 * Whether Unschedule and Cancel may be offered for a post the platform holds for its time: they
 * take it back first (engine.md §13.3, ADR 0014). The action checks all of it again.
 */
export function canOfferTakeBack(d: Pick<DeliveryRow, 'state' | 'platform_scheduled' | 'due_at'>, connectorId: string, anyPartLive: boolean, alreadyWaiting: boolean, now: Date): boolean {
  if (d.state !== 'ready' || !d.platform_scheduled || !anyPartLive || alreadyWaiting) return false;
  if (!isKnownConnector(connectorId) || typeof getConnector(connectorId).takeBack !== 'function') return false;
  return d.due_at.getTime() - now.getTime() >= TAKE_BACK_REQUEST_CUTOFF_MS;
}

/** Summaries for a list of deliveries (a handful of queries, not one per delivery). */
export async function deliverySummaries(trx: Queryable, workspaceId: string, rows: readonly DeliveryRow[], now: Date = new Date()): Promise<DeliverySummary[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const pieceIds = [...new Set(rows.map((r) => r.piece_id))];
  const channelIds = [...new Set(rows.map((r) => r.channel_id))];
  const [channels, pieces, variants, parts, pieceAssets, takeBacks] = await Promise.all([
    trx.selectFrom('channel').select(['id', 'connector_id', 'display_name', 'handle', 'avatar_url']).where('workspace_id', '=', workspaceId).where('id', 'in', channelIds).execute(),
    trx.selectFrom('piece').select(['id', 'base_text', 'campaign_id']).where('workspace_id', '=', workspaceId).where('id', 'in', pieceIds).execute(),
    trx.selectFrom('variant').select(['piece_id', 'channel_id', 'overrides']).where('workspace_id', '=', workspaceId).where('piece_id', 'in', pieceIds).execute(),
    // Replaced parts (a failed native schedule) are history: not live, not the root.
    trx.selectFrom('part').select(['id', 'delivery_id', 'seq', 'state', 'permalink']).where('workspace_id', '=', workspaceId).where('delivery_id', 'in', ids).where('state', '<>', 'replaced').orderBy('seq').execute(),
    trx.selectFrom('piece_asset').select(['piece_id', 'asset_id', 'position']).where('workspace_id', '=', workspaceId).where('piece_id', 'in', pieceIds).orderBy('position').execute(),
    // A take-back already waiting (engine.md §13.3): its buttons stay hidden until it is done.
    trx.selectFrom('engine_timer').select(['delivery_id']).where('workspace_id', '=', workspaceId).where('delivery_id', 'in', ids).where('kind', '=', 'take_back').execute(),
  ]);
  const takingBack = new Set(takeBacks.map((t) => t.delivery_id));
  const partIds = parts.map((p) => p.id);
  const attempts = partIds.length
    ? await trx.selectFrom('attempt').select(['part_id', 'outcome']).where('workspace_id', '=', workspaceId).where('part_id', 'in', partIds).where('outcome', 'in', ['dispatching', 'unknown', 'accepted', 'reconciled_found']).execute()
    : [];
  const partDelivery = new Map(parts.map((p) => [p.id, p.delivery_id]));
  const openByDelivery = new Map<string, number>();
  const liveByDelivery = new Set<string>();
  for (const a of attempts) {
    const did = partDelivery.get(a.part_id);
    if (!did) continue;
    if (a.outcome === 'dispatching' || a.outcome === 'unknown') openByDelivery.set(did, (openByDelivery.get(did) ?? 0) + 1);
    else liveByDelivery.add(did);
  }
  for (const p of parts) if (p.state === 'live') liveByDelivery.add(p.delivery_id);
  const channelById = new Map(channels.map((c) => [c.id, c]));
  const pieceById = new Map(pieces.map((p) => [p.id, p]));
  const campaignById = await campaignRefs(trx, workspaceId, pieces.map((p) => p.campaign_id));

  return rows.flatMap((d) => {
    const ch = channelById.get(d.channel_id);
    const piece = pieceById.get(d.piece_id);
    if (!ch || !piece) return [];
    const v = variants.find((x) => x.piece_id === d.piece_id && x.channel_id === d.channel_id);
    const o = (v?.overrides ?? {}) as JsonObject;
    const text = typeof o.text === 'string' ? o.text : piece.base_text;
    const root = parts.find((p) => p.delivery_id === d.id);
    const live = liveByDelivery.has(d.id);
    const inFlight = isInFlight(d.state, openByDelivery.get(d.id) ?? 0);
    const takeBack = canOfferTakeBack(d, ch.connector_id, live, takingBack.has(d.id), now);
    const thumb = pieceAssets.find((pa) => pa.piece_id === d.piece_id);
    const snippet = [...text].slice(0, 140).join('');
    return [
      {
        id: d.id,
        pieceId: d.piece_id,
        channel: { id: ch.id, connectorId: ch.connector_id as DeliverySummary['channel']['connectorId'], displayName: ch.display_name, handle: ch.handle, avatarUrl: ch.avatar_url },
        state: d.state,
        stateReason: d.state_reason,
        occurrenceAt: iso(d.occurrence_at),
        prepareAt: iso(d.prepare_at),
        dueAt: iso(d.due_at),
        retryAt: isoOrNull(d.retry_at),
        maxLatenessMinutes: d.max_lateness_minutes,
        platformScheduled: d.platform_scheduled,
        verification: d.verification,
        contentVersion: d.content_version,
        version: d.version,
        publishedAt: isoOrNull(d.published_at),
        captionSnippet: snippet,
        thumbnailAssetId: thumb?.asset_id ?? null,
        permalink: root?.permalink ?? null,
        anyPartLive: live,
        inFlight,
        allowedActions: allowedActions(d.state, { anyPartLive: live, inFlight, takeBack }),
        campaign: (piece.campaign_id ? campaignById.get(piece.campaign_id) : undefined) ?? null,
        createdAt: iso(d.created_at),
        updatedAt: iso(d.updated_at),
      },
    ];
  });
}

export async function deliverySummary(trx: Queryable, workspaceId: string, row: DeliveryRow, now: Date = new Date()): Promise<DeliverySummary> {
  const [s] = await deliverySummaries(trx, workspaceId, [row], now);
  if (!s) throw new Error(`delivery ${row.id} has no channel or piece`);
  return s;
}

/** GET /api/pieces/:id body. */
export async function pieceDetail(trx: Queryable, workspaceId: string, pieceId: string) {
  const piece = await trx.selectFrom('piece').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', pieceId).executeTakeFirst();
  if (!piece) return null;
  const [pieceAssets, variants, deliveries] = await Promise.all([
    trx.selectFrom('piece_asset').selectAll().where('workspace_id', '=', workspaceId).where('piece_id', '=', pieceId).orderBy('position').execute(),
    trx.selectFrom('variant').selectAll().where('workspace_id', '=', workspaceId).where('piece_id', '=', pieceId).execute(),
    trx.selectFrom('delivery').selectAll().where('workspace_id', '=', workspaceId).where('piece_id', '=', pieceId).orderBy('due_at').execute(),
  ]);
  const assetIds = pieceAssets.map((pa) => pa.asset_id);
  const assets = assetIds.length ? await trx.selectFrom('asset').selectAll().where('workspace_id', '=', workspaceId).where('id', 'in', assetIds).execute() : [];
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const campaign = piece.campaign_id ? ((await campaignRefs(trx, workspaceId, [piece.campaign_id])).get(piece.campaign_id) ?? null) : null;
  return {
    piece: pieceDto(piece, campaign),
    assets: pieceAssets.flatMap((pa) => {
      const a = assetById.get(pa.asset_id);
      return a ? [{ asset: assetDto(a), position: pa.position, altText: pa.alt_text, coverMs: pa.cover_ms }] : [];
    }),
    variants: variants.map(variantDto),
    deliveries: await deliverySummaries(trx, workspaceId, deliveries),
  };
}
