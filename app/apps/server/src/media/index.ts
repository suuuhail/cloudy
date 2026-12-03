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
 * Database (MariaDB): there is no row-level security, so every statement on a tenant table carries
 * its own `workspace_id` condition. Four statements look across workspaces on purpose and are
 * wrapped in acrossWorkspaces(): the two recovery statements of `startWorkers()` and the two
 * lookups that ask whether a stored file is still referenced by any row.
 *
 * Work on one content hash (finishing an upload, deleting a file) is serialised by a named lock
 * (`#withContentLock`). Nothing slow runs inside a transaction: the upload needs none, and the
 * transactions of delete and requestFix only talk to the database.
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import type { Kysely } from 'kysely';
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
import { isDeadlock, isDuplicateKey, isForeignKeyViolation } from '../db/errors';
import { acrossWorkspaces, retryOnDeadlock, toJson, withNamedLock, type Databases, type NamedLock, type Queryable } from '../db/index';
import type { AssetRow, ChannelRow, DB, RenditionRow } from '../db/types';
import { holdLock, lockIsHeld, renditionLockPurpose, type HeldLock } from '../engine/liveness';
import { enqueueTask, QUEUE_DEFINITIONS, QUEUE_NAMES, QueueWorker } from '../engine/queues';
import type { Logger } from '../log';
import type { Vault } from '../vault/index';
import { resolveMediaToolPaths } from './bundled-tools';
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
  /**
   * Removes the bytes of an asset (its file and fixed copies) and keeps the row, with `freed_at`,
   * as the record of the posts that had it (ADR 0018). Refuses (409 asset_in_use) while a post
   * that is not finished has it. A freed asset is freed again without error. Returns the bytes freed.
   */
  freeAsset(workspaceId: string, assetId: string): Promise<{ freedBytes: number }>;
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
  /** Starts the `cc.media` worker (concurrency 1). */
  startWorkers(): Promise<void>;
  /** `finishRunning`: stop claiming, but let the conversion that is running finish (the cron publisher). */
  stopWorkers(opts?: { finishRunning?: boolean }): Promise<void>;
  status(): MediaHealth;
}

export interface MediaServiceDeps {
  config: Config;
  dbs: Databases;
  log: Logger;
  vault: Vault;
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

/** How long finishing an upload or a delete waits for the lock on its content hash. */
const CONTENT_LOCK_WAIT_MS = 30_000;

/**
 * Is a stored file still referenced by an asset or rendition row of ANY workspace? Identical
 * uploads in two workspaces share one file on disk, so this question has no workspace filter.
 * Real rows are selected (no EXISTS), so no 0/1 has to be decoded.
 * Freed assets do not count: their bytes are gone (ADR 0018).
 */
async function storageKeyReferenced(db: Queryable, key: string): Promise<boolean> {
  // A freed asset (ADR 0018) no longer has its file: it does not keep the file on disk.
  const a = await acrossWorkspaces({ reason: 'media: is a stored file still referenced by an asset of any workspace', tables: ['asset'] }, () =>
    db.selectFrom('asset').select('id').where('storage_key', '=', key).where('freed_at', 'is', null).limit(1).execute(),
  );
  if (a.length > 0) return true;
  const r = await acrossWorkspaces({ reason: 'media: is a stored file still referenced by a rendition of any workspace', tables: ['rendition'] }, () =>
    db.selectFrom('rendition').select('id').where('storage_key', '=', key).limit(1).execute(),
  );
  return r.length > 0;
}

/**
 * Does a post that is not finished (its delivery is not in a terminal state) have this asset,
 * through its piece or one of its parts? The rule that keeps a file a post still needs.
 */
export async function waitingPostHas(db: Queryable, workspaceId: string, assetId: string): Promise<boolean> {
  const finished = [...TERMINAL_STATES];
  const viaPiece = await db
    .selectFrom('piece_asset as pa')
    .innerJoin('delivery as d', (j) => j.onRef('d.workspace_id', '=', 'pa.workspace_id').onRef('d.piece_id', '=', 'pa.piece_id'))
    .select('d.id')
    .where('pa.workspace_id', '=', workspaceId)
    .where('d.workspace_id', '=', workspaceId)
    .where('pa.asset_id', '=', assetId)
    .where('d.state', 'not in', finished)
    .limit(1)
    .executeTakeFirst();
  if (viaPiece) return true;
  const viaPart = await db
    .selectFrom('part_asset as pt')
    .innerJoin('part as p', (j) => j.onRef('p.workspace_id', '=', 'pt.workspace_id').onRef('p.id', '=', 'pt.part_id'))
    .innerJoin('delivery as d', (j) => j.onRef('d.workspace_id', '=', 'p.workspace_id').onRef('d.id', '=', 'p.delivery_id'))
    .select('d.id')
    .where('pt.workspace_id', '=', workspaceId)
    .where('p.workspace_id', '=', workspaceId)
    .where('d.workspace_id', '=', workspaceId)
    .where('pt.asset_id', '=', assetId)
    .where('d.state', 'not in', finished)
    .limit(1)
    .executeTakeFirst();
  return viaPart !== undefined;
}

/**
 * Was a file of this post freed (ADR 0018)? Then it cannot be published again: "Publish now" on a
 * missed post answers 409 media_freed instead of failing later.
 */
export async function deliveryHasFreedFile(db: Queryable, workspaceId: string, deliveryId: string): Promise<boolean> {
  const viaPiece = await db
    .selectFrom('delivery as d')
    .innerJoin('piece_asset as pa', (j) => j.onRef('pa.workspace_id', '=', 'd.workspace_id').onRef('pa.piece_id', '=', 'd.piece_id'))
    .innerJoin('asset as a', (j) => j.onRef('a.workspace_id', '=', 'pa.workspace_id').onRef('a.id', '=', 'pa.asset_id'))
    .select('a.id')
    .where('d.workspace_id', '=', workspaceId)
    .where('pa.workspace_id', '=', workspaceId)
    .where('a.workspace_id', '=', workspaceId)
    .where('d.id', '=', deliveryId)
    .where('a.freed_at', 'is not', null)
    .limit(1)
    .executeTakeFirst();
  if (viaPiece) return true;
  const viaPart = await db
    .selectFrom('part as p')
    .innerJoin('part_asset as pt', (j) => j.onRef('pt.workspace_id', '=', 'p.workspace_id').onRef('pt.part_id', '=', 'p.id'))
    .innerJoin('asset as a', (j) => j.onRef('a.workspace_id', '=', 'pt.workspace_id').onRef('a.id', '=', 'pt.asset_id'))
    .select('a.id')
    .where('p.workspace_id', '=', workspaceId)
    .where('pt.workspace_id', '=', workspaceId)
    .where('a.workspace_id', '=', workspaceId)
    .where('p.delivery_id', '=', deliveryId)
    .where('a.freed_at', 'is not', null)
    .limit(1)
    .executeTakeFirst();
  return viaPart !== undefined;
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
  #queue: QueueWorker<MediaJobData> | undefined;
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
    this.#tools = resolveMediaToolPaths(deps.config);
    this.#urlKey = deps.vault.deriveKey('media-url');
    this.#now = deps.now ?? (() => new Date());
  }

  // ------------------------------------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------------------------------------

  /** Request-side handle. Every statement on it names its workspace. */
  get #app(): Kysely<DB> {
    return this.#deps.dbs.app;
  }

  get #worker(): Kysely<DB> {
    return this.#deps.dbs.worker;
  }

  /**
   * Serialises work on one content hash (finishing an upload against deleting the file), across
   * workspaces and processes. The lock sits on a connection of its own and is released after
   * `fn` returns, so after everything `fn` committed is visible to the next holder.
   */
  async #withContentLock<T>(sha256: string, fn: (lock: NamedLock) => Promise<T>): Promise<T> {
    // 32 hex characters keep the lock name short; two files sharing them would only wait for each other.
    const held = await withNamedLock(this.#app, `media.${sha256.slice(0, 32)}`, fn, { waitMs: CONTENT_LOCK_WAIT_MS });
    if (!held.acquired) throw new MediaError('workers_unavailable', 'This file is busy. Try again in a moment.');
    return held.value;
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
      const db = this.#app;
      const findBySha = (): Promise<AssetRow | undefined> =>
        // A freed asset (ADR 0018) is never reused: the upload makes a new asset.
        db.selectFrom('asset').selectAll().where('workspace_id', '=', input.workspaceId).where('sha256', '=', sha256).where('freed_at', 'is', null).executeTakeFirst();
      const existing = await findBySha();
      if (existing) return { asset: existing, deduplicated: true };

      const probe = await probeFile(this.#tools, tmp, detected, input.signal);

      // Under the content lock, and with no transaction: the file is moved into place between
      // two single statements, so no database connection waits on the disk.
      return await this.#withContentLock(sha256, async (lock) => {
        const again = await findBySha();
        if (again) return { asset: again, deduplicated: true };
        lock.throwIfLost();
        await this.storage.place(tmp, storageKey);
        let asset: AssetRow;
        try {
          asset = await db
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
        } catch (err) {
          // Backstop asset_ws_sha_uq: a lost race shows as duplicate key or as deadlock. Nothing of
          // ours was written; the winner's row is the asset.
          if (!isDuplicateKey(err) && !isDeadlock(err)) throw err;
          const winner = await findBySha();
          if (!winner) throw err;
          return { asset: winner, deduplicated: true };
        }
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
    return (await this.#app.selectFrom('asset').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', assetId).executeTakeFirst()) ?? null;
  }

  async listRenditions(workspaceId: string, assetId: string): Promise<RenditionRow[]> {
    return this.#app
      .selectFrom('rendition')
      .selectAll()
      .where('workspace_id', '=', workspaceId)
      .where('asset_id', '=', assetId)
      .orderBy('created_at')
      .orderBy('profile')
      .execute();
  }

  /** Storage key, MIME type and size of a ready asset or rendition; MediaError('not_found') otherwise. */
  async #target(workspaceId: string, ref: MediaRef): Promise<{ path: string; mime: string; size: number; etag: string }> {
    const db = this.#app;
    // Two indexed point reads, no transaction (this runs for every /m/:token request and upload chunk).
    const row = await (async () => {
      const asset = await db
        .selectFrom('asset')
        .select(['id', 'storage_key', 'mime', 'sha256', 'status', 'freed_at'])
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', ref.assetId)
        .executeTakeFirst();
      if (!asset || asset.status !== 'ready') return null;
      if (asset.freed_at) return 'freed' as const;
      if (!ref.renditionId) return { key: asset.storage_key, mime: asset.mime, etag: `"${asset.sha256 ?? asset.id}"` };
      const r = await db
        .selectFrom('rendition')
        .select(['id', 'storage_key', 'mime', 'status', 'updated_at'])
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', ref.renditionId)
        .where('asset_id', '=', asset.id)
        .executeTakeFirst();
      if (!r || r.status !== 'ready' || !r.storage_key) return null;
      return { key: r.storage_key, mime: r.mime ?? 'application/octet-stream', etag: `"r-${r.id}-${r.updated_at.getTime()}"` };
    })();
    if (!row) throw new MediaError('not_found', 'Media not found.');
    if (row === 'freed') throw new MediaError('media_freed', 'This file was removed from the server. Its posts keep their record.');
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
    const db = this.#app;
    const asset = await db.selectFrom('asset').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', assetId).executeTakeFirst();
    if (!asset) throw new MediaError('not_found', 'Media not found.');
    const channels = await db
      .selectFrom('channel')
      .select(['id', 'connector_id'])
      .where('workspace_id', '=', workspaceId)
      .where('deleted_at', 'is', null)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    const renditions = await db.selectFrom('rendition').selectAll().where('workspace_id', '=', workspaceId).where('asset_id', '=', assetId).execute();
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
    const db = this.#app;
    const { assets, renditions } = ids.length
      ? {
          assets: await db.selectFrom('asset').selectAll().where('workspace_id', '=', workspaceId).where('id', 'in', ids).execute(),
          renditions: await db.selectFrom('rendition').selectAll().where('workspace_id', '=', workspaceId).where('asset_id', 'in', ids).execute(),
        }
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
    const db = this.#app;
    const asset = await db.selectFrom('asset').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', assetId).executeTakeFirst();
    if (!asset) throw new MediaError('not_found', 'Media not found.');
    const channels = wanted.length
      ? await db
          .selectFrom('channel')
          .select(['id', 'connector_id'])
          .where('workspace_id', '=', workspaceId)
          .where('id', 'in', wanted)
          .where('deleted_at', 'is', null)
          .execute()
      : [];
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
    // Database work only, and nothing has happened yet that a second run could repeat: safe to run
    // again when InnoDB picks it as a deadlock victim (two requests for the same fix).
    const rows = await retryOnDeadlock(db, async (trx) => {
      const mine = () =>
        trx.selectFrom('rendition').selectAll().where('workspace_id', '=', workspaceId).where('asset_id', '=', asset.id).where('profile', 'in', list);
      const have = new Set((await mine().execute()).map((r) => r.profile));
      for (const profile of list) {
        if (have.has(profile)) continue;
        try {
          await trx.insertInto('rendition').values({ workspace_id: workspaceId, asset_id: asset.id, profile, status: 'pending' }).execute();
        } catch (err) {
          // Cached per (asset, profile): another request made the row a moment ago. Anything else
          // (a failed check, a deleted asset) is a real error; INSERT IGNORE would hide it.
          if (!isDuplicateKey(err)) throw err;
        }
      }
      // Redo failed renditions, and ready ones that no longer pass the current rules (platform data changed).
      const existing = await mine().execute();
      const redo = existing
        .filter((r) => {
          if (r.status === 'failed') return true;
          if (r.status !== 'ready') return false;
          const p = mediaFixProfile(r.profile);
          return !p || !allPass(evaluateForProfile(p, { kind: asset.kind, bytes: r.bytes ?? 0, probe: parseProbe(r.probe) }));
        })
        .map((r) => r.id);
      if (redo.length) {
        await trx
          .updateTable('rendition')
          .set({ status: 'pending', error: null })
          .where('workspace_id', '=', workspaceId)
          .where('id', 'in', redo)
          .where('status', 'in', ['failed', 'ready'])
          .execute();
      }
      const after = await mine().orderBy('profile').execute();
      // The job commits together with the rows it is for.
      for (const r of after) if (r.status === 'pending') await this.#enqueue(trx, r);
      return after;
    });
    this.#queue?.poke();
    return rows;
  }

  /**
   * Queues the `cc.media` job of a pending rendition on `db` (the transaction that made the
   * rendition pending, when there is one). One waiting job per rendition: a second request is a
   * no-op (false). The job holds ids only.
   */
  async #enqueue(db: Queryable, r: Pick<RenditionRow, 'id' | 'workspace_id'>): Promise<boolean> {
    const data: MediaJobData = { workspaceId: r.workspace_id, renditionId: r.id };
    const id = await enqueueTask(db, QUEUE_NAMES.media, { workspaceId: r.workspace_id, dedupeKey: `rendition:${r.id}`, data, runAt: new Date() });
    return id !== null;
  }

  /**
   * The body of a `cc.media` job: claims a pending rendition, renders it, probes and re-validates
   * the output, then stores it (`ready`) or records why it failed (`failed`). Returns the updated
   * row, or null when the rendition was not pending (already done, or claimed elsewhere).
   *
   * While it works it holds the lock `rendition.<id>` on a connection of its own (liveness.ts):
   * a second process cannot convert the same rendition at the same time, and a media worker that
   * starts can tell a conversion that is under way from one whose worker died.
   */
  async processRendition(workspaceId: string, renditionId: string, signal?: AbortSignal): Promise<RenditionRow | null> {
    let lock: HeldLock | null = null;
    try {
      lock = await holdLock(this.#worker, renditionLockPurpose(renditionId));
      // Another worker is converting it right now.
      if (!lock) return null;
    } catch (err) {
      // No lock connection to be had: convert anyway. The compare-and-set steps below still keep
      // the row right; only the "is it under way?" answer for other processes is missing.
      this.#log.warn({ err, rendition_id: renditionId }, 'could not take the rendition lock; converting without it');
    }
    try {
      return await this.#convertRendition(workspaceId, renditionId, signal);
    } finally {
      await lock?.release().catch(() => undefined);
    }
  }

  async #convertRendition(workspaceId: string, renditionId: string, signal?: AbortSignal): Promise<RenditionRow | null> {
    const db = this.#worker;
    // MariaDB has no UPDATE … RETURNING: compare-and-set, then read the row by workspace and id.
    const readRendition = (): Promise<RenditionRow | undefined> =>
      db.selectFrom('rendition').selectAll().where('workspace_id', '=', workspaceId).where('id', '=', renditionId).executeTakeFirst();
    const claim = await db
      .updateTable('rendition')
      .set({ status: 'processing', error: null })
      .where('workspace_id', '=', workspaceId)
      .where('id', '=', renditionId)
      .where('status', '=', 'pending')
      .executeTakeFirst();
    if (claim.numUpdatedRows !== 1n) return null;
    const claimed = await readRendition();
    // The asset (and with it the rendition) was deleted in between.
    if (!claimed) return null;
    const log = this.#log.child({ rendition_id: claimed.id, asset_id: claimed.asset_id, profile: claimed.profile });
    let tmpOut: string | null = null;

    const finishFailed = async (message: string): Promise<RenditionRow | null> => {
      const res = await db
        .updateTable('rendition')
        .set({ status: 'failed', error: message.slice(0, 500) })
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', claimed.id)
        .where('status', '=', 'processing')
        .executeTakeFirst();
      if (res.numUpdatedRows !== 1n) return null;
      return (await readRendition()) ?? null;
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
      const stored = await db
        .updateTable('rendition')
        .set({ status: 'ready', storage_key: key, mime: profile.mime, bytes: outBytes, probe: toJson(outProbe), error: null })
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', claimed.id)
        .where('status', '=', 'processing')
        .executeTakeFirst();
      if (stored.numUpdatedRows !== 1n) {
        // The asset (and with it the rendition) was deleted meanwhile: remove the file. But never
        // the file of a rendition that is `ready` under this key (another worker finished the same
        // conversion first): the row must keep its file, and is made to describe the one in place.
        const current = await readRendition();
        if (current?.status === 'ready' && current.storage_key === key) {
          await db
            .updateTable('rendition')
            .set({ mime: profile.mime, bytes: outBytes, probe: toJson(outProbe) })
            .where('workspace_id', '=', workspaceId)
            .where('id', '=', claimed.id)
            .where('status', '=', 'ready')
            .where('storage_key', '=', key)
            .execute();
          return null;
        }
        await this.storage.remove(key);
        return null;
      }
      // (Deleted between the update and this read: deleteAsset removes the file itself.)
      return (await readRendition()) ?? null;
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
    const db = this.#app;
    const head = await db.selectFrom('asset').select(['id', 'sha256']).where('workspace_id', '=', workspaceId).where('id', '=', assetId).executeTakeFirst();
    if (!head) throw new MediaError('not_found', 'Media not found.');
    // One content lock from the row delete to the file delete (a hash never changes once set), so
    // an upload of the same file cannot slip in between and lose its file.
    if (head.sha256) await this.#withContentLock(head.sha256, (lock) => this.#deleteAsset(workspaceId, assetId, lock));
    else await this.#deleteAsset(workspaceId, assetId, null);
    this.#log.info({ asset_id: head.id }, 'media deleted');
  }

  async #deleteAsset(workspaceId: string, assetId: string, lock: NamedLock | null): Promise<void> {
    // Database work only; a MediaError ends it at once (only deadlock and lock wait are retried).
    const deleted = await retryOnDeadlock(this.#app, async (trx) => {
      const asset = await trx
        .selectFrom('asset')
        .select(['id', 'sha256', 'storage_key'])
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', assetId)
        .executeTakeFirst();
      if (!asset) throw new MediaError('not_found', 'Media not found.');
      const nonTerminal = [...TERMINAL_STATES];
      const viaPiece = await trx
        .selectFrom('piece_asset as pa')
        .innerJoin('delivery as d', (j) => j.onRef('d.workspace_id', '=', 'pa.workspace_id').onRef('d.piece_id', '=', 'pa.piece_id'))
        .select('d.id')
        .where('pa.workspace_id', '=', workspaceId)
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
            .where('pt.workspace_id', '=', workspaceId)
            .where('pt.asset_id', '=', asset.id)
            .where('d.state', 'not in', nonTerminal)
            .limit(1)
            .executeTakeFirst();
      if (viaPiece || viaPart) throw new MediaError('asset_in_use', 'This file is used by a post that is not finished yet. Cancel or finish that post first.');
      const anyRef =
        (await trx.selectFrom('piece_asset').select('id').where('workspace_id', '=', workspaceId).where('asset_id', '=', asset.id).limit(1).executeTakeFirst()) ??
        (await trx.selectFrom('part_asset').select('id').where('workspace_id', '=', workspaceId).where('asset_id', '=', asset.id).limit(1).executeTakeFirst());
      if (anyRef) throw new MediaError('asset_in_history', 'This file belongs to past posts and is kept for their history.');
      const renditionKeys = (await trx.selectFrom('rendition').select('storage_key').where('workspace_id', '=', workspaceId).where('asset_id', '=', asset.id).execute())
        .map((r) => r.storage_key)
        .filter((k): k is string => k !== null);
      try {
        await trx.deleteFrom('asset').where('workspace_id', '=', workspaceId).where('id', '=', asset.id).execute();
      } catch (err) {
        // A row that still points at the asset or one of its renditions (errno 1451 / 1452).
        if (isForeignKeyViolation(err)) {
          throw new MediaError('asset_in_use', 'This file is used by a post. Cancel or finish that post first.', { cause: err });
        }
        throw err;
      }
      return { ...asset, renditionKeys };
    });

    // Files: renditions belong to this asset only; the original may be shared by identical uploads
    // in other workspaces, so it goes only when no row of any workspace references it any more
    // (storageKeyReferenced, the one deliberate cross-workspace question), asked under the content
    // lock that an upload of the same file would also need.
    for (const key of deleted.renditionKeys) await this.storage.remove(key);
    await this.storage.removeDir(this.storage.renditionDir(deleted.id)).catch(() => undefined);
    if (!deleted.sha256) return;
    if (!lock || lock.lost) {
      // Without the lock an upload of the same file may be storing its row right now: keep the file.
      this.#log.warn({ asset_id: deleted.id }, 'the content lock was lost while deleting; the media file stays on disk');
      return;
    }
    if (await storageKeyReferenced(this.#app, deleted.storage_key)) return;
    if (lock.lost || !(await this.storage.remove(deleted.storage_key))) {
      this.#log.warn({ asset_id: deleted.id }, 'could not remove the media file (it may be open); it will stay on disk');
    }
  }

  // ------------------------------------------------------------------------------------------------
  // Free (ADR 0018): the bytes go, the row stays as its posts' record
  // ------------------------------------------------------------------------------------------------

  async freeAsset(workspaceId: string, assetId: string): Promise<{ freedBytes: number }> {
    const head = await this.#app.selectFrom('asset').select(['id', 'sha256']).where('workspace_id', '=', workspaceId).where('id', '=', assetId).executeTakeFirst();
    if (!head) throw new MediaError('not_found', 'Media not found.');
    const freedBytes = head.sha256
      ? await this.#withContentLock(head.sha256, (lock) => this.#freeAsset(workspaceId, assetId, lock))
      : await this.#freeAsset(workspaceId, assetId, null);
    if (freedBytes > 0) this.#log.info({ asset_id: head.id, bytes: freedBytes }, 'media freed');
    return { freedBytes };
  }

  async #freeAsset(workspaceId: string, assetId: string, lock: NamedLock | null): Promise<number> {
    // The check and the mark in one transaction, under the content lock, as the delete does; the
    // files are removed after commit.
    const freed = await retryOnDeadlock(this.#app, async (trx) => {
      const asset = await trx
        .selectFrom('asset')
        .select(['id', 'sha256', 'storage_key', 'bytes', 'freed_at'])
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', assetId)
        .forUpdate()
        .executeTakeFirst();
      if (!asset) throw new MediaError('not_found', 'Media not found.');
      if (asset.freed_at) return null;
      if (await waitingPostHas(trx, workspaceId, asset.id)) {
        throw new MediaError('asset_in_use', 'This file is used by a post that is not finished yet. Cancel or finish that post first.');
      }
      const renditions = await trx.selectFrom('rendition').select(['storage_key', 'bytes']).where('workspace_id', '=', workspaceId).where('asset_id', '=', asset.id).execute();
      await trx.updateTable('asset').set({ freed_at: this.#now(), free_requested_at: null }).where('workspace_id', '=', workspaceId).where('id', '=', asset.id).execute();
      return {
        ...asset,
        renditionKeys: renditions.map((r) => r.storage_key).filter((k): k is string => k !== null),
        bytes: Number(asset.bytes) + renditions.reduce((n, r) => n + Number(r.bytes ?? 0), 0),
      };
    });
    if (!freed) return 0;

    // Files: the fixed copies belong to this asset only. The original may be shared by identical
    // uploads that still keep it (another workspace, or a newer upload of the same file in this
    // one): it goes only when no asset that keeps its bytes references it, asked under the lock.
    for (const key of freed.renditionKeys) await this.storage.remove(key);
    await this.storage.removeDir(this.storage.renditionDir(freed.id)).catch(() => undefined);
    if (!freed.sha256) return freed.bytes;
    if (!lock || lock.lost) {
      this.#log.warn({ asset_id: freed.id }, 'the content lock was lost while freeing; the media file stays on disk');
      return freed.bytes;
    }
    if (await storageKeyReferenced(this.#app, freed.storage_key)) return freed.bytes;
    if (lock.lost || !(await this.storage.remove(freed.storage_key))) {
      this.#log.warn({ asset_id: freed.id }, 'could not remove the media file (it may be open); it will stay on disk');
    }
    return freed.bytes;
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

  async startWorkers(): Promise<void> {
    if (this.#workerRunning) return;
    this.#stop = new AbortController();
    await this.storage.ensureRoot();
    const swept = await this.storage.sweepTmp(TMP_MAX_AGE_MS);
    if (swept) this.#log.info({ swept }, 'removed stale temporary media files');
    const caps = await this.capabilities();
    if (!caps.ffmpeg || !caps.ffprobe || !caps.libx264 || !caps.toneMap) this.#log.warn({ detail: caps.detail }, 'media tools incomplete');

    // Recovery: a rendition that says `processing` while nobody holds its lock was interrupted by
    // a crash (a stop puts it back itself). This is the lease of a media job (the queue never
    // hands a job out twice): a claimed job lives only in its worker's memory, so the rendition
    // row says what is left to do. A rendition whose lock is held is being converted right now,
    // by this or another process, and is left alone. Both scans serve the whole install.
    const db = this.#worker;
    const processing = await acrossWorkspaces({ reason: 'media worker start: lists the renditions of every workspace that say processing', tables: ['rendition'] }, () =>
      db.selectFrom('rendition').select(['id', 'workspace_id']).where('status', '=', 'processing').execute(),
    );
    for (const r of processing) {
      // If the server cannot say, the rendition counts as interrupted, as before.
      if (await lockIsHeld(db, renditionLockPurpose(r.id)).catch(() => false)) continue;
      await db.updateTable('rendition').set({ status: 'pending' }).where('workspace_id', '=', r.workspace_id).where('id', '=', r.id).where('status', '=', 'processing').execute();
    }
    const pending = await acrossWorkspaces({ reason: 'media worker start: lists the pending renditions of every workspace to queue their jobs', tables: ['rendition'] }, () =>
      db.selectFrom('rendition').select(['id', 'workspace_id']).where('status', '=', 'pending').execute(),
    );

    const queue = new QueueWorker<MediaJobData>({
      db,
      queues: [QUEUE_NAMES.media],
      concurrency: { [QUEUE_NAMES.media]: 1 },
      pollMs: 2000,
      handler: async (_queue, data, job) => {
        const run = this.#runJob(data, job.id);
        this.#activeJobs.add(run);
        try {
          await run;
        } finally {
          this.#activeJobs.delete(run);
        }
      },
      onError: (err, job) => this.#log.error({ err, job_id: job.id }, 'cc.media job failed'),
      onClaimError: (err) => this.#log.warn({ err }, 'cc.media job claim failed'),
    });
    this.#queue = queue;
    // One waiting job per rendition: a rendition whose job is still queued is not queued twice.
    // Queued before the worker starts: once it runs, it may already have claimed a rendition's
    // job (a claim deletes the row), and queueing that rendition again would leave a second,
    // empty job behind.
    for (const r of pending) await this.#enqueue(db, r);
    queue.start();
    this.#workerRunning = true;
    queue.poke();
    this.#log.info({ requeued: pending.length }, 'media workers started');
  }

  async #runJob(data: unknown, jobId: string): Promise<void> {
    const parsed = mediaJobDataSchema.safeParse(data);
    if (!parsed.success) {
      this.#log.error({ job_id: jobId }, 'cc.media job with invalid data ignored');
      return;
    }
    const { workspaceId, renditionId } = parsed.data;
    // Stopping: the job was claimed (its row is gone) and will not run here. Put it back, so
    // another process's worker, or the next start, finds it.
    if (this.#stop.signal.aborted) {
      await this.#requeueIfPending(workspaceId, renditionId);
      return;
    }
    // The queue gives a handler no signal; the job's time limit is ours to keep.
    const limit = AbortSignal.timeout(QUEUE_DEFINITIONS[QUEUE_NAMES.media].expireInSeconds * 1000);
    const signal = AbortSignal.any([limit, this.#stop.signal]);
    await this.processRendition(workspaceId, renditionId, signal);
    // Interrupted by the stop: the rendition is pending again and needs a job.
    if (this.#stop.signal.aborted) await this.#requeueIfPending(workspaceId, renditionId);
  }

  async #requeueIfPending(workspaceId: string, renditionId: string): Promise<void> {
    try {
      const db = this.#worker;
      const r = await db.selectFrom('rendition').select(['id', 'workspace_id', 'status']).where('workspace_id', '=', workspaceId).where('id', '=', renditionId).executeTakeFirst();
      if (r?.status === 'pending') await this.#enqueue(db, r);
    } catch (err) {
      // The next worker start queues every pending rendition again.
      this.#log.warn({ err, rendition_id: renditionId }, 'could not put the cc.media job back while stopping');
    }
  }

  async stopWorkers(opts: { finishRunning?: boolean } = {}): Promise<void> {
    if (!this.#workerRunning) return;
    this.#workerRunning = false;
    const queue = this.#queue;
    this.#queue = undefined;
    if (opts.finishRunning) {
      // The queue stops claiming and waits for its handler; a job it had already claimed runs to
      // its end (each has its own time limit). Only then is the stop signal raised.
      try {
        await queue?.stop();
      } catch (err) {
        this.#log.warn({ err }, 'could not stop the cc.media worker cleanly');
      }
      await Promise.allSettled([...this.#activeJobs]);
      this.#stop.abort();
      return;
    }
    this.#stop.abort();
    await Promise.allSettled([...this.#activeJobs]);
    try {
      await queue?.stop();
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
