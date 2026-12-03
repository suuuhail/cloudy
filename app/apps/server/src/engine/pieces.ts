/**
 * Piece services behind POST /api/pieces and PATCH /api/pieces/:id (first-run.md §8; engine.md
 * §13.1 edits, I7 edit lock). They run inside the request's withWorkspace() transaction, filter
 * every query by the workspace themselves, and change delivery states only through the guarded
 * `transition()`.
 *
 * Validation per target: the connector's settings schema, post-type media counts and kinds, the
 * connector's pure `validate()` for every part, and the media service's per-channel media rules.
 * A blocking result refuses scheduling ("now" / "at"); drafts may be saved with problems.
 */
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import {
  canTransition,
  EDITABLE_STATES,
  mediaProbeSchema,
  worstValidationStatus,
  type createPieceBodySchema,
  type patchPieceBodySchema,
  type MediaProbe,
  type ValidationResult,
} from '@cloudclipp/shared';
import { isKnownConnector, listConnectors } from '../connectors/registry';
import { NotImplementedError, type AssetProbeInput, type Connector, type PartInput } from '../connectors/sdk';
import { JSON_MAX_NESTING, jsonNesting, toJson, type Trx } from '../db/index';
import type { AssetRow, ChannelRow, DeliveryRow, JsonObject } from '../db/types';
import { usesNativeSchedule } from './connector-extras';
import { connectorFor, type EngineCore } from './core';
import { edb, type ETrx } from './db';
import { derivePartPlan, parseSettings, postTypeFor, type DerivedPart } from './load';
import { schedulePrecheck } from './precheck';
import { wake } from './progress';
import { ServiceError, publishingInProgress, type FieldError } from './service';
import { clearTimer, setTimer } from './timers';
import { recordSameState, transition } from './transition';
import { pieceDto } from './views';

export type CreatePieceInput = z.output<typeof createPieceBodySchema>;
export type PatchPieceInput = z.output<typeof patchPieceBodySchema>;
type ScheduleInput = CreatePieceInput['schedule'];
type TargetInput = CreatePieceInput['targets'][number];
type AssetInput = CreatePieceInput['assets'][number];

export interface TargetResult {
  channelId: string;
  ok: boolean;
  deliveryId: string | null;
  variantId: string | null;
  validation: ValidationResult[];
}

interface TargetPlan {
  input: TargetInput;
  channel: ChannelRow;
  connector: Connector;
  settings: unknown;
  storedSettings: Record<string, unknown>;
  postTypeId: string;
  parts: DerivedPart[];
  validation: ValidationResult[];
  blocking: boolean;
}

const PAST_TOLERANCE_MS = 60_000;

/**
 * A JSON column on MariaDB takes at most JSON_MAX_NESTING nested objects / arrays. A document
 * nested deeper is refused here with a plain 422, before anything is written.
 */
function assertDocStorable(doc: unknown): void {
  if (jsonNesting(doc) > JSON_MAX_NESTING) {
    throw new ServiceError(422, 'doc_too_deep', 'Invalid request', `The post document is nested too deeply (at most ${JSON_MAX_NESTING} levels).`, {
      fieldErrors: [{ path: 'doc', message: `Nest at most ${JSON_MAX_NESTING} levels.` }],
    });
  }
}

function dueFor(schedule: ScheduleInput, now: Date): Date {
  if (schedule.mode === 'now') return now;
  if (schedule.mode === 'at') {
    const at = new Date(schedule.at);
    if (at.getTime() < now.getTime() - PAST_TOLERANCE_MS) {
      throw new ServiceError(400, 'schedule_in_past', 'Invalid schedule', 'The scheduled time is in the past.', { fieldErrors: [{ path: 'schedule.at', message: 'Pick a time in the future.' }] });
    }
    return at.getTime() < now.getTime() ? now : at;
  }
  return schedule.at ? new Date(schedule.at) : now;
}

async function loadAssets(trx: Trx, workspaceId: string, inputs: readonly AssetInput[]): Promise<AssetRow[]> {
  if (!inputs.length) return [];
  const ids = inputs.map((a) => a.assetId);
  if (new Set(ids).size !== ids.length) throw new ServiceError(400, 'duplicate_asset', 'Invalid request', 'The same media item is attached twice.', { fieldErrors: [{ path: 'assets', message: 'Each media item may be attached once.' }] });
  const rows = await trx.selectFrom('asset').selectAll().where('workspace_id', '=', workspaceId).where('id', 'in', ids).execute();
  const errors: FieldError[] = [];
  const ordered: AssetRow[] = [];
  ids.forEach((id, i) => {
    const row = rows.find((r) => r.id === id);
    if (!row) errors.push({ path: `assets.${i}.assetId`, message: 'This media item does not exist.' });
    else if (row.status !== 'ready') errors.push({ path: `assets.${i}.assetId`, message: `This media item is not ready (${row.status}).` });
    // ADR 0018: a freed file's bytes are gone; a post can never be given it.
    else if (row.freed_at) errors.push({ path: `assets.${i}.assetId`, message: 'This file was removed from the server. Upload it again.' });
    else ordered.push(row);
  });
  if (errors.length) throw new ServiceError(400, 'invalid_assets', 'Invalid request', 'Some media items cannot be used.', { fieldErrors: errors });
  return ordered;
}

async function loadChannels(trx: Trx, core: EngineCore, workspaceId: string, targets: readonly TargetInput[]): Promise<Map<string, ChannelRow>> {
  const ids = targets.map((t) => t.channelId);
  if (new Set(ids).size !== ids.length) throw new ServiceError(400, 'duplicate_target', 'Invalid request', 'A channel is targeted twice.', { fieldErrors: [{ path: 'targets', message: 'Each channel may be targeted once.' }] });
  const rows = await trx.selectFrom('channel').selectAll().where('workspace_id', '=', workspaceId).where('id', 'in', ids).where('deleted_at', 'is', null).execute();
  const enabled = new Set<string>(listConnectors({ sandboxEnabled: core.deps.config.ENABLE_SANDBOX }).map((c) => c.manifest.id));
  const errors: FieldError[] = [];
  ids.forEach((id, i) => {
    const row = rows.find((r) => r.id === id);
    if (!row) errors.push({ path: `targets.${i}.channelId`, message: 'This channel does not exist.' });
    else if (isKnownConnector(row.connector_id) && !enabled.has(row.connector_id)) {
      errors.push({ path: `targets.${i}.channelId`, message: 'This platform is disabled on this install.' });
    }
  });
  if (errors.length) throw new ServiceError(400, 'invalid_targets', 'Invalid request', 'Some channels cannot be used.', { fieldErrors: errors });
  return new Map(rows.map((r) => [r.id, r]));
}

function assetProbes(assets: readonly AssetRow[]): { probes: AssetProbeInput[]; problems: ValidationResult[] } {
  const probes: AssetProbeInput[] = [];
  const problems: ValidationResult[] = [];
  for (const a of assets) {
    const p = mediaProbeSchema.safeParse(a.probe);
    if (!p.success) {
      problems.push({ status: 'blocking', rule: 'media.probe', message: `${a.original_name ?? 'A media item'} has no usable probe data.`, assetId: a.id });
      continue;
    }
    probes.push({ assetId: a.id, kind: a.kind, mime: a.mime, bytes: Number(a.bytes), probe: p.data as MediaProbe });
  }
  return { probes, problems };
}

function dedupe(results: readonly ValidationResult[]): ValidationResult[] {
  const seen = new Set<string>();
  return results.filter((r) => {
    const k = `${r.status}|${r.rule}|${r.assetId ?? ''}|${r.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Validates every target (server-side pre-flight). */
async function planTargets(core: EngineCore, trx: Trx, workspaceId: string, text: string, assets: readonly AssetRow[], assetInputs: readonly AssetInput[], targets: readonly TargetInput[], dueAt: Date): Promise<TargetPlan[]> {
  const channels = await loadChannels(trx, core, workspaceId, targets);
  const { probes, problems } = assetProbes(assets);
  const plans: TargetPlan[] = [];
  for (const t of targets) {
    const channel = channels.get(t.channelId) as ChannelRow;
    const connector = connectorFor(core, channel.connector_id);
    const results: ValidationResult[] = [...problems];
    const parsed = connector.manifest.settingsSchema.safeParse(t.settings ?? {});
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        results.push({ status: 'blocking', rule: 'settings', message: issue.message, field: ['settings', ...issue.path.map(String)].join('.') });
      }
    }
    const settings = parsed.success ? parsed.data : undefined;
    const postTypeId = postTypeFor(connector.manifest, settings ?? t.settings);
    const postType = connector.manifest.postTypes.find((p) => p.id === postTypeId);
    if (postType) {
      if (assets.length < postType.media.min) results.push({ status: 'blocking', rule: 'media.count.min', message: `${postType.label} needs at least ${postType.media.min} media item${postType.media.min === 1 ? '' : 's'}.` });
      if (assets.length > postType.media.max) results.push({ status: 'blocking', rule: 'media.count.max', message: `${postType.label} takes at most ${postType.media.max} media item${postType.media.max === 1 ? '' : 's'}.` });
      for (const a of assets) if (!postType.media.kinds.includes(a.kind)) results.push({ status: 'blocking', rule: 'media.kind', message: `${postType.label} does not take ${a.kind} files.`, assetId: a.id });
    }
    const rootText = typeof t.overrides?.text === 'string' ? t.overrides.text : text;
    const parts = derivePartPlan(connector.manifest, rootText, settings ?? t.settings);
    if (settings !== undefined) {
      parts.forEach((p, i) => {
        const input: PartInput = {
          id: randomUUID(),
          deliveryId: randomUUID(),
          seq: i + 1,
          kind: p.kind,
          text: p.text,
          postTypeId,
          media: [],
          parentPlatformId: i === 0 ? null : 'pending',
          dueAt,
        };
        try {
          results.push(...connector.validate(input, settings, p.kind === 'root' ? probes : []));
        } catch (err) {
          if (!(err instanceof NotImplementedError)) core.log.warn({ err }, 'connector validate threw');
        }
      });
    }
    if (assets.length) {
      try {
        const av = await core.deps.media.validateForChannel(workspaceId, assets.map((a) => a.id), channel, postTypeId, settings ?? t.settings);
        for (const v of av) for (const r of v.results) if (r.status !== 'pass') results.push({ ...r, assetId: r.assetId ?? v.assetId });
      } catch (err) {
        if (!(err instanceof NotImplementedError)) core.log.warn({ err }, 'media validation failed');
      }
    }
    void assetInputs;
    const validation = dedupe(results);
    plans.push({
      input: t,
      channel,
      connector,
      settings,
      storedSettings: (settings ?? t.settings ?? {}) as Record<string, unknown>,
      postTypeId,
      parts,
      validation,
      blocking: worstValidationStatus(validation) === 'blocking',
    });
  }
  return plans;
}

function prepareAtFor(plan: TargetPlan, assets: readonly AssetRow[], due: Date, mode: ScheduleInput['mode'], now: Date): Date {
  let native = false;
  if (mode === 'at' && plan.settings !== undefined) {
    const input: PartInput = { id: 'new', deliveryId: 'new', seq: 1, kind: 'root', text: plan.parts[0]?.text ?? '', postTypeId: plan.postTypeId, media: [], parentPlatformId: null, dueAt: due };
    native = plan.parts.length === 1 && usesNativeSchedule(plan.connector, input, plan.settings, { dueAt: due, now });
  }
  const lead = Math.max(0, plan.connector.manifest.prepareLeadSeconds({ postTypeId: plan.postTypeId, media: assets.map((a) => ({ kind: a.kind, bytes: Number(a.bytes) })), nativeSchedule: native }));
  return new Date(due.getTime() - lead * 1000);
}

async function insertParts(trx: Trx, workspaceId: string, deliveryId: string, plan: TargetPlan, assets: readonly AssetRow[]): Promise<void> {
  const rows = await trx
    .insertInto('part')
    .values(plan.parts.map((p, i) => ({ workspace_id: workspaceId, delivery_id: deliveryId, seq: i + 1, kind: p.kind, delay_after_prev_seconds: p.delayAfterPrevSeconds })))
    .returning(['id', 'seq'])
    .execute();
  const root = rows.find((r) => r.seq === 1);
  if (root && assets.length) {
    await trx.insertInto('part_asset').values(assets.map((a, i) => ({ workspace_id: workspaceId, part_id: root.id, asset_id: a.id, position: i }))).execute();
  }
}

async function createDelivery(core: EngineCore, trx: Trx, workspaceId: string, pieceId: string, plan: TargetPlan, assets: readonly AssetRow[], schedule: ScheduleInput, due: Date, maxLateness: number): Promise<{ deliveryId: string; variantId: string }> {
  const now = core.now();
  const variant = await trx
    .insertInto('variant')
    .values({
      workspace_id: workspaceId,
      piece_id: pieceId,
      channel_id: plan.channel.id,
      overrides: toJson(plan.input.overrides ?? {}),
      settings: toJson(plan.storedSettings),
      settings_schema_version: Number(plan.connector.manifest.version) || 1,
      validation: toJson(plan.validation),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const prepareAt = prepareAtFor(plan, assets, due, schedule.mode, now);
  const d = await trx
    .insertInto('delivery')
    .values({
      workspace_id: workspaceId,
      piece_id: pieceId,
      channel_id: plan.channel.id,
      occurrence_at: due,
      prepare_at: prepareAt,
      due_at: due,
      max_lateness_minutes: maxLateness,
      state: 'draft',
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await trx
    .insertInto('delivery_state_change')
    .values({ workspace_id: workspaceId, delivery_id: d.id, from_state: null, to_state: 'draft', reason: 'Created.', actor: 'user', at: now })
    .execute();
  await insertParts(trx, workspaceId, d.id, plan, assets);
  if (schedule.mode !== 'draft') await scheduleDraft(core, trx, d, due, schedule.mode === 'now');
  return { deliveryId: d.id, variantId: variant.id };
}

/** draft -> scheduled through the guard, with its pre-due check timer. */
async function scheduleDraft(core: EngineCore, trx: Trx, d: DeliveryRow, due: Date, now: boolean): Promise<void> {
  const etrx = edb(trx);
  await transition(etrx, {
    delivery: d,
    to: 'scheduled',
    trigger: 'schedule',
    actor: 'user',
    reason: now ? 'Publishing now.' : `Scheduled for ${due.toISOString()}.`,
    anyPartLive: false,
    at: core.now(),
    set: { retry_at: null },
  });
  await schedulePrecheck(etrx, { id: d.id, workspace_id: d.workspace_id, due_at: due }, core.now());
}

async function insertPieceAssets(trx: Trx, workspaceId: string, pieceId: string, inputs: readonly AssetInput[]): Promise<void> {
  if (!inputs.length) return;
  await trx
    .insertInto('piece_asset')
    .values(inputs.map((a, i) => ({ workspace_id: workspaceId, piece_id: pieceId, asset_id: a.assetId, position: i, alt_text: a.altText ?? null, cover_ms: a.coverMs ?? null })))
    .execute();
}

export type CreatePieceResult = { created: true; piece: ReturnType<typeof pieceDto>; results: TargetResult[] } | { created: false; results: TargetResult[] };

/** POST /api/pieces */
export async function createPiece(core: EngineCore, trx: Trx, ctx: { workspaceId: string; userId: string | null; source?: 'web' | 'api' | 'sandbox_test' }, body: CreatePieceInput): Promise<CreatePieceResult> {
  const now = core.now();
  assertDocStorable(body.doc);
  const due = dueFor(body.schedule, now);
  const assets = await loadAssets(trx, ctx.workspaceId, body.assets);
  const plans = await planTargets(core, trx, ctx.workspaceId, body.text, assets, body.assets, body.targets, due);
  const scheduling = body.schedule.mode !== 'draft';
  if (scheduling && plans.some((p) => p.blocking)) {
    return { created: false, results: plans.map((p) => ({ channelId: p.channel.id, ok: !p.blocking, deliveryId: null, variantId: null, validation: p.validation })) };
  }
  const ws = await trx.selectFrom('workspace').select(['max_lateness_minutes']).where('id', '=', ctx.workspaceId).executeTakeFirstOrThrow();
  const piece = await trx
    .insertInto('piece')
    .values({
      workspace_id: ctx.workspaceId,
      title: body.title ?? null,
      base_doc: toJson(body.doc),
      base_text: body.text,
      author_id: ctx.userId,
      source: ctx.source ?? 'web',
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await insertPieceAssets(trx, ctx.workspaceId, piece.id, body.assets);
  const results: TargetResult[] = [];
  for (const plan of plans) {
    const { deliveryId, variantId } = await createDelivery(core, trx, ctx.workspaceId, piece.id, plan, assets, body.schedule, due, ws.max_lateness_minutes);
    results.push({ channelId: plan.channel.id, ok: !plan.blocking, deliveryId, variantId, validation: plan.validation });
  }
  if (scheduling) await wake(edb(trx));
  return { created: true, piece: pieceDto(piece), results };
}

// ------------------------------------------------------------------------------------- edits

interface DeliveryState {
  row: DeliveryRow;
  live: boolean;
  open: number;
  parts: { id: string; seq: number; state: string; attempts: number }[];
  /** Highest seq including replaced parts (new parts are appended after it). */
  maxSeq: number;
}

async function deliveryStates(trx: Trx, workspaceId: string, pieceId: string): Promise<DeliveryState[]> {
  const rows = await trx.selectFrom('delivery').selectAll().where('workspace_id', '=', workspaceId).where('piece_id', '=', pieceId).forUpdate().execute();
  if (!rows.length) return [];
  const parts = await trx.selectFrom('part').select(['id', 'delivery_id', 'seq', 'state']).where('workspace_id', '=', workspaceId).where('delivery_id', 'in', rows.map((r) => r.id)).orderBy('seq').execute();
  const attempts = parts.length ? await trx.selectFrom('attempt').select(['part_id', 'outcome']).where('workspace_id', '=', workspaceId).where('part_id', 'in', parts.map((p) => p.id)).execute() : [];
  return rows.map((row) => {
    const all = parts.filter((p) => p.delivery_id === row.id);
    // Replaced parts (a failed native schedule) are history: never live, never edited.
    const ps = all.filter((p) => p.state !== 'replaced');
    const at = attempts.filter((a) => ps.some((p) => p.id === a.part_id));
    return {
      row,
      live: ps.some((p) => p.state === 'live') || at.some((a) => a.outcome === 'accepted' || a.outcome === 'reconciled_found'),
      open: at.filter((a) => a.outcome === 'dispatching' || a.outcome === 'unknown').length,
      parts: ps.map((p) => ({ id: p.id, seq: p.seq, state: p.state, attempts: at.filter((a) => a.part_id === p.id).length })),
      maxSeq: all.reduce((m, p) => Math.max(m, p.seq), 0),
    };
  });
}

function editable(s: DeliveryState): boolean {
  return EDITABLE_STATES.includes(s.row.state) && !s.live && s.open === 0;
}

const FINISHED: readonly DeliveryRow['state'][] = ['published', 'failed', 'missed', 'cancelled'];

/** JSON with sorted keys, to compare stored settings with a new plan. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/**
 * Re-plans the parts of an editable delivery after a content change (no part is live or open).
 * Defensive: a live part is never touched (I10: an edit never rewrites a recorded success), and a part
 * with attempts is never removed.
 */
async function syncParts(trx: Trx, workspaceId: string, s: DeliveryState, plan: TargetPlan, assets: readonly AssetRow[] | null): Promise<void> {
  if (s.live || s.parts.some((p) => p.state === 'live')) throw new ServiceError(409, 'part_live', 'Already on the platform', 'Part of this post is already live; edits cannot change it.');
  const existing = s.parts;
  let nextSeq = s.maxSeq;
  let rootId: string | null = existing[0]?.id ?? null;
  for (let i = 0; i < Math.max(existing.length, plan.parts.length); i++) {
    const want = plan.parts[i];
    const have = existing[i];
    if (want && have) {
      await trx
        .updateTable('part')
        .set({ kind: want.kind, delay_after_prev_seconds: want.delayAfterPrevSeconds, prepared_ref: null, prepared_expires_at: null, state: 'pending' })
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', have.id)
        .where('state', '<>', 'live')
        .execute();
    } else if (want) {
      nextSeq += 1;
      const inserted = await trx
        .insertInto('part')
        .values({ workspace_id: workspaceId, delivery_id: s.row.id, seq: nextSeq, kind: want.kind, delay_after_prev_seconds: want.delayAfterPrevSeconds })
        .returning('id')
        .executeTakeFirstOrThrow();
      rootId ??= inserted.id;
    } else if (have) {
      if (have.attempts > 0) {
        throw new ServiceError(409, 'part_has_attempts', 'Conflict', `Part ${have.seq} was already attempted and cannot be removed. Cancel this delivery and create a new post instead.`);
      }
      await trx.deleteFrom('part').where('workspace_id', '=', workspaceId).where('id', '=', have.id).execute();
    }
  }
  if (assets && rootId) {
    await trx.deleteFrom('part_asset').where('workspace_id', '=', workspaceId).where('part_id', '=', rootId).execute();
    if (assets.length) await trx.insertInto('part_asset').values(assets.map((a, i) => ({ workspace_id: workspaceId, part_id: rootId, asset_id: a.id, position: i }))).execute();
  }
}

/** PATCH /api/pieces/:id (engine.md §13.1; I7). */
export async function patchPiece(core: EngineCore, trx: Trx, ctx: { workspaceId: string }, pieceId: string, body: PatchPieceInput): Promise<{ ok: true } | { ok: false; results: TargetResult[] }> {
  const now = core.now();
  const etrx: ETrx = edb(trx);
  if (body.doc !== undefined) assertDocStorable(body.doc);
  const piece = await trx.selectFrom('piece').selectAll().where('workspace_id', '=', ctx.workspaceId).where('id', '=', pieceId).forUpdate().executeTakeFirst();
  if (!piece) throw new ServiceError(404, 'not_found', 'Not found', 'Piece not found.');
  if (piece.content_version !== body.expectedContentVersion) {
    throw new ServiceError(409, 'version_conflict', 'Conflict', 'The post changed since you opened it. Reload and try again.', { extra: { contentVersion: piece.content_version } });
  }
  const states = await deliveryStates(trx, ctx.workspaceId, pieceId);
  // I7: nothing changes while any part is being committed or has an unknown attempt.
  if (states.some((s) => s.row.state === 'preparing' || s.row.state === 'publishing' || s.open > 0)) throw publishingInProgress();

  const contentChanged = body.title !== undefined || body.doc !== undefined || body.text !== undefined || body.assets !== undefined || body.targets !== undefined;
  const text = body.text ?? piece.base_text;
  const pieceAssetRows = body.assets
    ? null
    : await trx.selectFrom('piece_asset').select(['asset_id', 'alt_text', 'cover_ms', 'position']).where('workspace_id', '=', ctx.workspaceId).where('piece_id', '=', pieceId).orderBy('position').execute();
  const assetInputs: AssetInput[] = body.assets ?? (pieceAssetRows ?? []).map((r) => ({ assetId: r.asset_id, altText: r.alt_text, coverMs: r.cover_ms }));
  const assets = await loadAssets(trx, ctx.workspaceId, assetInputs);

  const variants = await trx.selectFrom('variant').selectAll().where('workspace_id', '=', ctx.workspaceId).where('piece_id', '=', pieceId).execute();
  const targets: TargetInput[] =
    body.targets ?? variants.map((v) => ({ channelId: v.channel_id, overrides: ((v.overrides ?? {}) as JsonObject).text !== undefined ? { text: String(((v.overrides ?? {}) as JsonObject).text) } : {}, settings: (v.settings ?? {}) as Record<string, unknown> }));

  const existingDue = states.filter((s) => s.row.state !== 'cancelled').map((s) => s.row.due_at).sort((a, b) => a.getTime() - b.getTime())[0] ?? now;
  const due = body.schedule ? dueFor(body.schedule, now) : existingDue;
  const plans = await planTargets(core, trx, ctx.workspaceId, text, assets, assetInputs, targets, due);

  // engine.md §13.1: edits apply only while no part is live. A delivery that is not finished yet but
  // already has a live part (a post scheduled on the platform natively, or part 1 of a thread) cannot
  // take this edit: refuse it, rather than report success while the platform publishes the old
  // content. Finished deliveries keep their history and are simply left as they are.
  const oldAssetIds = canonical((pieceAssetRows ?? (await trx.selectFrom('piece_asset').select(['asset_id', 'position']).where('workspace_id', '=', ctx.workspaceId).where('piece_id', '=', pieceId).orderBy('position').execute())).map((r) => r.asset_id));
  const newAssetIds = canonical(assetInputs.map((a) => a.assetId));
  for (const s of states) {
    if (!s.live || FINISHED.includes(s.row.state)) continue;
    const plan = plans.find((p) => p.channel.id === s.row.channel_id);
    if (!plan) continue; // the target is being removed: handled (refused) below
    const v = variants.find((x) => x.channel_id === s.row.channel_id);
    const vo = (v?.overrides ?? {}) as JsonObject;
    const oldText = typeof vo.text === 'string' ? vo.text : piece.base_text;
    const newText = plan.input.overrides?.text ?? text;
    const changes = oldText !== newText || canonical(v?.settings ?? {}) !== canonical(plan.storedSettings) || oldAssetIds !== newAssetIds || body.schedule !== undefined;
    if (changes) {
      throw new ServiceError(
        409,
        'part_live',
        'Already on the platform',
        s.row.platform_scheduled
          ? 'This post is already scheduled on the platform, so this edit would not reach it. Open the post and press Unschedule first (Cloudy takes it back from the platform), then edit it.'
          : 'Part of this post is already live, so this edit cannot be applied to it.',
        { extra: { deliveryId: s.row.id } },
      );
    }
  }

  const draftAfter = body.schedule ? body.schedule.mode === 'draft' : states.every((s) => s.row.state === 'draft');
  if (!draftAfter && plans.some((p) => p.blocking)) {
    return { ok: false, results: plans.map((p) => ({ channelId: p.channel.id, ok: !p.blocking, deliveryId: states.find((s) => s.row.channel_id === p.channel.id)?.row.id ?? null, variantId: null, validation: p.validation })) };
  }

  // Piece content.
  const newVersion = contentChanged ? piece.content_version + 1 : piece.content_version;
  if (contentChanged) {
    await trx
      .updateTable('piece')
      .set({
        content_version: newVersion,
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.doc !== undefined ? { base_doc: toJson(body.doc) } : {}),
        ...(body.text !== undefined ? { base_text: body.text } : {}),
      })
      .where('workspace_id', '=', ctx.workspaceId)
      .where('id', '=', pieceId)
      .execute();
  }
  if (body.assets) {
    await trx.deleteFrom('piece_asset').where('workspace_id', '=', ctx.workspaceId).where('piece_id', '=', pieceId).execute();
    await insertPieceAssets(trx, ctx.workspaceId, pieceId, body.assets);
  }

  // Removed targets: cancel their deliveries when allowed (terminal ones keep their history).
  if (body.targets) {
    const keep = new Set(body.targets.map((t) => t.channelId));
    for (const s of states) {
      if (keep.has(s.row.channel_id) || s.row.state === 'cancelled') continue;
      if (canTransition(s.row.state, 'cancelled', { anyPartLive: s.live, actor: 'user', trigger: 'cancel' })) {
        await transition(etrx, { delivery: s.row, to: 'cancelled', trigger: 'cancel', actor: 'user', reason: 'Channel removed from the post.', anyPartLive: s.live, at: now });
        await clearTimer(etrx, ctx.workspaceId, s.row.id, 'precheck');
      } else if (!['published', 'failed', 'missed'].includes(s.row.state)) {
        throw new ServiceError(409, 'target_locked', 'Conflict', `The delivery to this channel is ${s.row.state} and cannot be removed.`);
      }
    }
  }

  const ws = await trx.selectFrom('workspace').select(['max_lateness_minutes']).where('id', '=', ctx.workspaceId).executeTakeFirstOrThrow();
  for (const plan of plans) {
    const variant = variants.find((v) => v.channel_id === plan.channel.id);
    const s = states.find((x) => x.row.channel_id === plan.channel.id && x.row.state !== 'cancelled');
    if (!variant || !s) {
      // A new target joins with the post's schedule.
      const schedule: ScheduleInput = body.schedule ?? (draftAfter ? { mode: 'draft', at: due.toISOString() } : { mode: 'at', at: due.toISOString() });
      if (variant) {
        await trx.deleteFrom('variant').where('workspace_id', '=', ctx.workspaceId).where('id', '=', variant.id).execute();
      }
      await createDelivery(core, trx, ctx.workspaceId, pieceId, plan, assets, schedule, due, ws.max_lateness_minutes);
      continue;
    }
    if (contentChanged) {
      await trx
        .updateTable('variant')
        .set({ overrides: toJson(plan.input.overrides ?? {}), settings: toJson(plan.storedSettings), validation: toJson(plan.validation) })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', variant.id)
        .execute();
    }
    // Live (a part is on the platform), in flight or finished: the edit does not touch it (the live
    // check above already refused edits that would have changed an unfinished live delivery).
    if (!editable(s)) continue;

    let d = s.row;
    if (contentChanged) {
      await syncParts(trx, ctx.workspaceId, s, plan, assets);
      await trx.updateTable('delivery').set({ content_version: newVersion }).where('workspace_id', '=', ctx.workspaceId).where('id', '=', d.id).execute();
      if (d.state === 'ready') {
        await transition(etrx, { delivery: d, to: 'scheduled', trigger: 'content_edited', actor: 'user', reason: 'Edited; preparing again.', anyPartLive: false, at: now, set: { retry_at: null } });
      } else if (d.state === 'scheduled') {
        await recordSameState(etrx, d, { trigger: 'content_edited', actor: 'user', reason: 'Edited.', anyPartLive: false, at: now });
      }
    }
    if (body.schedule) {
      d = (await trx.selectFrom('delivery').selectAll().where('workspace_id', '=', ctx.workspaceId).where('id', '=', d.id).executeTakeFirstOrThrow()) as DeliveryRow;
      if (body.schedule.mode === 'draft') {
        if (canTransition(d.state, 'draft', { anyPartLive: false, actor: 'user', trigger: 'unschedule' })) {
          await transition(etrx, { delivery: d, to: 'draft', trigger: 'unschedule', actor: 'user', reason: 'Moved back to drafts.', anyPartLive: false, at: now, set: { retry_at: null } });
          await clearTimer(etrx, ctx.workspaceId, d.id, 'precheck');
        }
      } else {
        const prepareAt = prepareAtFor(plan, assets, due, body.schedule.mode, now);
        await trx.updateTable('delivery').set({ due_at: due, prepare_at: prepareAt, ...(d.state === 'retry_wait' ? { retry_at: due } : {}) }).where('workspace_id', '=', ctx.workspaceId).where('id', '=', d.id).execute();
        d = { ...d, due_at: due, prepare_at: prepareAt };
        if (d.state === 'draft') await scheduleDraft(core, trx, d, due, body.schedule.mode === 'now');
        else {
          if (d.state === 'ready') {
            await transition(etrx, { delivery: d, to: 'scheduled', trigger: 'content_edited', actor: 'user', reason: 'Rescheduled; preparing again.', anyPartLive: false, at: now, set: { retry_at: null } });
            await trx.updateTable('part').set({ prepared_ref: null, prepared_expires_at: null }).where('workspace_id', '=', ctx.workspaceId).where('delivery_id', '=', d.id).where('state', '<>', 'live').execute();
          }
          await schedulePrecheck(etrx, d, now);
        }
      }
    }
    if (d.state === 'blocked') {
      // Re-check right away (the edit may have fixed the problem).
      if (contentChanged) {
        await setTimer(etrx, { workspaceId: ctx.workspaceId, deliveryId: d.id, kind: 'precheck', runAt: now, payload: { stage: 'recheck', attempt: 0, contentVersion: newVersion - 1, platformRejected: false } });
      } else {
        await etrx.updateTable('engine_timer').set({ run_at: now }).where('workspace_id', '=', ctx.workspaceId).where('delivery_id', '=', d.id).where('kind', '=', 'precheck').execute();
      }
    }
  }
  await wake(etrx);
  return { ok: true };
}
