/**
 * Media service (first-run.md §10). OWNER: media builder.
 *
 * - storage (storage.ts): uploads stream to DATA_DIR/media/<sha256-prefix>/<sha256>, hashed while
 *   streaming; deduped by (workspace_id, sha256); the type comes from magic bytes (magic.ts);
 * - probe (probe.ts): sharp metadata for images, ffprobe JSON for video -> MediaProbe
 *   (packages/shared/src/media.ts);
 * - rules (packages/shared/src/media-extra/rules.ts): platform media rules -> ValidationResult[];
 * - fixes (fixes.ts): renditions via `cc.media` jobs (concurrency 1), cached by (asset_id, profile);
 * - signed URLs (signing.ts): `/m/:token` = asset/rendition id + expiry (24 h) + HMAC with
 *   vault.deriveKey('media-url'), served only by the media listener on MEDIA_PORT (listener.ts);
 * - reachability (reachability.ts): HEAD through MEDIA_PUBLIC_URL for prechecks and the doctor.
 *
 * Route handlers in api/routes/media.ts call this service; connectors reach media through
 * `Ctx.media` (connectors/sdk.ts MediaHelpers), which the engine builds from `helpersFor()`.
 *
 * Database roles: tenant reads and writes go through the app role inside withWorkspaceOn() (RLS);
 * the `cc.media` job and the cross-workspace file reference check use the worker role and always
 * filter by the ids they own.
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { sql, type Kysely } from 'kysely';
import type { Job, PgBoss } from 'pg-boss';
import { z } from 'zod';
import {
  isConnectorId,
  MEDIA_UPLOAD_LIMITS,
  mediaProbeSchema,
  TERMINAL_STATES,
  worstValidationStatus,
  type ChannelMediaValidation,
  type ConnectorId,
  type MediaProbe,
  type ValidationResult,
  type ValidationStatus,
} from '@cloudclipp/shared';
import {
  allPass,
  defaultPostTypeFor,
  evaluateAssetForPostType,
  evaluateForProfile,
  fixProfileFor,
  mediaFixProfile,
  type MediaFixProfile,
} from '@cloudclipp/shared/media-extra/rules';
import type { ImageRules, VideoRules } from '@cloudclipp/shared';
import type { Config } from '../config/index';
import type { MediaHelpers, MediaRef } from '../connectors/sdk';
import { listConnectors } from '../connectors/registry';
import { toJson, withWorkspaceOn, type Databases, type Trx } from '../db/index';
import type { AssetRow, ChannelRow, DB, RenditionRow } from '../db/types';
import { QUEUE_NAMES } from '../engine/queues';
import type { Logger } from '../log';
import type { Vault } from '../vault/index';
import { MediaError, ToolError } from './errors';
import { fixImage, fixVideo } from './fixes';
import { normalizeRange } from './http';
import { probeFile, probeImage, probeVideo, sniffFile } from './probe';
import { checkMediaListenerReachable, checkSignedMediaUrl, type FetchLike, type ReachabilityResult } from './reachability';
import { MAX_MEDIA_URL_TTL_SECONDS, signMediaToken, verifyMediaToken } from './signing';
import { MediaStorage } from './storage';
import { detectToolCapabilities, type MediaToolCapabilities, type MediaToolPaths } from './tools';
import { UploadInspector, type UploadLimits } from './upload';

export type { MediaRef } from '../connectors/sdk';
export { MediaError } from './errors';

export const SIGNED_URL_DEFAULT_TTL_SECONDS = 24 * 3600;

export interface SaveUploadInput {
  workspaceId: string;
  /** The raw file stream (from the multipart parser). */
  stream: Readable;
  originalName: string | null;
  /** Content-Type the browser declared (informational; the type comes from magic bytes). */
  declaredMime: string | null;
  signal?: AbortSignal;
}

export interface SaveUploadResult {
  asset: AssetRow;
  /** True when an identical file (same sha256) already existed in the workspace. */
  deduplicated: boolean;
}

export interface OpenedMedia {
  stream: Readable;
  /** Total size of the file (not of the range). */
  size: number;
  mime: string;
  /** Inclusive byte range actually served, when a range was requested. */
  range?: { start: number; end: number };
}

/** One asset's pre-flight against one channel and post type. */
export interface AssetValidation {
  assetId: string;
  results: ValidationResult[];
  /** Worst status of `results` (set by the real service). */
  status?: ValidationStatus;
  /**
   * The ready rendition to publish instead of the original (it passes where the original was
   * fixable), or null to publish the original (set by the real service).
   */
  renditionId?: string | null;
}

export interface SignedMediaToken {
  assetId: string;
  renditionId: string | null;
  workspaceId: string;
  expiresAt: Date;
}

export interface MediaHealth {
  ok: boolean;
  detail: string;
}

export interface MediaService {
  /** Streams an upload to disk, hashes, dedupes, probes. Enforces the size caps (image 30 MB, video 2 GB). */
  saveUpload(input: SaveUploadInput): Promise<SaveUploadResult>;
  getAsset(workspaceId: string, assetId: string): Promise<AssetRow | null>;
  listRenditions(workspaceId: string, assetId: string): Promise<RenditionRow[]>;
  /** Refuses (409) while any non-terminal delivery references the asset. */
  deleteAsset(workspaceId: string, assetId: string): Promise<void>;
  /** Bytes of an asset or one of its renditions; `range` inclusive like HTTP Range. */
  openStream(workspaceId: string, ref: MediaRef, range?: { start: number; end?: number }): Promise<OpenedMedia>;
  /** `MEDIA_PUBLIC_URL + /m/:token`. Throws when MEDIA_PUBLIC_URL is not configured. */
  publicUrl(workspaceId: string, ref: MediaRef, ttlSeconds?: number): string;
  /** Verifies a `/m/:token` (HMAC + expiry); null when invalid or expired. */
  verifyToken(token: string): SignedMediaToken | null;
  /** Pre-flight of assets for one channel + post type + settings. */
  validateForChannel(
    workspaceId: string,
    assetIds: readonly string[],
    channel: Pick<ChannelRow, 'id' | 'connector_id' | 'settings'>,
    postTypeId: string,
    settings: unknown,
  ): Promise<AssetValidation[]>;
  /** The validation matrix of one asset against every connected channel (upload / GET responses). */
  validationMatrix(workspaceId: string, assetId: string): Promise<ChannelMediaValidation[]>;
  /** Queues `cc.media` jobs producing the renditions that fix fixable problems for these channels. */
  requestFix(workspaceId: string, assetId: string, channelIds: readonly string[]): Promise<RenditionRow[]>;
  /** Media helpers bound to one workspace, for connector `Ctx.media`. */
  helpersFor(workspaceId: string): MediaHelpers;
  /** Registers the `cc.media` worker (concurrency 1). */
  startWorkers(boss: PgBoss): Promise<void>;
  stopWorkers(): Promise<void>;
  status(): MediaHealth;
}

export interface MediaServiceDeps {
  config: Config;
  dbs: Databases;
  log: Logger;
  vault: Vault;
  /** Queue for fix jobs before `startWorkers()` (which also sets it). */
  boss?: PgBoss;
  /** Clock (tests). */
  now?: () => Date;
  /** fetch for reachability checks (tests). */
  fetch?: FetchLike;
  /** Upload caps; defaults to MEDIA_UPLOAD_LIMITS (image 30 MB, video 2 GB). */
  limits?: Partial<UploadLimits>;
}

/** Data of a `cc.media` job: ids only. */
export const mediaJobDataSchema = z.object({ workspaceId: z.uuid(), renditionId: z.uuid() });
export type MediaJobData = z.infer<typeof mediaJobDataSchema>;

const TMP_MAX_AGE_MS = 24 * 3600_000;
const ORIGINAL_NAME_MAX = 255;

function parseProbe(v: unknown): MediaProbe | null {
  const r = mediaProbeSchema.safeParse(v);
  return r.success ? r.data : null;
}

function cleanOriginalName(name: string | null): string | null {
  if (!name) return null;
  const base = basename(name.replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return base ? base.slice(0, ORIGINAL_NAME_MAX) : null;
}

/** Serialises work on one content hash (upload finalisation vs file deletion), across workspaces. */
async function lockContent(trx: Trx, sha256: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`cc-media:${sha256}`}, 0))`.execute(trx);
}

function info(rule: string, message: string, assetId: string, severity: 'info' | 'warning' = 'info'): ValidationResult {
  return { status: 'pass', rule, message, severity, assetId };
}

function fixErrorMessage(err: unknown): string {
  if (err instanceof MediaError) return err.message;
  if (err instanceof ToolError) {
    if (err.reason === 'timeout') return 'The conversion took too long and was stopped.';
    if (err.reason === 'missing') return 'ffmpeg was not found. Set FFMPEG_PATH and FFPROBE_PATH.';
    return 'ffmpeg could not convert this file.';
  }
  return 'The fix failed. Check the server log.';
}

interface Evaluated {
  results: ValidationResult[];
  status: ValidationStatus;
  renditionId: string | null;
}

/**
 * The real media service. `createMediaService()` returns it; the extra public methods
 * (`processRendition`, `checkPublicUrl`, `checkPublicAccess`) are for the engine, the doctor and tests.
 */
export class LocalMediaService implements MediaService {
  readonly storage: MediaStorage;
  readonly limits: UploadLimits;
  readonly #deps: MediaServiceDeps;
  readonly #log: Logger;
  readonly #tools: MediaToolPaths;
  readonly #urlKey: Buffer;
  readonly #now: () => Date;
  #boss: PgBoss | undefined;
  #caps: MediaToolCapabilities | undefined;
  #capsPromise: Promise<MediaToolCapabilities> | undefined;
  #workerRunning = false;
  #stop = new AbortController();
  #activeJobs = new Set<Promise<unknown>>();

  constructor(deps: MediaServiceDeps) {
    this.#deps = deps;
    this.#log = deps.log.child({ component: 'media' });
    this.storage = new MediaStorage(deps.config.mediaDir);
    this.limits = { ...MEDIA_UPLOAD_LIMITS, ...(deps.limits ?? {}) };
    this.#tools = { ffmpegPath: deps.config.ffmpegPath, ffprobePath: deps.config.ffprobePath };
    this.#urlKey = deps.vault.deriveKey('media-url');
    this.#now = deps.now ?? (() => new Date());
    this.#boss = deps.boss;
  }

  // ------------------------------------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------------------------------------

  #inWorkspace<T>(workspaceId: string, fn: (trx: Trx) => Promise<T>): Promise<T> {
    return withWorkspaceOn(this.#deps.dbs.app, workspaceId, fn);
  }

  get #worker(): Kysely<DB> {
    return this.#deps.dbs.worker;
  }

  /** Tool capabilities (detected once, lazily). */
  capabilities(): Promise<MediaToolCapabilities> {
    if (this.#caps) return Promise.resolve(this.#caps);
    this.#capsPromise ??= detectToolCapabilities(this.#tools).then((c) => {
      this.#caps = c;
      return c;
    });
    return this.#capsPromise;
  }

  // ------------------------------------------------------------------------------------------------
  // Upload
  // ------------------------------------------------------------------------------------------------

  async saveUpload(input: SaveUploadInput): Promise<SaveUploadResult> {
    await this.storage.ensureRoot();
    const tmp = await this.storage.tmpPath('upload');
    const inspector = new UploadInspector(this.limits);
    try {
      try {
        const sink = createWriteStream(tmp, { flags: 'wx' });
        if (input.signal) await pipeline(input.stream, inspector, sink, { signal: input.signal });
        else await pipeline(input.stream, inspector, sink);
      } catch (err) {
        if (err instanceof MediaError) throw err;
        if (input.signal?.aborted) throw new MediaError('bad_multipart', 'The upload was cancelled.', { cause: err });
        throw new MediaError('bad_multipart', 'The upload was interrupted.', { cause: err });
      }
      const detected = inspector.detected;
      if (!detected || (detected.kind !== 'image' && detected.kind !== 'video')) {
        throw new MediaError('unsupported_media_type', 'This file type is not supported.');
      }
      const kind = detected.kind;
      const sha256 = inspector.digest();
      const storageKey = this.storage.originalKey(sha256);
      const originalName = cleanOriginalName(input.originalName);

      // Fast path: the workspace already has this file.
      const existing = await this.#inWorkspace(input.workspaceId, (trx) => trx.selectFrom('asset').selectAll().where('sha256', '=', sha256).executeTakeFirst());
      if (existing) return { asset: existing, deduplicated: true };

      const probe = await probeFile(this.#tools, tmp, detected, input.signal);

      return await this.#inWorkspace(input.workspaceId, async (trx) => {
        await lockContent(trx, sha256);
        const again = await trx.selectFrom('asset').selectAll().where('sha256', '=', sha256).executeTakeFirst();
        if (again) return { asset: again, deduplicated: true };
        await this.storage.place(tmp, storageKey);
        const asset = await trx
          .insertInto('asset')
          .values({
            workspace_id: input.workspaceId,
            storage_key: storageKey,
            original_name: originalName,
            mime: detected.mime,
            bytes: inspector.bytes,
            sha256,
            kind,
            probe: toJson(probe),
            status: 'ready',
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        this.#log.info({ asset_id: asset.id, kind, bytes: asset.bytes }, 'media uploaded');
        return { asset, deduplicated: false };
      });
    } finally {
      await rm(tmp, { force: true });
    }
  }

  // ------------------------------------------------------------------------------------------------
  // Reads
  // ------------------------------------------------------------------------------------------------

  async getAsset(workspaceId: string, assetId: string): Promise<AssetRow | null> {
    return (await this.#inWorkspace(workspaceId, (trx) => trx.selectFrom('asset').selectAll().where('id', '=', assetId).executeTakeFirst())) ?? null;
  }

  async listRenditions(workspaceId: string, assetId: string): Promise<RenditionRow[]> {
    return this.#inWorkspace(workspaceId, (trx) =>
      trx.selectFrom('rendition').selectAll().where('asset_id', '=', assetId).orderBy('created_at').orderBy('profile').execute(),
    );
  }

  /** Storage key, MIME type and size of a ready asset or rendition; MediaError('not_found') otherwise. */
  async #target(workspaceId: string, ref: MediaRef): Promise<{ path: string; mime: string; size: number; etag: string }> {
    const row = await this.#inWorkspace(workspaceId, async (trx) => {
      const asset = await trx.selectFrom('asset').select(['id', 'storage_key', 'mime', 'sha256', 'status']).where('id', '=', ref.assetId).executeTakeFirst();
      if (!asset || asset.status !== 'ready') return null;
      if (!ref.renditionId) return { key: asset.storage_key, mime: asset.mime, etag: `"${asset.sha256 ?? asset.id}"` };
      const r = await trx
        .selectFrom('rendition')
        .select(['id', 'storage_key', 'mime', 'status', 'updated_at'])
        .where('id', '=', ref.renditionId)
        .where('asset_id', '=', asset.id)
        .executeTakeFirst();
      if (!r || r.status !== 'ready' || !r.storage_key) return null;
      return { key: r.storage_key, mime: r.mime ?? 'application/octet-stream', etag: `"r-${r.id}-${r.updated_at.getTime()}"` };
    });
    if (!row) throw new MediaError('not_found', 'Media not found.');
    let path: string;
    let size: number;
    try {
      path = this.storage.resolveKey(row.key);
      const s = await stat(path);
      if (!s.isFile()) throw new Error('not a file');
      size = s.size;
    } catch (err) {
      this.#log.warn({ asset_id: ref.assetId, rendition_id: ref.renditionId ?? null, err }, 'media file missing on disk');
      throw new MediaError('not_found', 'Media not found.');
    }
    return { path, mime: row.mime, size, etag: row.etag };
  }

  /** Size, MIME type and ETag of a ready asset or rendition (for HEAD and Range handling). */
  async statMedia(workspaceId: string, ref: MediaRef): Promise<{ size: number; mime: string; etag: string }> {
    const t = await this.#target(workspaceId, ref);
    return { size: t.size, mime: t.mime, etag: t.etag };
  }

  async openStream(workspaceId: string, ref: MediaRef, range?: { start: number; end?: number }): Promise<OpenedMedia> {
    const t = await this.#target(workspaceId, ref);
    const r = range ? normalizeRange(range, t.size) : undefined;
    const stream = createReadStream(t.path, r ? { start: r.start, end: r.end } : {});
    return { stream, size: t.size, mime: t.mime, ...(r ? { range: r } : {}) };
  }

  // ------------------------------------------------------------------------------------------------
  // Signed URLs
  // ------------------------------------------------------------------------------------------------

  publicUrl(workspaceId: string, ref: MediaRef, ttlSeconds: number = SIGNED_URL_DEFAULT_TTL_SECONDS): string {
    const base = this.#deps.config.MEDIA_PUBLIC_URL;
    if (!base) {
      throw new MediaError('public_url_not_configured', 'MEDIA_PUBLIC_URL is not set. Instagram downloads media from a public https link (see docs/guides/).');
    }
    const ttl = Math.max(1, Math.min(MAX_MEDIA_URL_TTL_SECONDS, Math.floor(ttlSeconds)));
    const token = signMediaToken(this.#urlKey, {
      workspaceId,
      assetId: ref.assetId,
      renditionId: ref.renditionId ?? null,
      expiresAt: new Date(this.#now().getTime() + ttl * 1000),
    });
    return `${base.replace(/\/+$/, '')}/m/${token}`;
  }

  verifyToken(token: string): SignedMediaToken | null {
    return verifyMediaToken(this.#urlKey, token, this.#now());
  }

  /** Pre-due check (engine.md §5): HEAD the signed public URL of this media through MEDIA_PUBLIC_URL. */
  async checkPublicUrl(workspaceId: string, ref: MediaRef, opts: { timeoutMs?: number } = {}): Promise<ReachabilityResult> {
    let url: string;
    try {
      url = this.publicUrl(workspaceId, ref, 600);
    } catch (err) {
      return { ok: false, status: null, detail: err instanceof Error ? err.message : 'MEDIA_PUBLIC_URL is not set.' };
    }
    return checkSignedMediaUrl(url, { ...(this.#deps.fetch ? { fetch: this.#deps.fetch } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
  }

  /** Settings "Test public access" / doctor: does MEDIA_PUBLIC_URL reach the media listener? */
  async checkPublicAccess(opts: { timeoutMs?: number } = {}): Promise<ReachabilityResult> {
    const base = this.#deps.config.MEDIA_PUBLIC_URL;
    if (!base) return { ok: false, status: null, detail: 'MEDIA_PUBLIC_URL is not set.' };
    return checkMediaListenerReachable(base, { ...(this.#deps.fetch ? { fetch: this.#deps.fetch } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
  }

  // ------------------------------------------------------------------------------------------------
  // Rules
  // ------------------------------------------------------------------------------------------------

  #evaluate(asset: AssetRow, renditions: readonly RenditionRow[], connectorId: ConnectorId, postTypeId: string): Evaluated {
    if (asset.status !== 'ready') {
      const results: ValidationResult[] = [
        { status: 'blocking', rule: 'media.status', message: asset.status === 'failed' ? 'This file could not be processed.' : 'This file is still uploading.', assetId: asset.id },
      ];
      return { results, status: 'blocking', renditionId: null };
    }
    const base = evaluateAssetForPostType(connectorId, postTypeId, { assetId: asset.id, kind: asset.kind, bytes: asset.bytes, probe: parseProbe(asset.probe) });
    const baseStatus = worstValidationStatus(base);
    if (baseStatus === 'pass') return { results: base, status: 'pass', renditionId: null };
    const profile = fixProfileFor(connectorId, postTypeId, asset.kind);
    const mine = profile ? renditions.filter((r) => r.profile === profile) : [];
    const ready = mine.find((r) => r.status === 'ready');
    if (ready) {
      const fixed = evaluateAssetForPostType(connectorId, postTypeId, { assetId: asset.id, kind: asset.kind, bytes: ready.bytes ?? 0, probe: parseProbe(ready.probe) });
      if (allPass(fixed)) {
        return { results: [...fixed, info('media.rendition', 'Uses the fixed copy.', asset.id)], status: 'pass', renditionId: ready.id };
      }
    }
    const results = [...base];
    const inFlight = mine.find((r) => r.status === 'pending' || r.status === 'processing');
    const failed = mine.find((r) => r.status === 'failed');
    if (inFlight && baseStatus === 'fixable') results.push(info('media.fix_in_progress', 'A fixed copy is being made.', asset.id));
    else if (failed && baseStatus === 'fixable') results.push(info('media.fix_failed', `The last fix failed: ${failed.error ?? 'unknown error'}`, asset.id, 'warning'));
    return { results, status: baseStatus, renditionId: null };
  }

  #allowedConnectors(): Set<string> {
    return new Set(listConnectors({ sandboxEnabled: this.#deps.config.ENABLE_SANDBOX }).map((c) => c.manifest.id));
  }

  async validationMatrix(workspaceId: string, assetId: string): Promise<ChannelMediaValidation[]> {
    const { asset, channels, renditions } = await this.#inWorkspace(workspaceId, async (trx) => ({
      asset: await trx.selectFrom('asset').selectAll().where('id', '=', assetId).executeTakeFirst(),
      channels: await trx
        .selectFrom('channel')
        .select(['id', 'connector_id'])
        .where('deleted_at', 'is', null)
        .orderBy('created_at')
        .orderBy('id')
        .execute(),
      renditions: await trx.selectFrom('rendition').selectAll().where('asset_id', '=', assetId).execute(),
    }));
    if (!asset) throw new MediaError('not_found', 'Media not found.');
    const allowed = this.#allowedConnectors();
    const out: ChannelMediaValidation[] = [];
    for (const ch of channels) {
      const connectorId = ch.connector_id;
      if (!isConnectorId(connectorId) || !allowed.has(connectorId)) continue;
      const postTypeId = defaultPostTypeFor(connectorId, asset.kind);
      const e = this.#evaluate(asset, renditions, connectorId, postTypeId);
      out.push({ channelId: ch.id, connectorId, postTypeId, status: e.status, results: e.results });
    }
    return out;
  }

  async validateForChannel(
    workspaceId: string,
    assetIds: readonly string[],
    channel: Pick<ChannelRow, 'id' | 'connector_id' | 'settings'>,
    postTypeId: string,
    _settings: unknown,
  ): Promise<AssetValidation[]> {
    // None of the M1 media rules depend on the post settings (they are part of the signature for
    // connectors whose rules will).
    const connectorId = channel.connector_id;
    if (!isConnectorId(connectorId)) {
      return assetIds.map((assetId) => ({
        assetId,
        results: [{ status: 'blocking', rule: 'media.connector', message: 'This channel type is not supported.', assetId }],
        status: 'blocking',
        renditionId: null,
      }));
    }
    const ids = [...new Set(assetIds)];
    const { assets, renditions } = ids.length
      ? await this.#inWorkspace(workspaceId, async (trx) => ({
          assets: await trx.selectFrom('asset').selectAll().where('id', 'in', ids).execute(),
          renditions: await trx.selectFrom('rendition').selectAll().where('asset_id', 'in', ids).execute(),
        }))
      : { assets: [] as AssetRow[], renditions: [] as RenditionRow[] };
    const byId = new Map(assets.map((a) => [a.id, a]));
    return assetIds.map((assetId) => {
      const asset = byId.get(assetId);
      if (!asset) {
        return {
          assetId,
          results: [{ status: 'blocking' as const, rule: 'media.missing', message: 'This media file no longer exists.', assetId }],
          status: 'blocking' as const,
          renditionId: null,
        };
      }
      const e = this.#evaluate(asset, renditions, connectorId, postTypeId);
      return { assetId, results: e.results, status: e.status, renditionId: e.renditionId };
    });
  }

  // ------------------------------------------------------------------------------------------------
  // Fixes
  // ------------------------------------------------------------------------------------------------

  async requestFix(workspaceId: string, assetId: string, channelIds: readonly string[]): Promise<RenditionRow[]> {
    const wanted = [...new Set(channelIds)];
    const { asset, channels } = await this.#inWorkspace(workspaceId, async (trx) => ({
      asset: await trx.selectFrom('asset').selectAll().where('id', '=', assetId).executeTakeFirst(),
      channels: wanted.length
        ? await trx.selectFrom('channel').select(['id', 'connector_id']).where('id', 'in', wanted).where('deleted_at', 'is', null).execute()
        : [],
    }));
    if (!asset) throw new MediaError('not_found', 'Media not found.');
    if (channels.length !== wanted.length) throw new MediaError('channel_not_found', 'One or more channels were not found.');

    const profiles = new Set<string>();
    for (const ch of channels) {
      if (!isConnectorId(ch.connector_id)) continue;
      const postTypeId = defaultPostTypeFor(ch.connector_id, asset.kind);
      const results = evaluateAssetForPostType(ch.connector_id, postTypeId, { kind: asset.kind, bytes: asset.bytes, probe: parseProbe(asset.probe) });
      // Only when every problem is fixable: a rendition cannot help while a blocking rule remains.
      if (asset.status === 'ready' && worstValidationStatus(results) === 'fixable') {
        const profile = fixProfileFor(ch.connector_id, postTypeId, asset.kind);
        if (profile) profiles.add(profile);
      }
    }
    // (An asset fixed earlier still evaluates as fixable on its own, so its profile is listed and the
    // ready rendition is returned again below: renditions are cached per (asset, profile).)
    if (profiles.size === 0) {
      throw new MediaError('nothing_to_fix', 'Nothing to fix for these channels: the file either passes or has a problem no fix can solve.');
    }
    const list = [...profiles];
    const rows = await this.#inWorkspace(workspaceId, async (trx) => {
      await trx
        .insertInto('rendition')
        .values(list.map((profile) => ({ workspace_id: workspaceId, asset_id: asset.id, profile, status: 'pending' as const })))
        .onConflict((oc) => oc.columns(['asset_id', 'profile']).doNothing())
        .execute();
      // Redo failed renditions, and ready ones that no longer pass the current rules (platform data changed).
      const existing = await trx.selectFrom('rendition').selectAll().where('asset_id', '=', asset.id).where('profile', 'in', list).execute();
      const redo = existing
        .filter((r) => {
          if (r.status === 'failed') return true;
          if (r.status !== 'ready') return false;
          const p = mediaFixProfile(r.profile);
          return !p || !allPass(evaluateForProfile(p, { kind: asset.kind, bytes: r.bytes ?? 0, probe: parseProbe(r.probe) }));
        })
        .map((r) => r.id);
      if (redo.length) {
        await trx.updateTable('rendition').set({ status: 'pending', error: null }).where('id', 'in', redo).where('status', 'in', ['failed', 'ready']).execute();
      }
      return trx.selectFrom('rendition').selectAll().where('asset_id', '=', asset.id).where('profile', 'in', list).orderBy('profile').execute();
    });
    for (const r of rows) if (r.status === 'pending') await this.#enqueue(r);
    return rows;
  }

  async #enqueue(r: Pick<RenditionRow, 'id' | 'workspace_id'>): Promise<boolean> {
    const boss = this.#boss;
    if (!boss) {
      this.#log.warn({ rendition_id: r.id }, 'cc.media queue not available: the rendition stays pending until the media workers start');
      return false;
    }
    const data: MediaJobData = { workspaceId: r.workspace_id, renditionId: r.id };
    await boss.send(QUEUE_NAMES.media, data);
    return true;
  }

  /**
   * The body of a `cc.media` job: claims a pending rendition, renders it, probes and re-validates
   * the output, then stores it (`ready`) or records why it failed (`failed`). Returns the updated
   * row, or null when the rendition was not pending (already done, or claimed elsewhere).
   */
  async processRendition(workspaceId: string, renditionId: string, signal?: AbortSignal): Promise<RenditionRow | null> {
    const db = this.#worker;
    const claimed = await db
      .updateTable('rendition')
      .set({ status: 'processing', error: null })
      .where('workspace_id', '=', workspaceId)
      .where('id', '=', renditionId)
      .where('status', '=', 'pending')
      .returningAll()
      .executeTakeFirst();
    if (!claimed) return null;
    const log = this.#log.child({ rendition_id: claimed.id, asset_id: claimed.asset_id, profile: claimed.profile });
    let tmpOut: string | null = null;

    const finishFailed = async (message: string): Promise<RenditionRow | null> => {
      const row = await db
        .updateTable('rendition')
        .set({ status: 'failed', error: message.slice(0, 500) })
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', claimed.id)
        .where('status', '=', 'processing')
        .returningAll()
        .executeTakeFirst();
      return row ?? null;
    };

    try {
      const asset = await db.selectFrom('asset').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', claimed.asset_id).executeTakeFirst();
      if (!asset || asset.status !== 'ready') return await finishFailed('The original file is not available.');
      const profile: MediaFixProfile | null = mediaFixProfile(claimed.profile);
      if (!profile || profile.kind !== asset.kind) return await finishFailed(`Unknown fix profile ${claimed.profile} for this file.`);
      const probe = parseProbe(asset.probe);
      if (!probe || probe.kind !== asset.kind) return await finishFailed('The original file has no usable probe data.');
      const input = this.storage.resolveKey(asset.storage_key);
      tmpOut = await this.storage.tmpPath(profile.ext);
      const started = Date.now();

      let outProbe: MediaProbe;
      if (probe.kind === 'image') {
        const r = await fixImage({
          tools: this.#tools,
          input,
          probe,
          rules: profile.rules as ImageRules,
          output: tmpOut,
          tmpPath: (ext) => this.storage.tmpPath(ext),
          ...(signal ? { signal } : {}),
        });
        outProbe = await probeImage(this.#tools, tmpOut, { detected: null });
        log.info({ quality: r.quality, width: r.target.width, height: r.target.height, padded: r.target.padded, ms: Date.now() - started }, 'image fixed');
      } else {
        const caps = await this.capabilities();
        const r = await fixVideo({ tools: this.#tools, caps, input, probe, rules: profile.rules as VideoRules, output: tmpOut, ...(signal ? { signal } : {}) });
        outProbe = await probeVideo(this.#tools, tmpOut, { ...(signal ? { signal } : {}) });
        if (r.toneMapSkipped) log.warn('HDR video re-encoded without tone mapping (ffmpeg lacks zscale/tonemap)');
        log.info({ method: r.plan.method, copyVideo: r.plan.copyVideo, copyAudio: r.plan.copyAudio, toneMap: r.plan.toneMap, ms: Date.now() - started }, 'video fixed');
      }
      const outBytes = (await stat(tmpOut)).size;
      const check = evaluateForProfile(profile, { kind: asset.kind, bytes: outBytes, probe: outProbe });
      if (!allPass(check)) {
        const why = check.filter((c) => c.status !== 'pass').map((c) => c.message);
        log.warn({ rules: check.filter((c) => c.status !== 'pass').map((c) => c.rule) }, 'fixed copy still fails the rules');
        return await finishFailed(`The fixed copy still does not meet the rules: ${why.join(' ')}`);
      }
      const key = this.storage.renditionKey(asset.id, profile.profile, profile.ext);
      await this.storage.place(tmpOut, key, { replace: true });
      tmpOut = null;
      const done = await db
        .updateTable('rendition')
        .set({ status: 'ready', storage_key: key, mime: profile.mime, bytes: outBytes, probe: toJson(outProbe), error: null })
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', claimed.id)
        .where('status', '=', 'processing')
        .returningAll()
        .executeTakeFirst();
      if (!done) {
        // The asset (and with it the rendition) was deleted meanwhile.
        await this.storage.remove(key);
        return null;
      }
      return done;
    } catch (err) {
      const aborted = signal?.aborted === true || (err instanceof ToolError && err.reason === 'aborted');
      if (aborted) {
        // Stopped (shutdown): leave it for the next start.
        await db
          .updateTable('rendition')
          .set({ status: 'pending' })
          .where('workspace_id', '=', workspaceId)
          .where('id', '=', claimed.id)
          .where('status', '=', 'processing')
          .execute()
          .catch(() => undefined);
        log.info('rendition interrupted; it will run again on the next start');
        return null;
      }
      log.error({ err, stderr: err instanceof ToolError ? err.stderrTail.slice(-2000) : undefined }, 'rendition failed');
      return await finishFailed(fixErrorMessage(err)).catch(() => null);
    } finally {
      if (tmpOut) await rm(tmpOut, { force: true });
    }
  }

  // ------------------------------------------------------------------------------------------------
  // Delete
  // ------------------------------------------------------------------------------------------------

  async deleteAsset(workspaceId: string, assetId: string): Promise<void> {
    const deleted = await this.#inWorkspace(workspaceId, async (trx) => {
      const asset = await trx.selectFrom('asset').select(['id', 'sha256', 'storage_key']).where('id', '=', assetId).executeTakeFirst();
      if (!asset) throw new MediaError('not_found', 'Media not found.');
      if (asset.sha256) await lockContent(trx, asset.sha256);
      const nonTerminal = [...TERMINAL_STATES];
      const viaPiece = await trx
        .selectFrom('piece_asset as pa')
        .innerJoin('delivery as d', (j) => j.onRef('d.workspace_id', '=', 'pa.workspace_id').onRef('d.piece_id', '=', 'pa.piece_id'))
        .select('d.id')
        .where('pa.asset_id', '=', asset.id)
        .where('d.state', 'not in', nonTerminal)
        .limit(1)
        .executeTakeFirst();
      const viaPart = viaPiece
        ? undefined
        : await trx
            .selectFrom('part_asset as pt')
            .innerJoin('part as p', (j) => j.onRef('p.workspace_id', '=', 'pt.workspace_id').onRef('p.id', '=', 'pt.part_id'))
            .innerJoin('delivery as d', (j) => j.onRef('d.workspace_id', '=', 'p.workspace_id').onRef('d.id', '=', 'p.delivery_id'))
            .select('d.id')
            .where('pt.asset_id', '=', asset.id)
            .where('d.state', 'not in', nonTerminal)
            .limit(1)
            .executeTakeFirst();
      if (viaPiece || viaPart) throw new MediaError('asset_in_use', 'This file is used by a post that is not finished yet. Cancel or finish that post first.');
      const anyRef =
        (await trx.selectFrom('piece_asset').select('id').where('asset_id', '=', asset.id).limit(1).executeTakeFirst()) ??
        (await trx.selectFrom('part_asset').select('id').where('asset_id', '=', asset.id).limit(1).executeTakeFirst());
      if (anyRef) throw new MediaError('asset_in_history', 'This file belongs to past posts and is kept for their history.');
      const renditionKeys = (await trx.selectFrom('rendition').select('storage_key').where('asset_id', '=', asset.id).execute())
        .map((r) => r.storage_key)
        .filter((k): k is string => k !== null);
      try {
        await trx.deleteFrom('asset').where('id', '=', asset.id).execute();
      } catch (err) {
        if ((err as { code?: string }).code === '23503') {
          throw new MediaError('asset_in_use', 'This file is used by a post. Cancel or finish that post first.', { cause: err });
        }
        throw err;
      }
      return { ...asset, renditionKeys };
    });

    // Files: renditions belong to this asset only; the original may be shared by identical uploads
    // in other workspaces, so it goes only when no asset row references it any more. That one
    // cross-workspace question is answered by a narrow SECURITY DEFINER function (migration 0004), so
    // this request handler stays on the app role (RLS) instead of the BYPASSRLS worker role.
    for (const key of deleted.renditionKeys) await this.storage.remove(key);
    await this.storage.removeDir(this.storage.renditionDir(deleted.id)).catch(() => undefined);
    if (deleted.sha256) {
      const sha = deleted.sha256;
      await this.#deps.dbs.app.transaction().execute(async (trx) => {
        await lockContent(trx, sha);
        const ref = await sql<{ used: boolean }>`select cc_storage_key_referenced(${deleted.storage_key}) as used`.execute(trx);
        const other = ref.rows[0]?.used === true;
        if (!other && !(await this.storage.remove(deleted.storage_key))) {
          this.#log.warn({ asset_id: deleted.id }, 'could not remove the media file (it may be open); it will stay on disk');
        }
      });
    }
    this.#log.info({ asset_id: deleted.id }, 'media deleted');
  }

  // ------------------------------------------------------------------------------------------------
  // Connector helpers
  // ------------------------------------------------------------------------------------------------

  helpersFor(workspaceId: string): MediaHelpers {
    return {
      openStream: async (ref, range) => (await this.openStream(workspaceId, ref, range)).stream,
      size: async (ref) => (await this.#target(workspaceId, ref)).size,
      publicUrl: (ref, ttlSeconds) => this.publicUrl(workspaceId, ref, ttlSeconds),
    };
  }

  // ------------------------------------------------------------------------------------------------
  // Workers
  // ------------------------------------------------------------------------------------------------

  async startWorkers(boss: PgBoss): Promise<void> {
    this.#boss = boss;
    this.#stop = new AbortController();
    await this.storage.ensureRoot();
    const swept = await this.storage.sweepTmp(TMP_MAX_AGE_MS);
    if (swept) this.#log.info({ swept }, 'removed stale temporary media files');
    const caps = await this.capabilities();
    if (!caps.ffmpeg || !caps.ffprobe || !caps.libx264 || !caps.toneMap) this.#log.warn({ detail: caps.detail }, 'media tools incomplete');

    // Recovery: single process (M1), so anything `processing` was interrupted by a stop or crash.
    await this.#worker.updateTable('rendition').set({ status: 'pending' }).where('status', '=', 'processing').execute();
    const pending = await this.#worker.selectFrom('rendition').select(['id', 'workspace_id']).where('status', '=', 'pending').execute();

    await boss.work<MediaJobData>(QUEUE_NAMES.media, { batchSize: 1, localConcurrency: 1, pollingIntervalSeconds: 2 }, async (jobs: Job<MediaJobData>[]) => {
      for (const job of jobs) {
        const run = this.#runJob(job);
        this.#activeJobs.add(run);
        try {
          await run;
        } finally {
          this.#activeJobs.delete(run);
        }
      }
    });
    this.#workerRunning = true;
    for (const r of pending) await this.#enqueue(r);
    this.#log.info({ requeued: pending.length }, 'media workers started');
  }

  async #runJob(job: Job<MediaJobData>): Promise<void> {
    const parsed = mediaJobDataSchema.safeParse(job.data);
    if (!parsed.success) {
      this.#log.error({ job_id: job.id }, 'cc.media job with invalid data ignored');
      return;
    }
    const signal = AbortSignal.any([job.signal, this.#stop.signal]);
    await this.processRendition(parsed.data.workspaceId, parsed.data.renditionId, signal);
  }

  async stopWorkers(): Promise<void> {
    if (!this.#workerRunning) return;
    this.#workerRunning = false;
    this.#stop.abort();
    await Promise.allSettled([...this.#activeJobs]);
    try {
      await this.#boss?.offWork(QUEUE_NAMES.media, { wait: false });
    } catch (err) {
      this.#log.warn({ err }, 'could not stop the cc.media worker cleanly');
    }
  }

  status(): { ok: boolean; detail: string } {
    const caps = this.#caps;
    if (!this.#workerRunning) return { ok: false, detail: caps ? `media workers not started; ${caps.detail}` : 'media workers not started' };
    if (!caps) return { ok: false, detail: 'checking media tools' };
    const ok = caps.ffmpeg && caps.ffprobe;
    return { ok, detail: caps.detail };
  }
}

export function createMediaService(deps: MediaServiceDeps): LocalMediaService {
  return new LocalMediaService(deps);
}

/** Sniffs a stored file (doctor / tests). */
export { sniffFile };
