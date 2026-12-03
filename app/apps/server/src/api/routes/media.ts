/**
 * Media, first-run.md §8 and §10. OWNER: media builder.
 *
 * POST   /api/media              multipart (field MEDIA_UPLOAD_FIELD = "file"), streamed with busboy into
 *                                deps.media.saveUpload() -> 201 mediaAssetResponseSchema (200 when the
 *                                workspace already had the identical file: deduplicated)
 * GET    /api/media              -> listMediaResponseSchema (the Media page: every upload, its size
 *                                with fixed copies, and whether it may be deleted; media/list.ts)
 * GET    /api/media/:id          -> mediaAssetResponseSchema (asset, renditions, validation matrix)
 * DELETE /api/media/:id          -> 204; 409 while a non-terminal delivery references it
 * POST   /api/media/:id/free     -> 204: removes the file's bytes and keeps the row for its posts'
 *                                record (ADR 0018); 409 while a post that is not finished has it
 * PUT    /api/media/settings     body mediaSettingsSchema -> mediaSettingsSchema: how many days files
 *                                stay before Cloudy removes them (ADR 0019 §3); session only
 * POST   /api/media/:id/fix      body mediaFixBodySchema -> 202 mediaFixResponseSchema
 * GET    /api/media/:id/content  authenticated bytes for previews (Range, HEAD; ?rendition=<id>)
 *
 * The public signed URL GET /m/:token lives on the media listener (media/listener.ts), not here.
 */
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { Hono } from 'hono';
import {
  displaySize,
  listMediaResponseSchema,
  MEDIA_UPLOAD_LIMITS,
  mediaAssetResponseSchema,
  mediaFixBodySchema,
  mediaFixResponseSchema,
  mediaProbeSchema,
  mediaSettingsSchema,
  type Asset,
  type Rendition,
} from '@cloudclipp/shared';
import { isUuid, withWorkspaceOn } from '../../db/index';
import type { AssetRow, RenditionRow } from '../../db/types';
import { isMediaError } from '../../media/errors';
import { listWorkspaceMedia } from '../../media/list';
import { describeStorage, storageUse } from '../../media/storage-cap';
import { serveMedia } from '../../media/http';
import { mediaSourceFor } from '../../media/listener';
import { receiveSingleFile } from '../../media/upload';
import { ProblemError, problems } from '../problem';
import type { AppDeps, AppEnv } from '../types';
import { parseJson, respond, uuidParam } from '../validate';

/** Multipart framing on top of the largest file. */
const MULTIPART_OVERHEAD_BYTES = 1024 * 1024;

const PROBLEM_TITLES: Readonly<Record<number, string>> = {
  400: 'Bad request',
  404: 'Not found',
  409: 'Conflict',
  413: 'Payload too large',
  415: 'Unsupported media type',
  416: 'Range not satisfiable',
  422: 'Unprocessable',
  503: 'Service unavailable',
};

/** MediaError -> problem+json (other errors pass through to the app error handler). */
export function mediaProblem(err: unknown): unknown {
  if (!isMediaError(err)) return err;
  return new ProblemError(err.status, PROBLEM_TITLES[err.status] ?? 'Media error', {
    detail: err.message,
    code: err.code,
    ...(err.extra ? { extra: err.extra } : {}),
  });
}

async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw mediaProblem(err);
  }
}

export function toAssetDto(row: AssetRow): Asset {
  const probe = mediaProbeSchema.safeParse(row.probe);
  const size = probe.success ? displaySize(probe.data) : null;
  return {
    id: row.id,
    kind: row.kind,
    mime: row.mime,
    bytes: row.bytes,
    originalName: row.original_name,
    sha256: row.sha256 ?? '',
    status: row.status,
    probe: row.probe ?? null,
    width: size?.width ?? null,
    height: size?.height ?? null,
    durationMs: probe.success && probe.data.kind === 'video' ? Math.round(probe.data.durationSec * 1000) : null,
    contentUrl: `/api/media/${row.id}/content`,
    createdAt: row.created_at.toISOString(),
  };
}

export function toRenditionDto(row: RenditionRow): Rendition {
  return {
    id: row.id,
    assetId: row.asset_id,
    profile: row.profile,
    status: row.status,
    mime: row.mime,
    bytes: row.bytes,
    probe: row.probe ?? null,
    error: row.error,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function mediaRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();

  async function assetResponse(workspaceId: string, asset: AssetRow) {
    const [renditions, validation] = await Promise.all([deps.media.listRenditions(workspaceId, asset.id), deps.media.validationMatrix(workspaceId, asset.id)]);
    return { asset: toAssetDto(asset), renditions: renditions.map(toRenditionDto), validation };
  }

  r.post('/api/media', async (c) => {
    const contentType = c.req.header('content-type') ?? '';
    if (!/^multipart\/form-data\s*;/i.test(contentType)) {
      throw new ProblemError(415, 'Unsupported media type', { detail: 'Send the file as multipart/form-data with the field "file".', code: 'bad_multipart' });
    }
    const maxFile = MEDIA_UPLOAD_LIMITS.videoMaxBytes;
    const declared = Number(c.req.header('content-length') ?? Number.NaN);
    if (Number.isFinite(declared) && declared > maxFile + MULTIPART_OVERHEAD_BYTES) {
      throw new ProblemError(413, 'Payload too large', { detail: 'Videos can be at most 2 GB and images at most 30 MB.', code: 'too_large' });
    }
    const body = c.req.raw.body;
    if (!body) throw problems.badRequest('The upload is empty.', { code: 'missing_file' });
    const workspaceId = c.var.workspaceId;
    // The storage cap (ADR 0009 §3): checked before the upload is read, and no more than what
    // still fits is read.
    const use = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => storageUse(trx, workspaceId));
    const storageFull = () =>
      new ProblemError(413, 'Storage full', {
        detail: `This upload does not fit in your storage (${describeStorage(use)} used). Delete media you no longer need, or ask the owner for more space.`,
        code: 'storage_full',
        extra: { usedBytes: use.usedBytes, limitMb: use.limitMb },
      });
    if (use.roomBytes !== null && (use.roomBytes <= 0 || (Number.isFinite(declared) && declared - MULTIPART_OVERHEAD_BYTES > use.roomBytes))) throw storageFull();
    const cap = use.roomBytes === null ? maxFile : Math.min(maxFile, use.roomBytes);
    const source = Readable.fromWeb(body as unknown as WebReadableStream<Uint8Array>);
    let saved;
    try {
      saved = await receiveSingleFile(source, contentType, cap, (file, info) =>
        deps.media.saveUpload({ workspaceId, stream: file, originalName: info.filename, declaredMime: info.mimeType, signal: c.req.raw.signal }),
      );
    } catch (err) {
      // Cut off at what still fits: that is the storage cap speaking, not the size rule of the file type.
      if (cap < maxFile && isMediaError(err) && err.code === 'too_large' && err.extra?.['maxBytes'] === cap) throw storageFull();
      throw mediaProblem(err);
    }
    const data = await guard(() => assetResponse(workspaceId, saved.asset));
    if (saved.deduplicated) c.header('x-cloudclipp-deduplicated', 'true');
    return respond(c, mediaAssetResponseSchema, data, saved.deduplicated ? 200 : 201);
  });

  r.get('/api/media', async (c) => {
    const workspaceId = c.var.workspaceId;
    const data = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => listWorkspaceMedia(trx, workspaceId));
    return respond(c, listMediaResponseSchema, data);
  });

  r.get('/api/media/:id', async (c) => {
    const id = uuidParam(c, 'id');
    const asset = await deps.media.getAsset(c.var.workspaceId, id);
    if (!asset) throw problems.notFound('Media');
    return respond(c, mediaAssetResponseSchema, await guard(() => assetResponse(c.var.workspaceId, asset)));
  });

  r.delete('/api/media/:id', async (c) => {
    const id = uuidParam(c, 'id');
    await guard(() => deps.media.deleteAsset(c.var.workspaceId, id));
    return c.body(null, 204);
  });

  r.post('/api/media/:id/free', async (c) => {
    const id = uuidParam(c, 'id');
    await guard(() => deps.media.freeAsset(c.var.workspaceId, id));
    return c.body(null, 204);
  });

  r.put('/api/media/settings', async (c) => {
    const body = await parseJson(c, mediaSettingsSchema);
    const workspaceId = c.var.workspaceId;
    await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => trx.updateTable('workspace').set({ media_keep_days: body.keepDays }).where('id', '=', workspaceId).execute());
    return respond(c, mediaSettingsSchema, { keepDays: body.keepDays });
  });

  r.post('/api/media/:id/fix', async (c) => {
    const id = uuidParam(c, 'id');
    const body = await parseJson(c, mediaFixBodySchema);
    const rows = await guard(() => deps.media.requestFix(c.var.workspaceId, id, body.channelIds));
    return respond(c, mediaFixResponseSchema, { renditions: rows.map(toRenditionDto) }, 202);
  });

  r.on(['GET', 'HEAD'], '/api/media/:id/content', async (c) => {
    const id = uuidParam(c, 'id');
    const rendition = c.req.query('rendition');
    if (rendition !== undefined && !isUuid(rendition)) throw problems.notFound('Media');
    const ref = { assetId: id, renditionId: rendition ?? null };
    try {
      return await serveMedia(mediaSourceFor(deps.media, c.var.workspaceId, ref), {
        method: c.req.method,
        rangeHeader: c.req.header('range'),
        cacheControl: 'private, max-age=300',
      });
    } catch (err) {
      throw mediaProblem(err);
    }
  });

  return r;
}
