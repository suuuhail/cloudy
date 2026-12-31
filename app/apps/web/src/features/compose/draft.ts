/**
 * The composer's draft model: what is typed, picked and uploaded, kept in one serialisable object
 * so it can autosave to local storage every 2 s and be restored on reopen (ui.md §3.3).
 */
import { PLATFORMS, type Channel, type ConnectorId, type CreatePieceBody, type PatchPieceBody, type PieceDetailResponse, type PostTypeDef, type Schedule } from '@cloudclipp/shared';
import { EMPTY_DOC, isDoc, type DocJson } from '../../lib/doc';
import { fromZoneInputs, toZoneInputs } from '../../lib/time';
import { cleanSettings, defaultSettings } from './schema-form';

export interface TargetDraft {
  overrideOn: boolean;
  overrideText: string;
  settings: Record<string, unknown>;
  /** The owner chose the post type by hand: stop suggesting one from the media. */
  postTypeTouched?: boolean;
}

export type ScheduleMode = 'now' | 'at';

export interface ComposeDraft {
  v: 1;
  title: string;
  doc: DocJson;
  text: string;
  channelIds: string[];
  targets: Record<string, TargetDraft>;
  assetIds: string[];
  schedule: { mode: ScheduleMode; date: string; time: string };
  /** Campaign label (docs/spec/campaigns.md); null is "None". Never changes what is published. */
  campaignId: string | null;
}

export interface AssetBrief {
  id: string;
  kind: 'image' | 'video';
  bytes: number;
}

/** A schedule default: the next quarter hour at least 30 minutes from now, in the zone. */
export function defaultScheduleInputs(tz: string, now = Date.now()): { date: string; time: string } {
  const q = 15 * 60_000;
  return toZoneInputs(new Date(Math.ceil((now + 30 * 60_000) / q) * q), tz);
}

export function emptyDraft(tz: string, mode: ScheduleMode = 'at'): ComposeDraft {
  return { v: 1, title: '', doc: EMPTY_DOC, text: '', channelIds: [], targets: {}, assetIds: [], schedule: { mode, ...defaultScheduleInputs(tz) }, campaignId: null };
}

// ------------------------------------------------------------------ post types (data-driven)

/** Whether the connector's settings carry a post type choice (e.g. image / carousel / reel). */
export function hasPostTypeSetting(id: ConnectorId): boolean {
  const shape = (PLATFORMS[id].settingsSchema as unknown as { shape?: Record<string, unknown> }).shape;
  return Boolean(shape && 'postType' in shape);
}

export function postTypeOf(id: ConnectorId, settings: Record<string, unknown>): PostTypeDef {
  const types = PLATFORMS[id].postTypes as readonly PostTypeDef[];
  const chosen = typeof settings.postType === 'string' ? types.find((t) => t.id === settings.postType) : undefined;
  return chosen ?? (types[0] as PostTypeDef);
}

/** First post type whose media constraints accept the media (e.g. 1 video → reel). */
export function suggestPostType(id: ConnectorId, media: readonly AssetBrief[]): string | undefined {
  const types = PLATFORMS[id].postTypes as readonly PostTypeDef[];
  const fit = types.find((t) => media.length >= t.media.min && media.length <= t.media.max && media.every((m) => t.media.kinds.includes(m.kind)));
  return fit?.id;
}

/** Media problems for a post type: count and kinds. */
export function mediaFitProblems(pt: PostTypeDef, media: readonly AssetBrief[], platformName: string): string[] {
  const out: string[] = [];
  const { min, max, kinds } = pt.media;
  if (media.length < min) out.push(`${platformName} ${pt.label} needs ${min === max ? min : `at least ${min}`} ${min === 1 ? 'media item' : 'media items'}.`);
  if (media.length > max) out.push(`${platformName} ${pt.label} takes at most ${max} ${max === 1 ? 'media item' : 'media items'}.`);
  const wrong = media.filter((m) => !kinds.includes(m.kind));
  if (wrong.length && kinds.length) out.push(`${platformName} ${pt.label} takes ${kinds.join(' or ')} only.`);
  return out;
}

/** New target for a channel: schema defaults plus a suggested post type. */
export function newTarget(channel: Pick<Channel, 'connectorId'>, media: readonly AssetBrief[]): TargetDraft {
  const settings = defaultSettings(channel.connectorId);
  if (hasPostTypeSetting(channel.connectorId)) {
    const s = suggestPostType(channel.connectorId, media);
    if (s) settings.postType = s;
  }
  return { overrideOn: false, overrideText: '', settings };
}

/** Text a channel publishes: its override, or the shared text. */
export function effectiveText(d: Pick<ComposeDraft, 'text'>, t: TargetDraft | undefined): string {
  return t?.overrideOn ? t.overrideText : d.text;
}

// ------------------------------------------------------------------ request bodies

export function scheduleFor(d: ComposeDraft, tz: string, mode: 'launch' | 'draft'): Schedule | null {
  const at = d.schedule.mode === 'at' ? fromZoneInputs(d.schedule.date, d.schedule.time, tz) : null;
  if (mode === 'draft') return at ? { mode: 'draft', at: at.toISOString() } : { mode: 'draft' };
  if (d.schedule.mode === 'now') return { mode: 'now' };
  return at ? { mode: 'at', at: at.toISOString() } : null;
}

function targetsOf(d: ComposeDraft) {
  return d.channelIds.map((channelId) => {
    const t = d.targets[channelId];
    return { channelId, overrides: t?.overrideOn ? { text: t.overrideText } : {}, settings: cleanSettings(t?.settings ?? {}) };
  });
}

export function toCreateBody(d: ComposeDraft, schedule: Schedule): CreatePieceBody {
  return {
    ...(d.title.trim() ? { title: d.title.trim() } : {}),
    doc: d.doc as unknown as Record<string, unknown>,
    text: d.text,
    assets: d.assetIds.map((assetId) => ({ assetId })),
    targets: targetsOf(d),
    schedule,
    ...(d.campaignId ? { campaignId: d.campaignId } : {}),
  };
}

export function toPatchBody(d: ComposeDraft, schedule: Schedule, expectedContentVersion: number): PatchPieceBody {
  return {
    expectedContentVersion,
    title: d.title.trim() || null,
    doc: d.doc as unknown as Record<string, unknown>,
    text: d.text,
    assets: d.assetIds.map((assetId) => ({ assetId })),
    targets: targetsOf(d),
    schedule,
    campaignId: d.campaignId,
  };
}

/** Draft from an existing piece (Compose ?pieceId=). `mode`: when the piece has no time of its own. */
export function draftFromPiece(p: PieceDetailResponse, tz: string, now = Date.now(), mode: ScheduleMode = 'at'): ComposeDraft {
  const doc = isDoc(p.piece.doc) ? p.piece.doc : EMPTY_DOC;
  const targets: Record<string, TargetDraft> = {};
  for (const v of p.variants) {
    targets[v.channelId] = { overrideOn: v.overrides.text !== undefined, overrideText: v.overrides.text ?? '', settings: { ...v.settings }, postTypeTouched: true };
  }
  const due = p.deliveries.map((d) => d.dueAt).sort()[0];
  const future = due !== undefined && new Date(due).getTime() > now;
  return {
    v: 1,
    title: p.piece.title ?? '',
    doc,
    text: p.piece.text,
    channelIds: p.variants.map((v) => v.channelId),
    targets,
    assetIds: p.assets.slice().sort((a, b) => a.position - b.position).map((a) => a.asset.id),
    schedule: future && due ? { mode: 'at', ...toZoneInputs(due, tz) } : { mode, ...defaultScheduleInputs(tz, now) },
    campaignId: p.piece.campaign?.id ?? null,
  };
}

// ------------------------------------------------------------------ local autosave

const PREFIX = 'cc.compose.v1:';
/** A guest's drafts (ADR 0023) stay apart from those of the browser's own user. */
const GUEST_PREFIX = 'cc.guest-compose.v1:';

export function draftStorageKey(pieceId: string | undefined, guest = false): string {
  return `${guest ? GUEST_PREFIX : PREFIX}${pieceId ?? 'new'}`;
}

export interface StoredDraft {
  savedAt: number;
  draft: ComposeDraft;
}

function isStoredDraft(v: unknown): v is StoredDraft {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as { savedAt?: unknown; draft?: { v?: unknown; channelIds?: unknown; targets?: unknown; assetIds?: unknown; schedule?: unknown; doc?: unknown; text?: unknown } };
  const d = o.draft;
  return typeof o.savedAt === 'number' && !!d && d.v === 1 && Array.isArray(d.channelIds) && Array.isArray(d.assetIds) && typeof d.targets === 'object' && typeof d.schedule === 'object' && typeof d.text === 'string' && isDoc(d.doc);
}

export function loadStoredDraft(key: string): StoredDraft | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const v: unknown = JSON.parse(raw);
    if (!isStoredDraft(v)) return null;
    // Drafts saved before campaigns existed have no campaign: that means "None".
    const campaignId: unknown = (v.draft as { campaignId?: unknown }).campaignId;
    return { ...v, draft: { ...v.draft, campaignId: typeof campaignId === 'string' ? campaignId : null } };
  } catch {
    return null;
  }
}

/** Removes every saved compose draft from this browser (sign-out), or only a guest's (the end of a demo). */
export function clearStoredDrafts(guest = false): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key?.startsWith(guest ? GUEST_PREFIX : PREFIX)) keys.push(key);
    }
    for (const key of keys) window.localStorage.removeItem(key);
  } catch {
    // Storage is unavailable (private mode): there is nothing saved to remove.
  }
}

export function saveStoredDraft(key: string, draft: ComposeDraft, now = Date.now()): boolean {
  try {
    window.localStorage.setItem(key, JSON.stringify({ savedAt: now, draft } satisfies StoredDraft));
    return true;
  } catch {
    return false;
  }
}

export function clearStoredDraft(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // storage unavailable
  }
}

/** True when the draft has anything worth restoring. */
export function isMeaningful(d: ComposeDraft): boolean {
  return d.text.trim().length > 0 || d.assetIds.length > 0 || d.channelIds.length > 0 || d.title.trim().length > 0;
}
