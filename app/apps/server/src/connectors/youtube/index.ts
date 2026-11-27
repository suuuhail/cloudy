/**
 * YouTube connector (connectors.md §3, platforms/youtube.md). OAuth with the owner's own Google
 * client (PKCE), resumable uploads, native scheduling with `publishAt`.
 *
 * | Operation      | Calls (spec §2-3)                                                                   |
 * |----------------|-------------------------------------------------------------------------------------|
 * | connect        | POST oauth2 token (authorization_code + code_verifier), GET channels?mine=true       |
 * | refresh        | POST oauth2 token (refresh_token); keeps the old refresh token when none is returned |
 * | probe          | GET channels?part=id&mine=true (1 unit)                                             |
 * | prepare        | validates and refreshes the token only; records what will be uploaded               |
 * | commit         | resumable upload with the chosen privacy, no publishAt                              |
 * | nativeSchedule | resumable upload as private with publishAt = due_at (public schedules only)        |
 * | reconcile      | status probe of the session: 200/201 found, 308 absent (resume), 404/410 lookup in   |
 * |                | the uploads playlist (title + publishedAt), two absent reads, else unknowable        |
 * | verify         | GET videos?part=status,processingDetails                                            |
 * | takeBack       | GET videos?part=status; DELETE videos?id= only while still private; read again after |
 * |                | an unclear delete (platforms/youtube.md §3.1, engine.md §13.3). Needs force-ssl      |
 *
 * The irreversible step is the completion of the upload (the final chunk). Starting a session
 * creates nothing. **The session URI must be stored in `prepared_ref` before any bytes are sent**:
 * operations cannot write to the database, so commit/nativeSchedule hand the updated ref to
 * `ctx.checkpoint(ref)` when the engine provides it (see `CheckpointCtx`) and refuse to send bytes
 * if saving fails. Without the hook, an unknown outcome is reconciled with the playlist lookup.
 *
 * `reconcile` throws `ConnectorError('transient', …, { retryAt })` when it cannot decide yet
 * (lookup before +5 min, platform errors): call it again at `retryAt`.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  countCodePoints,
  countUtf8Bytes,
  displaySize,
  hasAngleBrackets,
  youtubeLikelyShort,
  youtubePermalink,
  youtubeTagsLength,
  YOUTUBE_LIMITS,
  type ErrorKind,
  type ValidationResult,
  type YoutubeSettings,
} from '@cloudclipp/shared';
import { lookupPlan, lookupWindowStart, normaliseForFingerprint, parsePlatformTime } from '@cloudclipp/shared/connectors-extra/index';
import { HttpTransportError, parseRangeEnd, responseExcerpt, type HttpResponse } from '../http';
import {
  ConnectorError,
  outcomes,
  platformId,
  type AttemptInput,
  type ConnectCtx,
  type Connector,
  type CredentialData,
  type Ctx,
  type JsonObject,
  type Outcome,
  type PartInput,
  type PartMedia,
  type PrepareOutcome,
  type PreparedRef,
  type ProbeResult,
  type ReconcileResult,
  type RefreshCtx,
  type TakeBackResult,
  type VerifyResult,
} from '../sdk';
import * as api from './api';
import { classifyYoutubeError, youtubeUserMessage, type YoutubeErrorClass } from './errors';
import { manifest } from './manifest';

const SECOND = 1000;
const MiB = 1024 * 1024;
const KiB256 = 256 * 1024;
const UPLOAD_SCOPE = 'https://www.googleapis.com/auth/youtube.upload';
/** nativeSchedule needs publishAt comfortably in the future when the upload completes. */
const NATIVE_MIN_LEAD_MS = 2 * 60 * SECOND;

type NonUnknownKind = Exclude<ErrorKind, 'outcome_unknown'>;

/**
 * Optional engine hook (requested addition to sdk.ts `Ctx`): persists `part.prepared_ref` in its own
 * committed transaction and resolves only after the commit. Used to store the resumable session
 * URI before any bytes are sent (platforms/youtube.md §3 step 1).
 */
export interface CheckpointCtx {
  checkpoint?(ref: PreparedRef): Promise<void>;
}

export interface YoutubeConnectorOptions {
  /** Upload chunk size (spec: 8 MiB; must be a multiple of 256 KiB). */
  chunkBytes?: number;
  /** In-call resumes after a failed non-final chunk. */
  maxResumes?: number;
}

// ================================================================================================
// prepared_ref
// ================================================================================================

const sessionSchema = z.object({
  uri: z.string().url(),
  startedAt: z.string(),
  mode: z.enum(['direct', 'native']),
  /** Hash of the metadata and bytes the session was started with. */
  metaHash: z.string(),
  total: z.number().int().nonnegative(),
});
type UploadSession = z.infer<typeof sessionSchema>;

export const youtubePreparedRefSchema = z.object({
  v: z.literal(1),
  kind: z.literal('youtube_upload'),
  assetId: z.string(),
  renditionId: z.string().nullable(),
  total: z.number().int().nonnegative(),
  mime: z.string(),
  /** Title and the start of the description, for the uploads-playlist lookup (reconcile has no settings). */
  title: z.string(),
  /** Hash of the media, text and settings at prepare time. */
  fingerprint: z.string(),
  session: sessionSchema.optional(),
});
export type YoutubePreparedRef = z.infer<typeof youtubePreparedRefSchema>;

function parseRef(ref: PreparedRef | null): YoutubePreparedRef | null {
  if (!ref) return null;
  const r = youtubePreparedRefSchema.safeParse(ref);
  return r.success ? r.data : null;
}

function refToJson(r: YoutubePreparedRef): PreparedRef {
  const out: PreparedRef = {
    v: r.v,
    kind: r.kind,
    assetId: r.assetId,
    renditionId: r.renditionId,
    total: r.total,
    mime: r.mime,
    title: r.title,
    fingerprint: r.fingerprint,
  };
  if (r.session) out.session = { ...r.session };
  return out;
}

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function descriptionOf(part: PartInput, settings: YoutubeSettings): string {
  return settings.description ?? part.text;
}

function videoOf(part: PartInput): PartMedia | null {
  const m = part.media[0];
  return part.media.length === 1 && m && m.kind === 'video' ? m : null;
}

function fingerprintOf(part: PartInput, settings: YoutubeSettings, m: PartMedia): string {
  return sha256({ asset: [m.assetId, m.renditionId, m.bytes], title: settings.title, description: descriptionOf(part, settings), tags: settings.tags, categoryId: settings.categoryId, privacy: settings.privacy, madeForKids: settings.madeForKids });
}

function buildMetadata(part: PartInput, settings: YoutubeSettings, mode: 'direct' | 'native', publishAt: Date | null): api.VideoMetadata {
  const tags = settings.tags.map((t) => t.trim()).filter((t) => t !== '');
  return {
    snippet: { title: settings.title, description: descriptionOf(part, settings), ...(tags.length ? { tags } : {}), categoryId: settings.categoryId },
    status: {
      privacyStatus: mode === 'native' ? 'private' : settings.privacy,
      ...(mode === 'native' && publishAt ? { publishAt: publishAt.toISOString() } : {}),
      selfDeclaredMadeForKids: settings.madeForKids,
      embeddable: true,
      license: 'youtube',
    },
  };
}

// ================================================================================================
// error helpers
// ================================================================================================

function nonUnknown(kind: ErrorKind): NonUnknownKind {
  return kind === 'outcome_unknown' ? 'transient' : kind;
}

function errorFromClass(c: YoutubeErrorClass): ConnectorError {
  return new ConnectorError(c.row.kind, youtubeUserMessage(c), {
    status: c.facts.status ?? 0,
    ...(c.platformCode ? { platformCode: c.platformCode } : {}),
    ...(c.retryAt ? { retryAt: c.retryAt } : {}),
    ...(c.row.field ? { field: c.row.field } : {}),
    ...(c.row.rule ? { rule: c.row.rule } : {}),
  });
}

function errorFromResponse(res: HttpResponse, now: Date): ConnectorError {
  return errorFromClass(classifyYoutubeError(res, now));
}

function transportError(err: HttpTransportError, who = 'YouTube'): ConnectorError {
  return new ConnectorError('transient', `Could not reach ${who} (${err.code ?? err.phase}); retrying.`, { cause: err });
}

async function call(fn: () => Promise<HttpResponse>, who?: string): Promise<HttpResponse> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpTransportError) throw transportError(err, who);
    throw err;
  }
}

function rejectedFrom(c: YoutubeErrorClass, excerpt: string | undefined): Outcome {
  return outcomes.rejected(c.row.kind, youtubeUserMessage(c), {
    ...(c.platformCode ? { platformCode: c.platformCode } : {}),
    ...(c.retryAt ? { retryAt: c.retryAt } : {}),
    ...(c.row.field ? { field: c.row.field } : {}),
    ...(c.row.rule ? { rule: c.row.rule } : {}),
    ...(excerpt ? { excerpt } : {}),
  });
}

function checkpointOf(ctx: Ctx): ((ref: PreparedRef) => Promise<void>) | undefined {
  const hook = (ctx as Ctx & CheckpointCtx).checkpoint;
  return typeof hook === 'function' ? (ref) => hook.call(ctx, ref) : undefined;
}

function grantedScopes(scope: string | undefined): string[] | null {
  return scope === undefined ? null : scope.split(/\s+/).filter((s) => s !== '');
}

function channelSettings(uploadsPlaylistId: string | undefined): JsonObject {
  const out: JsonObject = {};
  if (uploadsPlaylistId) out.uploadsPlaylistId = uploadsPlaylistId;
  return out;
}

function privacyOf(settings: unknown): string | null {
  if (settings === null || typeof settings !== 'object') return null;
  const p = (settings as { privacy?: unknown }).privacy;
  return typeof p === 'string' ? p : null;
}

const TAKE_BACK_PERMISSION_MESSAGE = 'YouTube did not let Cloudy delete the video. Reconnect this YouTube channel and allow Cloudy to manage your videos, then try again.';

type PrivacyRead = { kind: 'gone' } | { kind: 'there'; privacy: string | undefined } | { kind: 'error'; errorKind: NonUnknownKind; message: string };

/** The take-back read (platforms/youtube.md §3.1 step 1): videos.list, 1 unit. */
async function readPrivacy(ctx: Ctx, id: string): Promise<PrivacyRead> {
  try {
    const token = await ctx.getAccessToken();
    const res = await call(() => api.videosStatus(ctx.http, { token, videoId: id, signal: ctx.signal }));
    if (!res.ok) {
      const err = errorFromResponse(res, ctx.now());
      return { kind: 'error', errorKind: nonUnknown(err.kind), message: err.userMessage };
    }
    const parsed = api.videosListSchema.safeParse(res.json);
    if (!parsed.success) return { kind: 'error', errorKind: 'transient', message: 'YouTube returned an unreadable video list.' };
    const v = parsed.data.items.find((i) => i.id === id);
    if (!v || v.status?.uploadStatus === 'deleted') return { kind: 'gone' };
    return { kind: 'there', privacy: v.status?.privacyStatus };
  } catch (err) {
    if (err instanceof ConnectorError) return { kind: 'error', errorKind: nonUnknown(err.kind), message: err.userMessage };
    throw err;
  }
}

/** §3.1 step 3: the delete timed out, was cut off or got a 5xx. Read again to find out. */
async function afterUnclearDelete(ctx: Ctx, id: string): Promise<TakeBackResult> {
  const again = await readPrivacy(ctx, id);
  if (again.kind === 'gone') return { status: 'taken_back', how: 'deleted' };
  if (again.kind === 'there') return { status: 'not_taken_back', kind: 'transient', reason: 'YouTube did not confirm the delete, and the video is still there.' };
  return { status: 'unknown', reason: `YouTube did not answer the delete, and the read after it failed too (${again.message}).` };
}

/**
 * Optional engine hooks (engine/connector-extras.ts `ConnectorEngineExtras`), declared
 * structurally so connectors do not import the engine.
 */
export interface YoutubeConnectorExtras {
  /**
   * engine.md §5 / spec §3: scheduled + public uploads ahead as private with publishAt = due_at.
   * Only when the due time is at least NATIVE_SCHEDULE_MIN_LEAD_MS away, so the upload can finish
   * before publishAt; otherwise the post commits at its due time (always safe).
   */
  nativeScheduleApplies(part: PartInput, settings: unknown, when: { dueAt: Date; now: Date }): boolean;
  needsPublicMediaUrl: false;
}

/** Minimum time between "now" and due_at for native scheduling to be chosen. */
export const NATIVE_SCHEDULE_MIN_LEAD_MS = 10 * 60 * SECOND;

function acceptedFromBody(res: HttpResponse): Outcome | null {
  const parsed = api.videoResourceSchema.safeParse(res.json);
  if (!parsed.success) return null;
  return outcomes.accepted(parsed.data.id, youtubePermalink(parsed.data.id));
}

// ================================================================================================
// the connector
// ================================================================================================

export type YoutubeConnector = Connector<YoutubeSettings> & YoutubeConnectorExtras;

export function createYoutubeConnector(options: YoutubeConnectorOptions = {}): YoutubeConnector {
  const chunkBytes = options.chunkBytes ?? YOUTUBE_LIMITS.resumableChunkBytes;
  if (chunkBytes <= 0 || chunkBytes % KiB256 !== 0) throw new Error('chunkBytes must be a positive multiple of 256 KiB');
  const maxResumes = options.maxResumes ?? 3;

  async function readRange(ctx: Ctx, m: PartMedia, start: number, end: number): Promise<Uint8Array> {
    const stream = await ctx.media.openStream({ assetId: m.assetId, renditionId: m.renditionId }, { start, end });
    const parts: Buffer[] = [];
    for await (const piece of stream as AsyncIterable<unknown>) {
      if (Buffer.isBuffer(piece)) parts.push(piece);
      else if (piece instanceof Uint8Array) parts.push(Buffer.from(piece));
      else if (typeof piece === 'string') parts.push(Buffer.from(piece));
    }
    const buf = Buffer.concat(parts);
    if (buf.length !== end - start + 1) throw new ConnectorError('transient', 'Reading the video file returned fewer bytes than expected; retrying.');
    return buf;
  }

  type ProbeState = { state: 'complete'; res: HttpResponse } | { state: 'incomplete'; offset: number } | { state: 'gone' } | { state: 'error'; status: number | null; detail: string };

  async function probeSession(ctx: Ctx, token: string, session: UploadSession): Promise<ProbeState> {
    let res: HttpResponse;
    try {
      res = await api.statusProbe(ctx.http, { sessionUri: session.uri, token, total: session.total, signal: ctx.signal });
    } catch (err) {
      if (err instanceof HttpTransportError) return { state: 'error', status: null, detail: err.code ?? err.phase };
      throw err;
    }
    if (res.ok) return { state: 'complete', res };
    if (res.status === 308) {
      const last = parseRangeEnd(res.headers.get('range'));
      return { state: 'incomplete', offset: last === null ? 0 : last + 1 };
    }
    if (res.status === 404 || res.status === 410) return { state: 'gone' };
    return { state: 'error', status: res.status, detail: `HTTP ${res.status}` };
  }

  /**
   * The upload protocol (spec §3 steps 1-3). One session per attempt at most; a session saved in
   * the ref by an earlier attempt (reconciled absent) is resumed, never duplicated.
   */
  async function upload(ctx: Ctx, part: PartInput, settings: YoutubeSettings, preparedRef: PreparedRef | null, mode: 'direct' | 'native', publishAt: Date | null): Promise<Outcome> {
    const m = videoOf(part);
    if (!m) return outcomes.notSent('validation', 'A YouTube upload needs exactly one video.');
    const ref = parseRef(preparedRef);
    const log = ctx.log.child({ connector: 'youtube', part_id: part.id, mode });
    let token: string;
    let total: number;
    try {
      token = await ctx.getAccessToken();
      total = m.bytes > 0 ? m.bytes : await ctx.media.size({ assetId: m.assetId, renditionId: m.renditionId });
    } catch (err) {
      if (err instanceof ConnectorError) return outcomes.notSent(nonUnknown(err.kind), err.userMessage, err.retryAt);
      throw err;
    }
    if (total <= 0) return outcomes.notSent('validation', 'The video file is empty.');
    const mime = m.mime && m.mime.startsWith('video/') ? m.mime : 'video/mp4';
    const metadata = buildMetadata(part, settings, mode, publishAt);
    const metaHash = sha256({ metadata, assetId: m.assetId, renditionId: m.renditionId, total });
    const baseRef: YoutubePreparedRef = ref ?? {
      v: 1,
      kind: 'youtube_upload',
      assetId: m.assetId,
      renditionId: m.renditionId,
      total,
      mime,
      title: settings.title,
      fingerprint: fingerprintOf(part, settings, m),
    };

    // ---- resume a saved session, or start one
    let session: UploadSession | null = ref?.session && ref.session.metaHash === metaHash ? ref.session : null;
    let offset = 0;
    if (session) {
      const p = await probeSession(ctx, token, session);
      if (p.state === 'complete') {
        const accepted = acceptedFromBody(p.res);
        if (accepted) return accepted;
        return outcomes.unknown('YouTube reports the upload complete but returned no video id.', { session: 'complete' }, responseExcerpt(p.res));
      }
      if (p.state === 'incomplete') offset = p.offset;
      else if (p.state === 'gone') session = null;
      else if (p.status === 401) return outcomes.notSent('auth_expired', 'YouTube sign-in expired. Reconnect the channel.');
      else return outcomes.notSent('transient', `Could not check the saved upload session (${p.detail}); retrying.`);
      if (session) log.info({ offset }, 'resuming saved upload session');
    }
    if (!session) {
      let res: HttpResponse;
      try {
        res = await api.startResumableSession(ctx.http, { token, metadata, total, mime, signal: ctx.signal });
      } catch (err) {
        if (err instanceof HttpTransportError) return outcomes.notSent('transient', `Could not start the YouTube upload (${err.code ?? err.phase}); nothing was created.`);
        throw err;
      }
      if (!res.ok) {
        if (res.status >= 500) return outcomes.notSent('transient', `YouTube answered ${res.status} when starting the upload; nothing was created.`);
        const c = classifyYoutubeError(res, ctx.now());
        if (!c.facts.parsed && res.status !== 429) return outcomes.notSent('transient', `YouTube answered ${res.status} when starting the upload; nothing was created.`);
        return rejectedFrom(c, responseExcerpt(res));
      }
      if (!res.location) return outcomes.notSent('transient', 'YouTube did not return an upload session; nothing was created.');
      // The address will receive the access token and the video: it must be one of Google's hosts.
      if (!api.isYoutubeUploadUrl(res.location)) {
        log.warn({ reason: 'upload_session_host' }, 'youtube returned an upload session address outside googleapis.com');
        return outcomes.notSent('transient', "YouTube returned an upload address that is not on Google's servers; nothing was sent to it.");
      }
      session = { uri: res.location, startedAt: ctx.now().toISOString(), mode, metaHash, total };
      const checkpoint = checkpointOf(ctx);
      if (checkpoint) {
        try {
          await checkpoint(refToJson({ ...baseRef, session }));
        } catch (err) {
          log.warn({ err }, 'could not save the upload session; not sending any bytes');
          return outcomes.notSent('transient', 'Could not save the upload session before sending; nothing was uploaded.');
        }
      } else {
        log.warn('engine provided no checkpoint hook: the upload session is not saved before sending (reconcile will use the uploads-playlist lookup)');
      }
    }

    // ---- send the bytes
    let resumes = 0;
    let finalSent = false;
    while (offset < total) {
      const end = Math.min(offset + chunkBytes, total) - 1;
      const isFinal = end === total - 1;
      let data: Uint8Array;
      try {
        data = await readRange(ctx, m, offset, end);
      } catch (err) {
        if (err instanceof ConnectorError) return outcomes.notSent(nonUnknown(err.kind), err.userMessage);
        throw err;
      }
      let res: HttpResponse | null = null;
      let failure: string | null = null;
      try {
        res = await api.putChunk(ctx.http, { sessionUri: session.uri, token, data, start: offset, total, mime, signal: ctx.signal });
      } catch (err) {
        if (!(err instanceof HttpTransportError)) throw err;
        if (isFinal && err.sent === 'maybe') {
          log.warn({ phase: err.phase, code: err.code }, 'final chunk outcome unknown (transport)');
          return outcomes.unknown('The upload did not complete cleanly; checking whether YouTube created the video.', { phase: err.phase, code: err.code ?? null, sentBytes: total });
        }
        failure = err.code ?? err.phase;
      }
      if (res) {
        if (isFinal) finalSent = true;
        if (res.status === 308) {
          const last = parseRangeEnd(res.headers.get('range'));
          offset = last === null ? 0 : last + 1;
          continue;
        }
        if (res.ok) {
          const accepted = acceptedFromBody(res);
          if (accepted) {
            log.info({ platform_id: accepted.outcome === 'accepted' ? accepted.platformId : null }, 'youtube upload complete');
            return accepted;
          }
          return outcomes.unknown('YouTube finished the upload without a video id; checking.', { status: res.status }, responseExcerpt(res));
        }
        if (res.status >= 500) {
          if (isFinal) return outcomes.unknown(`YouTube answered ${res.status} to the final chunk; checking whether it created the video.`, { status: res.status }, responseExcerpt(res));
          failure = `HTTP ${res.status}`;
        } else if (res.status === 404 || res.status === 410) {
          if (isFinal) return outcomes.unknown('The upload session vanished during the final chunk; checking.', { status: res.status });
          return outcomes.notSent('transient', 'The YouTube upload session expired before the upload finished; it will start again.');
        } else {
          const c = classifyYoutubeError(res, ctx.now());
          if (!c.facts.parsed && res.status !== 429) {
            if (isFinal) return outcomes.unknown(`YouTube gave an unclear answer (${res.status}) to the final chunk; checking.`, { status: res.status }, responseExcerpt(res));
            return outcomes.notSent('transient', `YouTube answered ${res.status} during the upload; it will resume.`);
          }
          return rejectedFrom(c, responseExcerpt(res));
        }
      }
      // A non-final chunk failed (or the final one certainly never left): ask the session where it is.
      if (resumes >= maxResumes) return outcomes.notSent('transient', `The upload kept failing (${failure ?? 'error'}); it will resume on the next attempt.`);
      resumes++;
      const p = await probeSession(ctx, token, session);
      if (p.state === 'complete') {
        const accepted = acceptedFromBody(p.res);
        if (accepted) return accepted;
        return outcomes.unknown('YouTube reports the upload complete but returned no video id.', { session: 'complete' }, responseExcerpt(p.res));
      }
      if (p.state === 'incomplete') {
        log.info({ offset: p.offset, resumes }, 'resuming upload after a failed chunk');
        offset = p.offset;
        continue;
      }
      if (finalSent) return outcomes.unknown('The upload state is unclear after the final chunk; checking.', { probe: p.state });
      return outcomes.notSent('transient', `The upload failed before completing (${failure ?? p.state}); nothing was created.`);
    }
    // Every byte is acknowledged but no completion answer arrived: ask the session.
    const p = await probeSession(ctx, token, session);
    if (p.state === 'complete') {
      const accepted = acceptedFromBody(p.res);
      if (accepted) return accepted;
    }
    return outcomes.unknown('YouTube acknowledged every byte without confirming the video; checking.', { probe: p.state });
  }

  /** Uploads playlist lookup (spec §3 step 4): title + publishedAt ≥ dispatched − 2 min, two absent reads. */
  async function lookup(ctx: Ctx, token: string, attempt: AttemptInput, ref: YoutubePreparedRef | null, why: string): Promise<ReconcileResult> {
    if (!ref) return { unknowable: true, evidence: { reason: why, lookup: 'Nothing was recorded to match against (no prepared reference).' } };
    const plan = lookupPlan(attempt.dispatchedAt, ctx.now());
    if (plan.action === 'wait') throw new ConnectorError('transient', 'Too early to look for the video; checking again shortly.', { retryAt: plan.retryAt });
    let playlistId = typeof ctx.channel.settings.uploadsPlaylistId === 'string' ? ctx.channel.settings.uploadsPlaylistId : null;
    if (!playlistId) {
      const res = await call(() => api.channelsMine(ctx.http, { token, part: 'contentDetails', signal: ctx.signal }));
      if (!res.ok) throw errorFromResponse(res, ctx.now());
      const parsed = api.channelsListSchema.safeParse(res.json);
      playlistId = parsed.success ? (parsed.data.items[0]?.contentDetails?.relatedPlaylists?.uploads ?? null) : null;
      if (!playlistId) return { unknowable: true, evidence: { reason: why, lookup: 'The channel has no uploads playlist to search.' } };
    }
    const res = await call(() => api.uploadsPlaylistItems(ctx.http, { token, playlistId, signal: ctx.signal }));
    if (!res.ok) {
      if (res.status >= 500 || res.status === 429) throw errorFromResponse(res, ctx.now());
      const c = classifyYoutubeError(res, ctx.now());
      if (c.row.kind === 'auth_expired' || c.row.kind === 'auth_revoked' || c.row.kind === 'rate_limited' || c.row.kind === 'quota_exhausted') throw errorFromClass(c);
      return { unknowable: true, evidence: { reason: why, lookup: `The uploads playlist could not be read (${c.platformCode ?? res.status}).` } };
    }
    const parsed = api.playlistItemsSchema.safeParse(res.json);
    if (!parsed.success) throw new ConnectorError('transient', 'YouTube returned an unreadable playlist; checking again.');
    const since = lookupWindowStart(attempt.dispatchedAt).getTime();
    const want = normaliseForFingerprint(ref.title);
    // A video already recorded for another post on this channel (same title) is not this upload.
    const claimed = new Set(attempt.claimedPlatformIds ?? []);
    const hit = parsed.data.items.find((it) => {
      const t = parsePlatformTime(it.snippet?.publishedAt);
      const id = it.contentDetails?.videoId ?? it.snippet?.resourceId?.videoId;
      return t !== null && t.getTime() >= since && normaliseForFingerprint(it.snippet?.title) === want && !(id && claimed.has(id));
    });
    const videoId = hit?.contentDetails?.videoId ?? hit?.snippet?.resourceId?.videoId;
    if (videoId) return { found: { platformId: platformId(videoId), permalink: youtubePermalink(videoId) } };
    if (!plan.decisive) throw new ConnectorError('transient', 'The video is not listed yet; checking again at +5 min.', { retryAt: plan.retryAt });
    return { absent: true, evidence: { reason: why, lookup: `No upload titled like this after ${new Date(since).toISOString()} in two reads.` } };
  }

  const connector: YoutubeConnector = {
    manifest,
    needsPublicMediaUrl: false,

    nativeScheduleApplies(_part, settings, when) {
      return privacyOf(settings) === 'public' && when.dueAt.getTime() - when.now.getTime() >= NATIVE_SCHEDULE_MIN_LEAD_MS;
    },

    // --------------------------------------------------------------------------------- connect
    async connect(ctx: ConnectCtx, input) {
      if (input.kind !== 'oauth_code') throw new ConnectorError('validation', 'YouTube connects through Google sign-in.');
      if (!ctx.app) throw new ConnectorError('permission_missing', 'Add your YouTube app (client ID and secret) in Settings → Platform apps first.');
      const codeVerifier = input.codeVerifier;
      if (!codeVerifier) throw new ConnectorError('validation', 'The Google sign-in was started without its PKCE check. Start again from Channels.');
      const clientSecret = await ctx.app.getClientSecret();
      const res = await call(
        () => api.exchangeCode(ctx.http, { code: input.code, codeVerifier, redirectUri: input.redirectUri, clientId: ctx.app?.clientId ?? '', clientSecret, signal: ctx.signal }),
        'Google',
      );
      if (!res.ok) throw errorFromResponse(res, ctx.now());
      const tok = api.tokenResponseSchema.safeParse(res.json);
      if (!tok.success) throw new ConnectorError('transient', 'Google returned an unreadable token answer; try again.');
      const scopes = grantedScopes(tok.data.scope);
      if (scopes && !scopes.includes(UPLOAD_SCOPE)) throw new ConnectorError('permission_missing', 'Missing youtube.upload permission. Reconnect and allow uploads.');
      const ch = await call(() => api.channelsMine(ctx.http, { token: tok.data.access_token, signal: ctx.signal }));
      if (!ch.ok) throw errorFromResponse(ch, ctx.now());
      const list = api.channelsListSchema.safeParse(ch.json);
      const item = list.success ? list.data.items[0] : undefined;
      if (!item) throw new ConnectorError('validation', 'This Google account has no YouTube channel. Create one, or pick the account that owns the channel.');
      const now = ctx.now();
      const expiresAt = new Date(now.getTime() + (tok.data.expires_in ?? YOUTUBE_LIMITS.accessTokenLifetimeSeconds) * SECOND);
      const thumbs = item.snippet?.thumbnails;
      const avatar = thumbs?.default?.url ?? thumbs?.medium?.url ?? thumbs?.high?.url ?? null;
      const uploads = item.contentDetails?.relatedPlaylists?.uploads;
      ctx.log.info({ connector: 'youtube', external_id: item.id, refresh_token_returned: tok.data.refresh_token !== undefined }, 'youtube channel authorised');
      return {
        externalId: item.id,
        displayName: item.snippet?.title && item.snippet.title.trim() !== '' ? item.snippet.title : item.id,
        handle: item.snippet?.customUrl ?? null,
        avatarUrl: avatar,
        credential: {
          kind: 'oauth',
          secret: {
            accessToken: tok.data.access_token,
            ...(tok.data.refresh_token ? { refreshToken: tok.data.refresh_token } : {}),
            tokenType: tok.data.token_type ?? 'Bearer',
            ...(tok.data.scope ? { scope: tok.data.scope } : {}),
          },
          expiresAt,
          refreshAfter: new Date(expiresAt.getTime() - manifest.token.skewSeconds * SECOND),
        },
        capabilities: { ...manifest.capabilities },
        settings: channelSettings(uploads),
        info: { channelTitle: item.snippet?.title ?? item.id, refreshTokenReturned: tok.data.refresh_token !== undefined },
      };
    },

    // --------------------------------------------------------------------------------- refresh
    async refresh(ctx: RefreshCtx, credential: CredentialData) {
      if (!ctx.app) throw new ConnectorError('permission_missing', 'The YouTube app (client ID and secret) is missing. Add it in Settings → Platform apps.');
      const refreshToken = credential.secret.refreshToken;
      if (!refreshToken) throw new ConnectorError('auth_revoked', 'No Google refresh token is saved for this channel. Reconnect it.');
      const clientSecret = await ctx.app.getClientSecret();
      const res = await call(() => api.refreshAccessToken(ctx.http, { refreshToken, clientId: ctx.app?.clientId ?? '', clientSecret, signal: ctx.signal }), 'Google');
      if (!res.ok) throw errorFromResponse(res, ctx.now());
      const tok = api.tokenResponseSchema.safeParse(res.json);
      if (!tok.success) throw new ConnectorError('transient', 'Google returned an unreadable token answer; retrying.');
      const now = ctx.now();
      const expiresAt = new Date(now.getTime() + (tok.data.expires_in ?? YOUTUBE_LIMITS.accessTokenLifetimeSeconds) * SECOND);
      ctx.log.info({ connector: 'youtube', channel_id: ctx.channel.id, rotated: tok.data.refresh_token !== undefined }, 'youtube token refreshed');
      return {
        credential: {
          kind: credential.kind,
          secret: {
            ...credential.secret,
            accessToken: tok.data.access_token,
            // spec §7: store a new refresh token if Google returns one; never drop the old one.
            refreshToken: tok.data.refresh_token ?? refreshToken,
            ...(tok.data.token_type ? { tokenType: tok.data.token_type } : {}),
            ...(tok.data.scope ? { scope: tok.data.scope } : {}),
          },
          expiresAt,
          refreshAfter: new Date(expiresAt.getTime() - manifest.token.skewSeconds * SECOND),
        },
      };
    },

    // --------------------------------------------------------------------------------- probe
    async probe(ctx: Ctx): Promise<ProbeResult> {
      try {
        const token = await ctx.getAccessToken();
        const res = await call(() => api.channelsMine(ctx.http, { token, part: 'id', signal: ctx.signal }));
        if (!res.ok) throw errorFromResponse(res, ctx.now());
        const parsed = api.channelsListSchema.safeParse(res.json);
        const ids = parsed.success ? parsed.data.items.map((i) => i.id) : [];
        if (!ids.includes(ctx.channel.externalId)) return { health: 'degraded', reason: 'This sign-in no longer reaches the connected channel. Reconnect it.' };
        return { health: 'healthy' };
      } catch (err) {
        if (!(err instanceof ConnectorError)) throw err;
        if (err.kind === 'auth_revoked' || err.kind === 'auth_expired' || err.kind === 'permission_missing') return { health: 'needs_reconnect', reason: err.userMessage };
        return { health: 'degraded', reason: err.userMessage };
      }
    },

    // --------------------------------------------------------------------------------- validate (pure)
    validate(part, settings, assets): ValidationResult[] {
      const out: ValidationResult[] = [];
      const def = manifest.postTypes.find((t) => t.id === part.postTypeId);
      if (!def) {
        out.push({ status: 'blocking', rule: 'post_type', message: `Unknown YouTube post type "${part.postTypeId}".` });
        return out;
      }
      if (assets.length !== 1) out.push({ status: 'blocking', rule: 'media.count', message: `A YouTube upload needs exactly one video (got ${assets.length}).`, field: 'media' });
      for (const a of assets) if (a.kind !== 'video') out.push({ status: 'blocking', rule: 'media.kind', message: 'YouTube accepts videos only.', assetId: a.assetId, field: 'media' });

      const title = settings.title.trim();
      const titleChars = countCodePoints(title);
      if (titleChars < YOUTUBE_LIMITS.titleMinChars) out.push({ status: 'blocking', rule: 'text.title.min', message: 'A title is required.', field: 'title' });
      if (titleChars > YOUTUBE_LIMITS.titleMaxChars) out.push({ status: 'blocking', rule: 'text.title.max', message: `The title has ${titleChars} characters; YouTube allows ${YOUTUBE_LIMITS.titleMaxChars}.`, field: 'title' });
      if (hasAngleBrackets(title)) out.push({ status: 'blocking', rule: 'text.title.angle_brackets', message: 'The title must not contain < or >.', field: 'title' });
      const description = descriptionOf(part, settings);
      const bytes = countUtf8Bytes(description);
      if (bytes > YOUTUBE_LIMITS.descriptionMaxBytes) out.push({ status: 'blocking', rule: 'text.description.max', message: `The description is ${bytes} bytes; YouTube allows ${YOUTUBE_LIMITS.descriptionMaxBytes}.`, field: 'description' });
      if (hasAngleBrackets(description)) out.push({ status: 'blocking', rule: 'text.description.angle_brackets', message: 'The description must not contain < or >.', field: 'description' });
      const tagLen = youtubeTagsLength(settings.tags);
      if (tagLen > YOUTUBE_LIMITS.tagsMaxLength) out.push({ status: 'blocking', rule: 'text.tags.max', message: `The tags use ${tagLen} of ${YOUTUBE_LIMITS.tagsMaxLength} characters.`, field: 'tags' });

      for (const a of assets) {
        if (a.probe.kind !== 'video') continue;
        const d = a.probe.durationSec;
        if (d > YOUTUBE_LIMITS.maxDurationSec) out.push({ status: 'blocking', rule: 'video.duration.max', message: 'YouTube accepts videos up to 12 hours.', assetId: a.assetId });
        else if (d > YOUTUBE_LIMITS.unverifiedWarnDurationSec) {
          out.push({ status: 'pass', severity: 'warning', rule: 'video.duration.unverified', message: 'Videos longer than 15 minutes need a verified YouTube channel.', assetId: a.assetId });
        }
        const size = displaySize(a.probe);
        if (youtubeLikelyShort({ durationSec: d, width: size.width, height: size.height })) {
          out.push({ status: 'pass', severity: 'info', rule: 'video.shorts', message: 'Will appear as a Short.', assetId: a.assetId });
          if (d > YOUTUBE_LIMITS.shortsWarnDurationSec) {
            out.push({ status: 'pass', severity: 'warning', rule: 'video.shorts.length', message: 'Close to 3:00: it may end up as a regular video instead of a Short.', assetId: a.assetId });
          }
        }
      }
      return out;
    },

    // --------------------------------------------------------------------------------- prepare
    async prepare(ctx, part, settings, prev): Promise<PrepareOutcome> {
      // spec §3: "The prepare step only validates and refreshes the token." Starting a session creates
      // nothing but may count against the upload quota, so the session is started by the commit step.
      const m = videoOf(part);
      if (!m) return { status: 'failed', kind: 'validation', message: 'A YouTube upload needs exactly one video.', rule: 'media.count' };
      try {
        await ctx.getAccessToken();
      } catch (err) {
        if (err instanceof ConnectorError) {
          return { status: 'failed', kind: nonUnknown(err.kind), message: err.userMessage, ...(err.retryAt ? { retryAt: err.retryAt } : {}) };
        }
        throw err;
      }
      const fingerprint = fingerprintOf(part, settings, m);
      const old = parseRef(prev);
      const ref: YoutubePreparedRef = {
        v: 1,
        kind: 'youtube_upload',
        assetId: m.assetId,
        renditionId: m.renditionId,
        total: m.bytes,
        mime: m.mime && m.mime.startsWith('video/') ? m.mime : 'video/mp4',
        title: settings.title,
        fingerprint,
        // keep a saved session for the same content, so a later attempt resumes it
        ...(old && old.fingerprint === fingerprint && old.session ? { session: old.session } : {}),
      };
      return { status: 'prepared', preparedRef: refToJson(ref) };
    },

    // --------------------------------------------------------------------------------- commit / nativeSchedule
    async commit(ctx, part, settings, preparedRef, _idemKey): Promise<Outcome> {
      return upload(ctx, part, settings, preparedRef, 'direct', null);
    },

    async nativeSchedule(ctx, part, settings, preparedRef, dueAt, _idemKey): Promise<Outcome> {
      if (settings.privacy !== 'public') {
        return outcomes.notSent('validation', 'Native scheduling is only for public videos; this one uploads at its due time.');
      }
      if (dueAt.getTime() < ctx.now().getTime() + NATIVE_MIN_LEAD_MS) {
        return outcomes.notSent('validation', 'The scheduled time is too close to upload ahead with YouTube scheduling.');
      }
      return upload(ctx, part, settings, preparedRef, 'native', dueAt);
    },

    // --------------------------------------------------------------------------------- reconcile
    async reconcile(ctx, attempt, _part, preparedRef): Promise<ReconcileResult> {
      const ref = parseRef(preparedRef);
      const token = await ctx.getAccessToken();
      if (ref?.session) {
        let res: HttpResponse;
        try {
          res = await api.statusProbe(ctx.http, { sessionUri: ref.session.uri, token, total: ref.session.total, signal: ctx.signal });
        } catch (err) {
          if (err instanceof HttpTransportError) throw transportError(err);
          throw err;
        }
        if (res.ok) {
          const parsed = api.videoResourceSchema.safeParse(res.json);
          if (parsed.success) return { found: { platformId: platformId(parsed.data.id), permalink: youtubePermalink(parsed.data.id) } };
          return { unknowable: true, evidence: { session: 'complete', note: 'YouTube reports the upload complete without a video id.' } };
        }
        if (res.status === 308) {
          const last = parseRangeEnd(res.headers.get('range'));
          const evidence: JsonObject = { session: 'incomplete', receivedBytes: last === null ? 0 : last + 1, totalBytes: ref.session.total };
          return { absent: true, evidence };
        }
        if (res.status === 401) throw errorFromResponse(res, ctx.now());
        if (res.status >= 500 || res.status === 429) throw errorFromResponse(res, ctx.now());
        return lookup(ctx, token, attempt, ref, res.status === 404 || res.status === 410 ? 'The upload session expired.' : `The upload session answered ${res.status}.`);
      }
      return lookup(ctx, token, attempt, ref, 'No upload session was saved.');
    },

    // --------------------------------------------------------------------------------- verify
    async verify(ctx, id): Promise<VerifyResult> {
      const token = await ctx.getAccessToken();
      const res = await call(() => api.videosStatus(ctx.http, { token, videoId: id, signal: ctx.signal }));
      if (!res.ok) throw errorFromResponse(res, ctx.now());
      const parsed = api.videosListSchema.safeParse(res.json);
      if (!parsed.success) throw new ConnectorError('transient', 'YouTube returned an unreadable video list; checking again later.');
      const v = parsed.data.items.find((i) => i.id === id);
      if (!v) return { status: 'missing', reason: 'The video no longer exists on YouTube.' };
      const st = v.status ?? {};
      const permalink = youtubePermalink(id);
      if (st.uploadStatus === 'rejected') return { status: 'missing', reason: `YouTube rejected the video${st.rejectionReason ? ` (${st.rejectionReason})` : ''}.` };
      if (st.uploadStatus === 'failed') return { status: 'missing', reason: `YouTube could not process the video${st.failureReason ? ` (${st.failureReason})` : ''}.` };
      if (st.uploadStatus === 'deleted') return { status: 'missing', reason: 'The video was deleted on YouTube.' };
      if (st.privacyStatus === 'private' && st.publishAt) {
        return { status: 'processing', permalink, public: false, reason: `Scheduled on YouTube for ${st.publishAt}; still private.` };
      }
      // The video exists. Whether it is public matters for a natively scheduled public upload
      // (spec §3 step 4: privacyStatus == "public", otherwise needs_review); a video published as
      // unlisted or private by the person's own choice is still live.
      const isPublic = st.privacyStatus === undefined ? undefined : st.privacyStatus === 'public';
      return {
        status: 'live',
        permalink,
        ...(isPublic !== undefined ? { public: isPublic } : {}),
        ...(isPublic === false
          ? { reason: `The video is ${st.privacyStatus} on YouTube, not public.` }
          : st.uploadStatus === 'uploaded'
            ? { reason: 'YouTube is still processing the video.' }
            : {}),
      };
    },

    // --------------------------------------------------------------------------------- takeBack
    // platforms/youtube.md §3.1: read; delete only while the video is still private; a video YouTube
    // no longer has counts as taken back; after an unclear delete, read again. Never throws for a
    // platform answer.
    async takeBack(ctx, id): Promise<TakeBackResult> {
      const first = await readPrivacy(ctx, id);
      if (first.kind === 'error') return { status: 'not_taken_back', kind: first.errorKind, reason: `Could not read the video on YouTube, so nothing was deleted: ${first.message}` };
      if (first.kind === 'gone') return { status: 'taken_back', how: 'not_found' };
      if (first.privacy !== 'private') {
        return { status: 'already_public', reason: `The video is already ${first.privacy ?? 'visible'} on YouTube. Cloudy does not delete a published video.` };
      }
      let res: HttpResponse;
      try {
        const token = await ctx.getAccessToken();
        res = await api.deleteVideo(ctx.http, { token, videoId: id, signal: ctx.signal });
      } catch (err) {
        if (err instanceof ConnectorError) return { status: 'not_taken_back', kind: nonUnknown(err.kind), reason: err.userMessage };
        if (!(err instanceof HttpTransportError)) throw err;
        if (err.sent === 'no') return { status: 'not_taken_back', kind: 'transient', reason: 'Could not reach YouTube, so nothing was deleted.' };
        return afterUnclearDelete(ctx, id);
      }
      if (res.status === 204 || res.ok) return { status: 'taken_back', how: 'deleted' };
      if (res.status === 404) return { status: 'taken_back', how: 'not_found' };
      if (res.status >= 500) return afterUnclearDelete(ctx, id);
      const c = classifyYoutubeError(res, ctx.now());
      const kind = nonUnknown(c.row.kind);
      return {
        status: 'not_taken_back',
        kind,
        reason: kind === 'permission_missing' ? TAKE_BACK_PERMISSION_MESSAGE : youtubeUserMessage(c),
        ...(c.platformCode ? { platformCode: c.platformCode } : {}),
      };
    },
  };

  return connector;
}

export const youtubeConnector: YoutubeConnector = createYoutubeConnector();
