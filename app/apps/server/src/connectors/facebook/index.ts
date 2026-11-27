/**
 * Facebook Pages connector (connectors.md §3, platforms/facebook.md v1, ADR 0015). Meta Graph API on
 * graph.facebook.com with a Page token, made from the long-lived user token the person pastes; media
 * passed as public https URLs (MEDIA_PUBLIC_URL, or APP_URL/m/… on Hostinger).
 *
 * | Operation | Calls (spec §2-4)                                                                        |
 * |-----------|------------------------------------------------------------------------------------------|
 * | connect   | GET /me/accounts (Pages + their tokens), or GET /me for a pasted Page token; GET        |
 * |           | /debug_token for the expiry; GET /{page}/picture for the card. Stores the Page token only |
 * | refresh   | none: an expired token needs a new paste                                                 |
 * | probe     | GET /{page}?fields=id,name                                                               |
 * | prepare   | text, image: nothing sent. reel: POST /{page}/video_reels start, POST rupload file_url,  |
 * |           | read the video status until the upload is complete                                       |
 * | commit    | text: POST /{page}/feed. image: POST /{page}/photos. reel: POST /{page}/video_reels     |
 * |           | finish with video_state=PUBLISHED                                                        |
 * | reconcile | reel: the video's status (container). text, image: the Page's newest posts (lookup)    |
 * | verify    | reel: the video's status and permalink_url. text, image: GET /{post_id}               |
 *
 * Operations never touch the database; they return data for the engine to persist.
 * `reconcile` throws `ConnectorError('transient', …, { retryAt })` when it cannot decide yet (reads
 * before +5 min): call it again at `retryAt`.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { countCodePoints, FACEBOOK_LIMITS, type ErrorKind, type FacebookSettings, type ValidationResult } from '@cloudclipp/shared';
import { lookupPlan, lookupWindowStart, normaliseForFingerprint, parsePlatformTime } from '@cloudclipp/shared/connectors-extra/index';
import { HttpTransportError, responseExcerpt, type HttpResponse } from '../http';
import {
  AccountChoiceNeeded,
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
  type VerifyResult,
} from '../sdk';
import * as api from './api';
import { classifyFacebookError, facebookUserMessage, isInvalidParameter, isMissingObject, type FacebookErrorClass } from './errors';
import { manifest } from './manifest';

const SECOND = 1000;
const HOUR = 3600 * SECOND;

const REEL_LIFETIME_MS = FACEBOOK_LIMITS.preparedReelLifetimeSeconds * SECOND;
/** Reuse a prepared reel only with this much of its life left after the due time. */
const REEL_REUSE_MARGIN_MS = HOUR;
const CREATE_CONTENT = 'CREATE_CONTENT';

type NonUnknownKind = Exclude<ErrorKind, 'outcome_unknown'>;

export const FACEBOOK_TEXT = {
  noPage: 'This token has no Facebook Page. In Graph API Explorer, tick your Page when you generate the token, then paste it again.',
  cannotPost: 'Your Facebook account cannot post on this Page. It needs a role on the Page that can create content.',
  notThatPage: 'This token cannot post to that Page. Paste the token again and pick one of its Pages.',
  noPageToken: 'Meta did not give a Page token. Generate the token again with pages_show_list and pages_manage_posts, and tick your Page.',
  shortLived: 'This token runs out within hours. Make it long-lived first (Access Token Debugger → Extend Access Token), then paste the long-lived token.',
  expired: 'The Facebook token ran out. Generate a new one and reconnect the Page.',
  unexpected: 'Facebook returned an unexpected answer for this token.',
} as const;

export interface FacebookConnectorOptions {
  /** Upload status poll interval while preparing a reel. */
  pollIntervalMs?: number;
  /** Longest wait for Meta to finish downloading a reel in one prepare run. */
  maxUploadWaitMs?: number;
  /** Abortable sleep (tests inject an instant one). */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(signal.reason ?? new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// ================================================================================================
// prepared_ref
// ================================================================================================

export const facebookReelRefSchema = z.object({
  v: z.literal(1),
  kind: z.literal('facebook_reel'),
  pageId: z.string().min(1),
  videoId: z.string().min(1),
  createdAt: z.string(),
  /** Hash of everything that went into the upload (description, title, media). */
  fingerprint: z.string(),
});
export type FacebookReelRef = z.infer<typeof facebookReelRefSchema>;

export const facebookPostRefSchema = z.object({
  v: z.literal(1),
  kind: z.literal('facebook_post'),
  pageId: z.string().min(1),
  postType: z.enum(['text', 'image']),
  preparedAt: z.string(),
});
export type FacebookPostRef = z.infer<typeof facebookPostRefSchema>;

function parseReelRef(ref: PreparedRef | null): FacebookReelRef | null {
  if (!ref) return null;
  const r = facebookReelRefSchema.safeParse(ref);
  return r.success ? r.data : null;
}

function reelExpiresAt(r: FacebookReelRef): Date {
  return new Date(Date.parse(r.createdAt) + REEL_LIFETIME_MS);
}

function reelFingerprint(ctx: Ctx, part: PartInput, settings: FacebookSettings): string {
  const material = {
    page: ctx.channel.externalId,
    postType: part.postTypeId,
    description: part.text,
    title: settings.title ?? null,
    media: part.media.map((m) => [m.assetId, m.renditionId, m.kind]),
  };
  return createHash('sha256').update(JSON.stringify(material)).digest('hex');
}

function altTextFor(m: PartMedia, settings: FacebookSettings): string | null {
  const own = settings.altTexts?.[m.assetId];
  const alt = own !== undefined && own !== '' ? own : m.altText;
  return alt !== null && alt.trim() !== '' ? alt : null;
}

/** Spec §4: "The URL, or permalink, for a Page post is https://www.facebook.com/page_post_id". */
export function postPermalink(postId: string): string {
  return `https://www.facebook.com/${postId}`;
}

/** `permalink_url` may come back as a path (VERIFY): make it a full link on www.facebook.com. */
export function fullPermalink(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  if (/^https:\/\//i.test(value)) return value;
  if (value.startsWith('/')) return `https://www.facebook.com${value}`;
  return undefined;
}

// ================================================================================================
// video status (spec §4)
// ================================================================================================

type Status = NonNullable<api.VideoStatus['status']>;

const DONE = new Set(['completed', 'complete']);

function errorText(s: Status): string | null {
  for (const phase of [s.publishing_phase, s.processing_phase, s.uploading_phase]) {
    const m = phase?.error?.message;
    if (typeof m === 'string' && m.trim() !== '') return m;
  }
  return null;
}

/** Where a reel upload stands while preparing. */
function uploadState(s: Status): 'done' | 'expired' | 'failed' | 'waiting' {
  const v = s.video_status;
  if (v === 'expired') return 'expired';
  if (v === 'upload_failed' || v === 'error' || s.uploading_phase?.status === 'error') return 'failed';
  if (DONE.has(s.uploading_phase?.status ?? '') || v === 'upload_complete' || v === 'processing' || v === 'ready') return 'done';
  return 'waiting';
}

function published(s: Status): boolean {
  const p = s.publishing_phase;
  return p?.publish_status === 'published' || p?.status === 'in_progress' || DONE.has(p?.status ?? '');
}

function publishFailed(s: Status): boolean {
  return s.publishing_phase?.status === 'error' || s.publishing_phase?.publish_status === 'error' || s.processing_phase?.status === 'error';
}

// ================================================================================================
// error helpers
// ================================================================================================

function nonUnknown(kind: ErrorKind): NonUnknownKind {
  return kind === 'outcome_unknown' ? 'transient' : kind;
}

function errorFromClass(c: FacebookErrorClass): ConnectorError {
  return new ConnectorError(c.row.kind, facebookUserMessage(c), {
    status: c.facts.status ?? 0,
    ...(c.platformCode ? { platformCode: c.platformCode } : {}),
    ...(c.retryAt ? { retryAt: c.retryAt } : {}),
    ...(c.row.field ? { field: c.row.field } : {}),
    ...(c.row.rule ? { rule: c.row.rule } : {}),
  });
}

function errorFromResponse(res: HttpResponse, now: Date): ConnectorError {
  return errorFromClass(classifyFacebookError(res, now));
}

function transportError(err: HttpTransportError): ConnectorError {
  return new ConnectorError('transient', `Could not reach Facebook (${err.code ?? err.phase}); retrying.`, { cause: err });
}

/** Runs a platform call; transport failures become ConnectorError('transient'). */
async function call(fn: () => Promise<HttpResponse>): Promise<HttpResponse> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpTransportError) throw transportError(err);
    throw err;
  }
}

function prepareFailure(err: ConnectorError): PrepareOutcome {
  return {
    status: 'failed',
    kind: nonUnknown(err.kind),
    message: err.userMessage,
    ...(err.platformCode ? { platformCode: err.platformCode } : {}),
    ...(err.retryAt ? { retryAt: err.retryAt } : {}),
    ...(err.rule ? { rule: err.rule } : err.field ? { rule: err.field } : {}),
  };
}

/** The answer to an irreversible call that failed: rejected only when the answer proves nothing was posted. */
function failedPublish(res: HttpResponse, now: Date, evidence: JsonObject): Outcome {
  const excerpt = responseExcerpt(res);
  if (res.status >= 500) return outcomes.unknown(`Facebook answered ${res.status}; checking whether the post went out.`, { status: res.status, ...evidence }, excerpt);
  const c = classifyFacebookError(res, now);
  if ((!c.facts.parsed && res.status !== 429) || c.row.ambiguousAfterSend) {
    return outcomes.unknown('Facebook gave an unclear answer; checking whether the post went out.', { status: res.status, platformCode: c.platformCode ?? null, ...evidence }, excerpt);
  }
  return outcomes.rejected(c.row.kind, facebookUserMessage(c), {
    ...(c.platformCode ? { platformCode: c.platformCode } : {}),
    ...(c.retryAt ? { retryAt: c.retryAt } : {}),
    ...(c.row.field ? { field: c.row.field } : {}),
    ...(c.row.rule ? { rule: c.row.rule } : {}),
    ...(excerpt ? { excerpt } : {}),
  });
}

/** A transport failure of an irreversible call: not sent, or unknown. */
function transportOutcome(err: HttpTransportError, evidence: JsonObject): Outcome {
  if (err.sent === 'no') return outcomes.notSent('transient', `Could not reach Facebook (${err.code ?? err.phase}); nothing was sent.`);
  return outcomes.unknown('The request to Facebook did not complete; checking whether the post went out.', { phase: err.phase, code: err.code ?? null, ...evidence });
}

// ================================================================================================
// the connector
// ================================================================================================

export type FacebookConnector = Connector<FacebookSettings> & { needsPublicMediaUrl: (postTypeId: string) => boolean };

export function createFacebookConnector(options: FacebookConnectorOptions = {}): FacebookConnector {
  const pollIntervalMs = options.pollIntervalMs ?? 15 * SECOND;
  const maxUploadWaitMs = options.maxUploadWaitMs ?? 4 * 60 * SECOND;
  const sleep = options.sleep ?? abortableSleep;

  function version(ctx: { config: { instagramGraphVersion: string } }): string {
    return ctx.config.instagramGraphVersion;
  }

  function publicUrl(ctx: Ctx, m: Pick<PartMedia, 'assetId' | 'renditionId'>): string {
    if (!ctx.config.mediaPublicUrl) {
      throw new ConnectorError('validation', 'Facebook downloads photos and reels from a public link. Use an https APP_URL, or set MEDIA_PUBLIC_URL on a PC (see docs/guides/public-media-tunnel.md).', {
        rule: 'media.public_url',
      });
    }
    try {
      return ctx.media.publicUrl({ assetId: m.assetId, renditionId: m.renditionId });
    } catch (err) {
      throw new ConnectorError('validation', 'Could not create a public link for the media. Check MEDIA_PUBLIC_URL.', { rule: 'media.public_url', cause: err });
    }
  }

  // ------------------------------------------------------------------------------ connect helpers

  /** The Pages a token can work on (user token), or the Page itself (Page token). Spec §2. */
  async function pagesOf(ctx: ConnectCtx, token: string): Promise<api.PageAccount[]> {
    const v = version(ctx);
    const res = await call(() => api.getAccounts(ctx.http, { version: v, token, signal: ctx.signal }));
    if (res.ok) {
      const parsed = api.accountsSchema.safeParse(res.json);
      if (!parsed.success) throw new ConnectorError('validation', FACEBOOK_TEXT.unexpected, { field: 'accessToken' });
      return parsed.data.data;
    }
    if (isInvalidParameter(res)) {
      // A Page has no `accounts` edge: the token may be the Page's own (only a Page has a category).
      const me = await call(() => api.getMeAsPage(ctx.http, { version: v, token, signal: ctx.signal }));
      if (me.ok) {
        const page = api.meAsPageSchema.safeParse(me.json);
        if (page.success) return [{ id: page.data.id, name: page.data.name, access_token: token }];
      }
    }
    throw errorFromResponse(res, ctx.now());
  }

  /** The Page token's expiry (spec §2): known (null = never) or unknown when Meta does not say. */
  async function tokenExpiry(ctx: ConnectCtx, pageToken: string): Promise<{ known: true; expiresAt: Date | null } | { known: false }> {
    try {
      const res = await api.debugToken(ctx.http, { version: version(ctx), token: pageToken, signal: ctx.signal });
      if (!res.ok) return { known: false };
      const parsed = api.debugTokenSchema.safeParse(res.json);
      if (!parsed.success || parsed.data.data.expires_at === undefined) return { known: false };
      const at = parsed.data.data.expires_at;
      return { known: true, expiresAt: at > 0 ? new Date(at * 1000) : null };
    } catch (err) {
      if (err instanceof HttpTransportError) return { known: false };
      throw err;
    }
  }

  /** The Page picture for the channel card; null when Meta does not give it (spec §2, VERIFY). */
  async function pagePicture(ctx: ConnectCtx, pageToken: string, pageId: string): Promise<string | null> {
    try {
      const res = await api.getPagePicture(ctx.http, { version: version(ctx), token: pageToken, pageId, signal: ctx.signal });
      if (!res.ok) return null;
      const parsed = api.pictureSchema.safeParse(res.json);
      const url = parsed.success ? parsed.data.data.url : undefined;
      return url !== undefined && url.startsWith('https://') ? url : null;
    } catch (err) {
      if (err instanceof HttpTransportError) return null;
      throw err;
    }
  }

  // ------------------------------------------------------------------------------ reel helpers

  /** Reads a video's status. Throws ConnectorError for platform answers other than success. */
  async function readStatus(ctx: Ctx, token: string, videoId: string): Promise<Status> {
    const res = await call(() => api.getVideo(ctx.http, { version: version(ctx), token, videoId, fields: 'status', signal: ctx.signal }));
    if (!res.ok) throw errorFromResponse(res, ctx.now());
    const parsed = api.videoStatusSchema.safeParse(res.json);
    if (!parsed.success) throw new ConnectorError('transient', 'Facebook returned an unreadable video status; retrying.');
    return parsed.data.status ?? {};
  }

  /** Waits until Meta has the whole file. Throws ConnectorError otherwise. */
  async function waitUploaded(ctx: Ctx, token: string, videoId: string): Promise<void> {
    const maxPolls = Math.max(1, Math.ceil(maxUploadWaitMs / pollIntervalMs) + 1);
    for (let poll = 1; poll <= maxPolls; poll++) {
      const s = await readStatus(ctx, token, videoId);
      const state = uploadState(s);
      if (state === 'done') return;
      if (state === 'failed') {
        const why = errorText(s);
        throw new ConnectorError('media_rejected', `Facebook could not take the video${why ? `: ${why}` : ". Check that Cloudy's media link is reachable from the internet."}`, { rule: 'video.upload' });
      }
      if (state === 'expired') throw new ConnectorError('transient', 'The Facebook upload expired; it will be prepared again.');
      if (poll === maxPolls) break;
      try {
        await sleep(pollIntervalMs, ctx.signal);
      } catch {
        break;
      }
    }
    throw new ConnectorError('transient', 'Facebook is still receiving the video; prepare will run again.');
  }

  /** A prepared reel that is still usable (`ready`), or `gone` (prepare a new one). */
  async function reuseStatus(ctx: Ctx, token: string, videoId: string): Promise<'ready' | 'gone'> {
    const res = await call(() => api.getVideo(ctx.http, { version: version(ctx), token, videoId, fields: 'status', signal: ctx.signal }));
    if (!res.ok) {
      if (isMissingObject(res)) return 'gone';
      throw errorFromResponse(res, ctx.now());
    }
    const parsed = api.videoStatusSchema.safeParse(res.json);
    if (!parsed.success) return 'gone';
    const s = parsed.data.status ?? {};
    if (published(s)) {
      ctx.log.warn({ connector: 'facebook', video_id: videoId }, 'prepared reel is already published; reusing it (never uploading a second one)');
      return 'ready';
    }
    const state = uploadState(s);
    if (state === 'done') return 'ready';
    if (state === 'waiting') {
      await waitUploaded(ctx, token, videoId);
      return 'ready';
    }
    return 'gone';
  }

  async function prepareReel(ctx: Ctx, token: string, part: PartInput, settings: FacebookSettings, prev: PreparedRef | null): Promise<PrepareOutcome> {
    const m = part.media[0];
    if (part.media.length !== 1 || !m || m.kind !== 'video') return { status: 'failed', kind: 'validation', message: 'A Facebook reel needs exactly one video.', rule: 'media.count' };
    const pageId = ctx.channel.externalId;
    const fingerprint = reelFingerprint(ctx, part, settings);
    const log = ctx.log.child({ connector: 'facebook', part_id: part.id });
    const old = parseReelRef(prev);
    if (old && old.fingerprint === fingerprint && old.pageId === pageId) {
      const lifeLeftMs = reelExpiresAt(old).getTime() - Math.max(ctx.now().getTime(), part.dueAt.getTime());
      if (lifeLeftMs >= REEL_REUSE_MARGIN_MS && (await reuseStatus(ctx, token, old.videoId)) === 'ready') {
        log.debug({ video_id: old.videoId }, 'reusing prepared reel');
        return { status: 'prepared', preparedRef: { ...old }, expiresAt: reelExpiresAt(old) };
      }
    }
    const fileUrl = publicUrl(ctx, m);
    const createdAt = ctx.now();
    const started = await call(() => api.startReel(ctx.http, { version: version(ctx), token, pageId, signal: ctx.signal }));
    if (!started.ok) throw errorFromResponse(started, ctx.now());
    const start = api.reelStartSchema.safeParse(started.json);
    if (!start.success) throw new ConnectorError('transient', 'Facebook did not return a video id; retrying.');
    const videoId = start.data.video_id;
    const up = await call(() => api.uploadReelFromUrl(ctx.http, { version: version(ctx), token, videoId, fileUrl, signal: ctx.signal }));
    if (!up.ok) throw errorFromResponse(up, ctx.now());
    const upParsed = api.uploadSchema.safeParse(up.json);
    if (upParsed.success && !upParsed.data.success) {
      throw new ConnectorError('media_rejected', "Facebook could not download the video. Check that Cloudy's media link is reachable from the internet.", { rule: 'media.public_url' });
    }
    await waitUploaded(ctx, token, videoId);
    const ref: FacebookReelRef = { v: 1, kind: 'facebook_reel', pageId, videoId, createdAt: createdAt.toISOString(), fingerprint };
    log.info({ video_id: videoId }, 'facebook reel uploaded');
    return { status: 'prepared', preparedRef: { ...ref }, expiresAt: reelExpiresAt(ref) };
  }

  // ------------------------------------------------------------------------------ lookup (spec §4)

  /** The Page's newest posts: one whose text matches, created after dispatch − 2 min, not claimed by another delivery. */
  async function findRecentPost(ctx: Ctx, token: string, part: PartInput, dispatchedAt: Date, claimed: ReadonlySet<string>): Promise<api.FacebookPost | null> {
    const res = await call(() => api.listRecentPosts(ctx.http, { version: version(ctx), token, pageId: ctx.channel.externalId, signal: ctx.signal }));
    if (!res.ok) throw errorFromResponse(res, ctx.now());
    const parsed = api.feedSchema.safeParse(res.json);
    if (!parsed.success) throw new ConnectorError('transient', 'Facebook returned an unreadable list of posts; retrying.');
    const want = normaliseForFingerprint(part.text);
    const since = lookupWindowStart(dispatchedAt).getTime();
    const candidates = parsed.data.data
      .map((p) => ({ p, t: parsePlatformTime(p.created_time) }))
      .filter(({ t }) => t !== null && t.getTime() >= since)
      .filter(({ p }) => normaliseForFingerprint(p.message) === want)
      .filter(({ p }) => !claimed.has(p.id))
      .sort((a, b) => Math.abs((a.t?.getTime() ?? 0) - dispatchedAt.getTime()) - Math.abs((b.t?.getTime() ?? 0) - dispatchedAt.getTime()));
    return candidates[0]?.p ?? null;
  }

  async function verifyPost(ctx: Ctx, token: string, postId: string): Promise<VerifyResult> {
    const res = await call(() => api.getPost(ctx.http, { version: version(ctx), token, postId, signal: ctx.signal }));
    if (res.ok) {
      const parsed = api.postSchema.safeParse(res.json);
      if (!parsed.success) throw new ConnectorError('transient', 'Facebook returned an unreadable post; checking again later.');
      const permalink = fullPermalink(parsed.data.permalink_url) ?? postPermalink(parsed.data.id);
      return { status: 'live', permalink };
    }
    if (isMissingObject(res)) return { status: 'missing', reason: 'The post no longer exists on Facebook.' };
    throw errorFromResponse(res, ctx.now());
  }

  const connector: FacebookConnector = {
    manifest,
    // Meta downloads photos and reels from the signed link; a text post has no media (spec §7).
    needsPublicMediaUrl: (postTypeId: string) => postTypeId !== 'text',

    // --------------------------------------------------------------------------------- connect
    async connect(ctx: ConnectCtx, input) {
      if (input.kind !== 'token') throw new ConnectorError('validation', 'Facebook connects with a pasted access token.', { field: 'accessToken' });
      const token = input.accessToken.trim();
      const pages = await pagesOf(ctx, token);
      if (pages.length === 0) throw new ConnectorError('validation', FACEBOOK_TEXT.noPage, { field: 'accessToken' });
      // Meta: the token must come from someone "who can perform the CREATE_CONTENT task on the Page".
      const usable = pages.filter((p) => p.tasks === undefined || p.tasks.includes(CREATE_CONTENT));
      if (usable.length === 0) throw new ConnectorError('validation', FACEBOOK_TEXT.cannotPost, { field: 'accessToken' });
      let page: api.PageAccount | undefined;
      if (input.accountId !== undefined) {
        page = usable.find((p) => p.id === input.accountId);
        if (!page) {
          throw new ConnectorError('validation', pages.some((p) => p.id === input.accountId) ? FACEBOOK_TEXT.cannotPost : FACEBOOK_TEXT.notThatPage, { field: 'pageId' });
        }
      } else if (usable.length > 1) {
        throw new AccountChoiceNeeded(usable.map((p) => ({ id: p.id, name: p.name.trim() !== '' ? p.name : p.id })));
      } else {
        page = usable[0];
      }
      if (!page) throw new ConnectorError('validation', FACEBOOK_TEXT.noPage, { field: 'accessToken' });
      const pageToken = page.access_token;
      if (!pageToken) throw new ConnectorError('validation', FACEBOOK_TEXT.noPageToken, { field: 'accessToken' });
      const expiry = await tokenExpiry(ctx, pageToken);
      if (expiry.known && expiry.expiresAt && expiry.expiresAt.getTime() - ctx.now().getTime() < FACEBOOK_LIMITS.minTokenLifetimeSeconds * SECOND) {
        throw new ConnectorError('validation', FACEBOOK_TEXT.shortLived, { field: 'accessToken' });
      }
      const name = page.name.trim() !== '' ? page.name : page.id;
      const avatarUrl = await pagePicture(ctx, pageToken, page.id);
      ctx.log.info(
        { connector: 'facebook', external_id: page.id, expires: expiry.known ? (expiry.expiresAt ? expiry.expiresAt.toISOString() : 'never') : 'unknown' },
        'facebook page token validated',
      );
      return {
        externalId: page.id,
        displayName: name,
        handle: null,
        avatarUrl,
        // Spec §2: only the Page token is kept; the pasted user token is not stored.
        credential: { kind: 'token', secret: { accessToken: pageToken, tokenType: 'bearer' }, expiresAt: expiry.known ? expiry.expiresAt : null, refreshAfter: null },
        capabilities: { ...manifest.capabilities },
        settings: { pageName: name },
        info: { pageName: name, expiryKnown: expiry.known },
      };
    },

    // --------------------------------------------------------------------------------- refresh
    async refresh(ctx: RefreshCtx, credential: CredentialData) {
      // Nothing to renew (spec §2). A still-valid token is handed back unchanged; an expired one needs a new paste.
      if (credential.expiresAt && credential.expiresAt.getTime() <= ctx.now().getTime()) throw new ConnectorError('auth_revoked', FACEBOOK_TEXT.expired);
      return { credential: { ...credential, refreshAfter: null } };
    },

    // --------------------------------------------------------------------------------- probe
    async probe(ctx: Ctx): Promise<ProbeResult> {
      try {
        const token = await ctx.getAccessToken();
        const res = await call(() => api.getPage(ctx.http, { version: version(ctx), token, pageId: ctx.channel.externalId, signal: ctx.signal }));
        if (!res.ok) throw errorFromResponse(res, ctx.now());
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
        out.push({ status: 'blocking', rule: 'post_type', message: `Unknown Facebook post type "${part.postTypeId}".`, field: 'postType' });
        return out;
      }
      if (settings.postType !== part.postTypeId) {
        out.push({ status: 'blocking', rule: 'post_type.mismatch', message: 'The post type in the settings does not match this post.', field: 'postType' });
      }
      const n = assets.length;
      if (n < def.media.min || n > def.media.max) {
        const want = def.media.max === 0 ? 'no media' : def.media.min === def.media.max ? `${def.media.min} media item${def.media.max === 1 ? '' : 's'}` : `${def.media.min} to ${def.media.max} media items`;
        out.push({ status: 'blocking', rule: 'media.count', message: `A Facebook ${def.label.toLowerCase()} post takes ${want} (got ${n}).`, field: 'media' });
      }
      for (const a of assets) {
        if (!(def.media.kinds as readonly string[]).includes(a.kind)) {
          out.push({ status: 'blocking', rule: 'media.kind', message: `A Facebook ${def.label.toLowerCase()} post cannot contain ${a.kind === 'video' ? 'videos' : 'images'}.`, assetId: a.assetId, field: 'media' });
        }
      }
      const chars = countCodePoints(part.text);
      if (chars > FACEBOOK_LIMITS.textMaxChars) {
        out.push({ status: 'blocking', rule: 'text.max', message: `The text has ${chars} characters; Cloudy allows ${FACEBOOK_LIMITS.textMaxChars} on Facebook.`, field: 'text' });
      }
      if (part.postTypeId === 'text' && part.text.trim() === '') {
        out.push({ status: 'blocking', rule: 'text.required', message: 'A Facebook text post needs some text.', field: 'text' });
      }
      for (const [assetId, alt] of Object.entries(settings.altTexts ?? {})) {
        if (countCodePoints(alt) > FACEBOOK_LIMITS.altTextMaxChars) {
          out.push({ status: 'blocking', rule: 'text.alt_text.max', message: `Alt text is limited to ${FACEBOOK_LIMITS.altTextMaxChars} characters.`, assetId, field: 'altTexts' });
        }
      }
      return out;
    },

    // --------------------------------------------------------------------------------- prepare
    async prepare(ctx, part, settings, prev): Promise<PrepareOutcome> {
      const postType = part.postTypeId;
      if (postType !== 'text' && postType !== 'image' && postType !== 'reel') {
        return { status: 'failed', kind: 'validation', message: `Unknown Facebook post type "${postType}".`, rule: 'post_type' };
      }
      try {
        if (postType === 'reel') return await prepareReel(ctx, await ctx.getAccessToken(), part, settings, prev);
        if (postType === 'text' && part.media.length > 0) return { status: 'failed', kind: 'validation', message: 'A Facebook text post takes no media.', rule: 'media.count' };
        if (postType === 'image' && (part.media.length !== 1 || part.media[0]?.kind !== 'image')) {
          return { status: 'failed', kind: 'validation', message: 'A Facebook photo post needs exactly one image.', rule: 'media.count' };
        }
        // Nothing is sent before the due time for text and photo posts (spec §4).
        const ref: FacebookPostRef = { v: 1, kind: 'facebook_post', pageId: ctx.channel.externalId, postType, preparedAt: ctx.now().toISOString() };
        return { status: 'prepared', preparedRef: { ...ref } };
      } catch (err) {
        if (err instanceof ConnectorError) return prepareFailure(err);
        if (err instanceof HttpTransportError) return prepareFailure(transportError(err));
        throw err;
      }
    },

    // --------------------------------------------------------------------------------- commit
    async commit(ctx, part, settings, preparedRef, _idemKey): Promise<Outcome> {
      const pageId = ctx.channel.externalId;
      const reel = part.postTypeId === 'reel' ? parseReelRef(preparedRef) : null;
      if (part.postTypeId === 'reel') {
        if (!reel || reel.pageId !== pageId) return outcomes.notSent('transient', 'The reel is not uploaded yet; it will be prepared again.');
        if (reelExpiresAt(reel).getTime() <= ctx.now().getTime()) return outcomes.notSent('transient', 'The uploaded reel is too old; it will be prepared again.');
      }
      let token: string;
      let imageUrl: string | null = null;
      try {
        token = await ctx.getAccessToken();
        if (part.postTypeId === 'image') {
          const m = part.media[0];
          if (!m || m.kind !== 'image') return outcomes.rejected('validation', 'A Facebook photo post needs exactly one image.', { field: 'media' });
          imageUrl = publicUrl(ctx, m);
        }
      } catch (err) {
        if (err instanceof ConnectorError) return outcomes.notSent(nonUnknown(err.kind), err.userMessage, err.retryAt);
        throw err;
      }
      const log = ctx.log.child({ connector: 'facebook', part_id: part.id });
      const now = ctx.now();

      if (reel) {
        const evidence: JsonObject = { videoId: reel.videoId };
        let res: HttpResponse;
        try {
          res = await api.publishReel(ctx.http, { version: version(ctx), token, pageId, videoId: reel.videoId, description: part.text, title: settings.title ?? null, signal: ctx.signal });
        } catch (err) {
          if (!(err instanceof HttpTransportError)) throw err;
          log.warn({ phase: err.phase, code: err.code, video_id: reel.videoId }, 'reel publish outcome unknown (transport)');
          return transportOutcome(err, evidence);
        }
        if (!res.ok) return failedPublish(res, now, evidence);
        const parsed = api.finishSchema.safeParse(res.json);
        if (!parsed.success || parsed.data.success === false) {
          return outcomes.unknown('Facebook did not confirm the reel; checking whether it went out.', { status: res.status, ...evidence }, responseExcerpt(res));
        }
        log.info({ platform_id: reel.videoId }, 'facebook reel published');
        // The permalink comes from verify (spec §4).
        return outcomes.accepted(reel.videoId);
      }

      let res: HttpResponse;
      const kind = part.postTypeId === 'image' ? 'photo' : 'text';
      try {
        res =
          imageUrl !== null
            ? await api.createPhotoPost(ctx.http, { version: version(ctx), token, pageId, url: imageUrl, caption: part.text, altText: part.media[0] ? altTextFor(part.media[0], settings) : null, signal: ctx.signal })
            : await api.createFeedPost(ctx.http, { version: version(ctx), token, pageId, message: part.text, signal: ctx.signal });
      } catch (err) {
        if (!(err instanceof HttpTransportError)) throw err;
        log.warn({ phase: err.phase, code: err.code, kind }, 'facebook post outcome unknown (transport)');
        return transportOutcome(err, { kind });
      }
      if (!res.ok) return failedPublish(res, now, { kind });
      // A photo answers { id: photo id, post_id: Page post id }: the post id is what the Page shows.
      const parsed = api.photoCreatedSchema.safeParse(res.json);
      if (!parsed.success) return outcomes.unknown('Facebook answered without a post id; checking whether it went out.', { status: res.status, kind }, responseExcerpt(res));
      const id: string = parsed.data.post_id ?? parsed.data.id;
      log.info({ platform_id: id, kind }, 'facebook post published');
      return outcomes.accepted(platformId(id), postPermalink(id));
    },

    // --------------------------------------------------------------------------------- reconcile
    async reconcile(ctx, attempt: AttemptInput, part, preparedRef): Promise<ReconcileResult> {
      const token = await ctx.getAccessToken();
      const plan = lookupPlan(attempt.dispatchedAt, ctx.now());

      if (part.postTypeId === 'reel') {
        const ref = parseReelRef(preparedRef);
        if (!ref) return { unknowable: true, evidence: { note: 'No uploaded reel is recorded for this post, so its status cannot be read.' } };
        const res = await call(() => api.getVideo(ctx.http, { version: version(ctx), token, videoId: ref.videoId, fields: 'status', signal: ctx.signal }));
        if (!res.ok) {
          // A video Cloudy uploaded does not vanish by itself: a person decides (spec §4).
          if (isMissingObject(res)) return { unknowable: true, evidence: { videoId: ref.videoId, note: 'Facebook no longer knows the uploaded video.' } };
          throw errorFromResponse(res, ctx.now());
        }
        const parsed = api.videoStatusSchema.safeParse(res.json);
        if (!parsed.success) throw new ConnectorError('transient', 'Facebook returned an unreadable video status; checking again.');
        const s = parsed.data.status ?? {};
        const pub = s.publishing_phase;
        const evidence: JsonObject = { videoId: ref.videoId, videoStatus: s.video_status ?? null, publishing: pub?.status ?? null, publishStatus: pub?.publish_status ?? null };
        if (published(s)) return { found: { platformId: platformId(ref.videoId) } };
        if (publishFailed(s)) {
          const why = errorText(s);
          return { rejected: { kind: 'media_rejected', message: `Facebook could not publish the reel${why ? `: ${why}` : '.'}` } };
        }
        if (s.video_status === 'expired') return { absent: true, reprepare: true, evidence };
        if (s.video_status === 'error' || s.video_status === 'upload_failed') {
          const why = errorText(s);
          return { rejected: { kind: 'media_rejected', message: `Facebook could not take the video${why ? `: ${why}` : '.'}` } };
        }
        if (pub?.publish_status === 'scheduled') return { unknowable: true, evidence: { ...evidence, note: 'Facebook holds the reel as scheduled, which Cloudy never asks for.' } };
        if (pub?.status !== undefined && pub.status !== 'not_started') return { unknowable: true, evidence: { ...evidence, note: 'Unrecognised publishing status.' } };
        // Publishing has not started: Meta may still be taking the finish call in. Only the +5 min read may say absent.
        if (plan.action === 'wait') throw new ConnectorError('transient', 'Facebook may still be publishing; checking the reel again shortly.', { retryAt: plan.retryAt });
        if (!plan.decisive) throw new ConnectorError('transient', 'The reel has not started publishing yet; checking again at +5 min.', { retryAt: plan.retryAt });
        return { absent: true, evidence };
      }

      // Text and photo posts: the Page's newest posts (lookup, engine.md §10).
      if (plan.action === 'wait') throw new ConnectorError('transient', 'Too early to look for the post; checking again shortly.', { retryAt: plan.retryAt });
      const post = await findRecentPost(ctx, token, part, attempt.dispatchedAt, new Set(attempt.claimedPlatformIds ?? []));
      if (post) return { found: { platformId: platformId(post.id), permalink: fullPermalink(post.permalink_url) ?? postPermalink(post.id) } };
      if (!plan.decisive) throw new ConnectorError('transient', 'The post is not listed yet; checking again at +5 min.', { retryAt: plan.retryAt });
      return { absent: true, evidence: { lookup: 'No recent Page post matched the text after two reads.' } };
    },

    // --------------------------------------------------------------------------------- verify
    async verify(ctx, id): Promise<VerifyResult> {
      const token = await ctx.getAccessToken();
      // Page post ids are `{page-id}_{post-id}`; a reel is recorded by its video id (digits only).
      if (id.includes('_')) return verifyPost(ctx, token, id);
      const res = await call(() => api.getVideo(ctx.http, { version: version(ctx), token, videoId: id, fields: 'id,permalink_url,status', signal: ctx.signal }));
      if (!res.ok) {
        if (isMissingObject(res)) return { status: 'missing', reason: 'The reel no longer exists on Facebook.' };
        // A photo recorded by its photo id has no `status` field: read it as a post.
        if (isInvalidParameter(res)) return verifyPost(ctx, token, id);
        throw errorFromResponse(res, ctx.now());
      }
      const parsed = api.videoStatusSchema.safeParse(res.json);
      if (!parsed.success) throw new ConnectorError('transient', 'Facebook returned an unreadable video; checking again later.');
      const permalink = fullPermalink(parsed.data.permalink_url);
      // The video is there but Meta gives no status: it exists, so it is live.
      if (parsed.data.status === undefined) return { status: 'live', ...(permalink ? { permalink } : {}) };
      const s = parsed.data.status;
      if (publishFailed(s) || s.video_status === 'error' || s.video_status === 'upload_failed' || s.video_status === 'expired') {
        const why = errorText(s);
        return { status: 'missing', reason: `Facebook could not publish the reel${why ? `: ${why}` : '.'}` };
      }
      if (s.publishing_phase?.publish_status === 'published' || DONE.has(s.publishing_phase?.status ?? '')) return { status: 'live', ...(permalink ? { permalink } : {}) };
      return { status: 'processing', reason: 'Facebook is still processing the reel.', ...(permalink ? { permalink } : {}) };
    },
  };

  return connector;
}

export const facebookConnector: FacebookConnector = createFacebookConnector();
