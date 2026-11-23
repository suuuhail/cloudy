/**
 * Instagram connector (connectors.md §3, platforms/instagram.md v2, ADR 0006). Instagram API with
 * Unified login on graph.facebook.com, owner-pasted token from the Meta app's "Generate access
 * tokens", media passed as public https URLs (MEDIA_PUBLIC_URL, or APP_URL/m/… on Hostinger).
 *
 * | Operation | Calls (spec §4)                                                                         |
 * |-----------|-----------------------------------------------------------------------------------------|
 * | connect   | GET /me/assigned_instagram_accounts, then GET /{ig_id} for the card (spec §2)           |
 * | refresh   | none: the expiry is the owner's; an expired token needs a new paste (spec §3)            |
 * | probe     | GET /{ig_id}/content_publishing_limit (live quota)                                      |
 * | prepare   | POST /{ig_id}/media (image / reel / carousel items + carousel), poll until FINISHED     |
 * | commit    | POST /{ig_id}/media_publish (the irreversible call), then GET /{media_id} permalink     |
 * | reconcile | container status: PUBLISHED found (id by recent-media lookup), FINISHED/IN_PROGRESS     |
 * |           | absent, EXPIRED absent + re-prepare, ERROR rejected; container gone: lookup only         |
 * | verify    | GET /{media_id}?fields=id,permalink (404 / "does not exist" = missing)                  |
 * | places    | presets and places used before (no call); GET /pages/search for text, GET /{page} for  |
 * |           | a pasted link or id; a refused search is a note, not an error (spec §4a, places.ts)     |
 * | audio     | GET /ig_audio (trending without a query); a refused search is a note (spec §4b,        |
 * |           | audio.ts); a reel's track goes into its container as `audio_configuration`             |
 *
 * Operations never touch the database; they return data for the engine to persist.
 * `reconcile` throws `ConnectorError('transient', …, { retryAt })` when it cannot decide yet
 * (lookup reads before +5 min, platform errors): call it again at `retryAt`.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  countCodePoints,
  countHashtags,
  countMentions,
  INSTAGRAM_LIMITS,
  type ErrorKind,
  type InstagramSettings,
  type ValidationResult,
} from '@cloudclipp/shared';
import { lookupPlan, lookupWindowStart, normaliseForFingerprint, parsePlatformTime } from '@cloudclipp/shared/connectors-extra/index';
import { HttpTransportError, responseExcerpt, type HttpResponse } from '../http';
import {
  ConnectorError,
  outcomes,
  platformId,
  type AttemptInput,
  type AudioSearchResult,
  type ConnectCtx,
  type Connector,
  type CredentialData,
  type Ctx,
  type JsonObject,
  type Outcome,
  type PartInput,
  type PartMedia,
  type PlaceResult,
  type PlaceSearchResult,
  type PrepareOutcome,
  type PreparedRef,
  type ProbeResult,
  type ReconcileResult,
  type RefreshCtx,
  type VerifyResult,
} from '../sdk';
import * as api from './api';
import { AUDIO_TEXT, audioFingerprint, audioListOf, audioParam, audioSearchNote, shapeOf, tracksOf } from './audio';
import { classifyInstagramError, instagramUserMessage, isInvalidLocation, isMissingContainer, isMissingObject, isNotProfessionalAccount, type InstagramErrorClass } from './errors';
import { manifest } from './manifest';
import { hasLocation, localPlaces, matchesName, mergePlaces, pagePlace, parsePlaceInput, PLACE_TEXT, SUGGESTION_LIMIT, uncheckedPlace, type PlaceInput } from './places';

const SECOND = 1000;
const HOUR = 3600 * SECOND;

const NOT_PROFESSIONAL = 'Switch this account to a professional account.';
/** Containers expire 24 h after creation; reuse one only with this much life left after due time. */
const CONTAINER_LIFETIME_MS = INSTAGRAM_LIMITS.containerLifetimeSeconds * SECOND;
const CONTAINER_REUSE_MARGIN_MS = HOUR;

type NonUnknownKind = Exclude<ErrorKind, 'outcome_unknown'>;

export interface InstagramConnectorOptions {
  /** Container status poll interval (spec §4: Meta recommends once per minute). */
  pollIntervalMs?: number;
  /** Longest wait for a container with video in one prepare run (spec §4: no more than 5 min). */
  maxVideoWaitMs?: number;
  /** Longest wait for image-only containers. */
  maxImageWaitMs?: number;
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

export const MEDIA_TYPES = ['IMAGE', 'REELS', 'CAROUSEL'] as const;
type IgMediaType = (typeof MEDIA_TYPES)[number];

export const instagramPreparedRefSchema = z.object({
  v: z.literal(1),
  kind: z.literal('instagram_container'),
  igUserId: z.string().min(1),
  containerId: z.string().min(1),
  childIds: z.array(z.string()),
  mediaType: z.enum(MEDIA_TYPES),
  createdAt: z.string(),
  /** Hash of everything that went into the container (caption, media, settings). */
  fingerprint: z.string(),
});
export type InstagramPreparedRef = z.infer<typeof instagramPreparedRefSchema>;

function parseRef(ref: PreparedRef | null): InstagramPreparedRef | null {
  if (!ref) return null;
  const r = instagramPreparedRefSchema.safeParse(ref);
  return r.success ? r.data : null;
}

function refToJson(r: InstagramPreparedRef): PreparedRef {
  return { ...r, childIds: [...r.childIds] };
}

function refExpiresAt(r: InstagramPreparedRef): Date {
  return new Date(Date.parse(r.createdAt) + CONTAINER_LIFETIME_MS);
}

function mediaTypeFor(postTypeId: string): IgMediaType | null {
  if (postTypeId === 'image') return 'IMAGE';
  if (postTypeId === 'reel') return 'REELS';
  if (postTypeId === 'carousel') return 'CAROUSEL';
  return null;
}

function altTextFor(m: PartMedia, settings: InstagramSettings): string | null {
  const own = settings.altTexts?.[m.assetId];
  return own !== undefined && own !== '' ? own : m.altText;
}

function fingerprintOf(ctx: Ctx, part: PartInput, settings: InstagramSettings): string {
  const material = {
    ig: ctx.channel.externalId,
    postType: part.postTypeId,
    caption: part.text,
    media: part.media.map((m) => [m.assetId, m.renditionId, m.kind, altTextFor(m, settings), m.coverMs]),
    shareToFeed: settings.shareToFeed,
    thumbOffsetMs: settings.thumbOffsetMs ?? null,
    coverAssetId: settings.coverAssetId ?? null,
    // Only when set, so posts without a location keep the fingerprint they had before §4a.
    ...(settings.location ? { location: settings.location.id } : {}),
    // Reels only, and only when set, so reels without audio keep their fingerprint (spec §4b).
    ...(part.postTypeId === 'reel' ? audioFingerprint(settings) : {}),
  };
  return createHash('sha256').update(JSON.stringify(material)).digest('hex');
}

// ================================================================================================
// error helpers
// ================================================================================================

function nonUnknown(kind: ErrorKind): NonUnknownKind {
  return kind === 'outcome_unknown' ? 'transient' : kind;
}

function errorFromClass(c: InstagramErrorClass): ConnectorError {
  return new ConnectorError(c.row.kind, instagramUserMessage(c), {
    status: c.facts.status ?? 0,
    ...(c.platformCode ? { platformCode: c.platformCode } : {}),
    ...(c.retryAt ? { retryAt: c.retryAt } : {}),
    ...(c.row.field ? { field: c.row.field } : {}),
    ...(c.row.rule ? { rule: c.row.rule } : {}),
  });
}

const INVALID_LOCATION = 'Instagram refused this location. Choose another place.';

function errorFromResponse(res: HttpResponse, now: Date): ConnectorError {
  if (isInvalidLocation(res)) return new ConnectorError('validation', INVALID_LOCATION, { status: res.status, field: 'location', rule: 'location' });
  if (isNotProfessionalAccount(res)) return new ConnectorError('validation', NOT_PROFESSIONAL, { status: res.status, field: 'accessToken', rule: 'account_type' });
  return errorFromClass(classifyInstagramError(res, now));
}

function transportError(err: HttpTransportError): ConnectorError {
  return new ConnectorError('transient', `Could not reach Instagram (${err.code ?? err.phase}); retrying.`, { cause: err });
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

async function accessToken(ctx: Ctx): Promise<string> {
  return ctx.getAccessToken();
}

// ================================================================================================
// location (spec §4a)
// ================================================================================================

function locationParam(settings: InstagramSettings): { location_id?: string } {
  return settings.location ? { location_id: settings.location.id } : {};
}

/** The note shown when Meta's name search could not run (spec §4a): never an error, the box keeps working. */
function searchNote(err: ConnectorError): string {
  if (err.kind === 'auth_revoked') return err.userMessage;
  if (err.kind === 'transient' || err.kind === 'rate_limited') return PLACE_TEXT.searchBusy;
  return PLACE_TEXT.searchRefused;
}

// ================================================================================================
// the connector
// ================================================================================================

/**
 * Optional engine hook (engine/connector-extras.ts `ConnectorEngineExtras`), declared structurally:
 * Instagram downloads media from MEDIA_PUBLIC_URL, so pre-due checks HEAD the public URL.
 */
export interface InstagramConnectorExtras {
  needsPublicMediaUrl: true;
}

export type InstagramConnector = Connector<InstagramSettings> & InstagramConnectorExtras;

export function createInstagramConnector(options: InstagramConnectorOptions = {}): InstagramConnector {
  const pollIntervalMs = options.pollIntervalMs ?? 60 * SECOND;
  const maxVideoWaitMs = options.maxVideoWaitMs ?? 5 * 60 * SECOND;
  const maxImageWaitMs = options.maxImageWaitMs ?? 3 * 60 * SECOND;
  const sleep = options.sleep ?? abortableSleep;

  function version(ctx: { config: { instagramGraphVersion: string } }): string {
    return ctx.config.instagramGraphVersion;
  }

  /** Polls a container until FINISHED (or PUBLISHED). Throws ConnectorError otherwise. */
  async function waitUntilFinished(ctx: Ctx, token: string, containerId: string, maxWaitMs: number): Promise<'FINISHED' | 'PUBLISHED'> {
    const maxPolls = Math.max(1, Math.ceil(maxWaitMs / pollIntervalMs) + 1);
    for (let poll = 1; poll <= maxPolls; poll++) {
      const res = await call(() => api.getContainerStatus(ctx.http, { version: version(ctx), token, containerId, signal: ctx.signal }));
      if (!res.ok) throw errorFromResponse(res, ctx.now());
      const parsed = api.containerStatusSchema.safeParse(res.json);
      if (!parsed.success) throw new ConnectorError('transient', 'Instagram returned an unreadable container status; retrying.');
      const code = parsed.data.status_code;
      if (code === 'FINISHED' || code === 'PUBLISHED') return code;
      if (code === 'ERROR') {
        throw new ConnectorError('media_rejected', `Instagram could not process the media${parsed.data.status ? `: ${parsed.data.status}` : '.'}`, { rule: 'media.container' });
      }
      if (code === 'EXPIRED') throw new ConnectorError('transient', 'The Instagram media container expired; it will be prepared again.');
      if (poll === maxPolls) break;
      try {
        await sleep(pollIntervalMs, ctx.signal);
      } catch {
        throw new ConnectorError('transient', 'Instagram is still processing the media; prepare will run again.');
      }
    }
    throw new ConnectorError('transient', 'Instagram is still processing the media; prepare will run again.');
  }

  function publicUrl(ctx: Ctx, assetId: string, renditionId: string | null): string {
    if (!ctx.config.mediaPublicUrl) {
      throw new ConnectorError('validation', 'Instagram downloads media from a public link. Use an https APP_URL, or set MEDIA_PUBLIC_URL on a PC (see docs/guides/public-media-tunnel.md).', {
        rule: 'media.public_url',
      });
    }
    try {
      return ctx.media.publicUrl({ assetId, renditionId });
    } catch (err) {
      throw new ConnectorError('validation', 'Could not create a public link for the media. Check MEDIA_PUBLIC_URL.', { rule: 'media.public_url', cause: err });
    }
  }

  async function createContainer(ctx: Ctx, token: string, params: api.ContainerParams): Promise<string> {
    const res = await call(() => api.createContainer(ctx.http, { version: version(ctx), token, igUserId: ctx.channel.externalId, params, signal: ctx.signal }));
    if (!res.ok) throw errorFromResponse(res, ctx.now());
    const parsed = api.createdSchema.safeParse(res.json);
    if (!parsed.success) throw new ConnectorError('transient', 'Instagram did not return a container id; retrying.');
    return parsed.data.id;
  }

  async function buildContainers(ctx: Ctx, token: string, part: PartInput, settings: InstagramSettings, mediaType: IgMediaType): Promise<{ containerId: string; childIds: string[] }> {
    const caption = part.text;
    if (mediaType === 'IMAGE') {
      const m = part.media[0];
      if (!m || m.kind !== 'image') throw new ConnectorError('validation', 'An Instagram image post needs exactly one image.', { field: 'media' });
      const alt = altTextFor(m, settings);
      const containerId = await createContainer(ctx, token, {
        image_url: publicUrl(ctx, m.assetId, m.renditionId),
        caption,
        ...(alt ? { alt_text: alt } : {}),
        ...locationParam(settings),
      });
      await waitUntilFinished(ctx, token, containerId, maxImageWaitMs);
      return { containerId, childIds: [] };
    }
    if (mediaType === 'REELS') {
      const m = part.media[0];
      if (!m || m.kind !== 'video') throw new ConnectorError('validation', 'An Instagram reel needs exactly one video.', { field: 'media' });
      const params: api.ContainerParams = {
        media_type: 'REELS',
        video_url: publicUrl(ctx, m.assetId, m.renditionId),
        caption,
        share_to_feed: settings.shareToFeed ? 'true' : 'false',
        ...locationParam(settings),
        ...audioParam(settings),
      };
      if (settings.coverAssetId) params.cover_url = publicUrl(ctx, settings.coverAssetId, null);
      else if (settings.thumbOffsetMs !== undefined) params.thumb_offset = String(settings.thumbOffsetMs);
      else if (m.coverMs !== null) params.thumb_offset = String(m.coverMs);
      const containerId = await createContainer(ctx, token, params);
      await waitUntilFinished(ctx, token, containerId, maxVideoWaitMs);
      return { containerId, childIds: [] };
    }
    // CAROUSEL: one child per item, each finished before the parent is created.
    if (part.media.length < INSTAGRAM_LIMITS.carouselMinItems || part.media.length > INSTAGRAM_LIMITS.carouselMaxItems) {
      throw new ConnectorError('validation', `An Instagram carousel needs ${INSTAGRAM_LIMITS.carouselMinItems} to ${INSTAGRAM_LIMITS.carouselMaxItems} items.`, { field: 'media' });
    }
    const childIds: string[] = [];
    for (const m of part.media) {
      const url = publicUrl(ctx, m.assetId, m.renditionId);
      const params: api.ContainerParams =
        m.kind === 'video' ? { media_type: 'VIDEO', video_url: url, is_carousel_item: 'true' } : { image_url: url, is_carousel_item: 'true' };
      childIds.push(await createContainer(ctx, token, params));
    }
    for (let i = 0; i < childIds.length; i++) {
      const childId = childIds[i];
      const m = part.media[i];
      if (childId === undefined || m === undefined) continue;
      await waitUntilFinished(ctx, token, childId, m.kind === 'video' ? maxVideoWaitMs : maxImageWaitMs);
    }
    // Meta: location is "Not supported on images or videos in carousels": the parent only (spec §4a).
    const containerId = await createContainer(ctx, token, { media_type: 'CAROUSEL', children: childIds.join(','), caption, ...locationParam(settings) });
    await waitUntilFinished(ctx, token, containerId, part.media.some((m) => m.kind === 'video') ? maxVideoWaitMs : maxImageWaitMs);
    return { containerId, childIds };
  }

  /** Recent-media lookup for the published media id (fingerprint: caption + type, created after dispatch − 2 min). */
  async function findPublishedMedia(ctx: Ctx, token: string, part: PartInput, mediaType: IgMediaType | null, dispatchedAt: Date, claimed: ReadonlySet<string> = new Set()): Promise<api.InstagramMedia | null> {
    const res = await call(() => api.listRecentMedia(ctx.http, { version: version(ctx), token, igUserId: ctx.channel.externalId, signal: ctx.signal }));
    if (!res.ok) throw errorFromResponse(res, ctx.now());
    const parsed = api.mediaListSchema.safeParse(res.json);
    if (!parsed.success) throw new ConnectorError('transient', 'Instagram returned an unreadable media list; retrying.');
    const want = normaliseForFingerprint(part.text);
    const since = lookupWindowStart(dispatchedAt).getTime();
    // A reel reads back as media_type VIDEO; media_product_type REELS tells it apart (spec §4).
    const wantType = mediaType === 'CAROUSEL' ? 'CAROUSEL_ALBUM' : mediaType === 'REELS' ? 'VIDEO' : mediaType === 'IMAGE' ? 'IMAGE' : null;
    const typeMatches = (m: api.InstagramMedia): boolean => {
      if (mediaType === 'REELS' && m.media_product_type !== undefined) return m.media_product_type === 'REELS';
      return wantType === null || m.media_type === undefined || m.media_type === wantType;
    };
    const candidates = parsed.data.data
      .map((m) => ({ m, t: parsePlatformTime(m.timestamp) }))
      .filter(({ m, t }) => t !== null && t.getTime() >= since)
      .filter(({ m }) => normaliseForFingerprint(m.caption) === want)
      // A post already recorded for another delivery on this account is not this part's post.
      .filter(({ m }) => !claimed.has(m.id))
      .filter(({ m }) => typeMatches(m))
      .sort((a, b) => Math.abs((a.t?.getTime() ?? 0) - dispatchedAt.getTime()) - Math.abs((b.t?.getTime() ?? 0) - dispatchedAt.getTime()));
    return candidates[0]?.m ?? null;
  }

  async function readPermalink(ctx: Ctx, token: string, mediaId: string): Promise<string | undefined> {
    try {
      const res = await api.getMedia(ctx.http, { version: version(ctx), token, mediaId, fields: 'id,permalink,timestamp', signal: ctx.signal });
      if (!res.ok) return undefined;
      const parsed = api.mediaSchema.safeParse(res.json);
      return parsed.success ? parsed.data.permalink : undefined;
    } catch {
      return undefined; // spec §4: still accepted with the id; verify fills the permalink later
    }
  }

  const connector: InstagramConnector = {
    manifest,
    needsPublicMediaUrl: true,

    // --------------------------------------------------------------------------------- connect
    async connect(ctx: ConnectCtx, input) {
      if (input.kind !== 'token') throw new ConnectorError('validation', 'Instagram connects with a pasted access token.', { field: 'accessToken' });
      const token = input.accessToken.trim();
      const v = ctx.config.instagramGraphVersion;
      // Spec §2: the accounts this token can use. A dashboard test token is made for one account.
      const res = await call(() => api.getAssignedAccounts(ctx.http, { version: v, token, signal: ctx.signal }));
      if (!res.ok) throw errorFromResponse(res, ctx.now());
      const parsed = api.assignedAccountsSchema.safeParse(res.json);
      if (!parsed.success) throw new ConnectorError('validation', 'Instagram returned an unexpected answer for this token.', { field: 'accessToken' });
      const accounts = parsed.data.data;
      const first = accounts[0];
      if (first === undefined) {
        throw new ConnectorError('validation', 'This token has no Instagram account. Generate it again under "Generate access tokens" in your Meta app.', { field: 'accessToken' });
      }
      if (accounts.length > 1) {
        const names = accounts.map((a) => (a.username ? `@${a.username}` : a.id)).join(', ');
        throw new ConnectorError('validation', `This token covers several Instagram accounts (${names}). Generate a token for one account at a time.`, { field: 'accessToken' });
      }
      const igUserId = first.id;
      // The channel card: name and picture. If Meta refuses those fields, the username from the list is enough.
      let account: api.InstagramAccount | null = null;
      const acc = await call(() => api.getAccount(ctx.http, { version: v, token, igUserId, signal: ctx.signal }));
      if (acc.ok) {
        const a = api.accountSchema.safeParse(acc.json);
        if (a.success) account = a.data;
      } else {
        const failure = errorFromResponse(acc, ctx.now());
        if (failure.kind !== 'validation' || failure.rule === 'account_type') throw failure;
        ctx.log.warn({ connector: 'instagram', external_id: igUserId, platform_code: failure.platformCode ?? null }, 'instagram account details unavailable; using the username');
      }
      const username = account?.username ?? first.username ?? igUserId;
      ctx.log.info({ connector: 'instagram', external_id: igUserId, expires: input.expiresAt ? input.expiresAt.toISOString() : 'never' }, 'instagram token validated');
      return {
        externalId: igUserId,
        displayName: account?.name && account.name.trim() !== '' ? account.name : username,
        handle: username,
        avatarUrl: account?.profile_picture_url ?? null,
        credential: {
          kind: 'token',
          secret: { accessToken: token, tokenType: 'bearer' },
          // Spec §3: the lifetime comes from the owner's Meta login configuration (null: never expires).
          expiresAt: input.expiresAt ?? null,
          refreshAfter: null,
        },
        capabilities: { ...manifest.capabilities },
        settings: { username },
        info: { username },
      };
    },

    // --------------------------------------------------------------------------------- refresh
    async refresh(ctx: RefreshCtx, credential: CredentialData) {
      // Nothing to renew (spec §3, ADR 0006). A still-valid token is handed back unchanged; an expired one needs the owner.
      if (credential.expiresAt && credential.expiresAt.getTime() <= ctx.now().getTime()) {
        throw new ConnectorError('auth_revoked', 'The Instagram token ran out. Generate a new one in your Meta app and reconnect the channel.');
      }
      return { credential: { ...credential, refreshAfter: null } };
    },

    // --------------------------------------------------------------------------------- probe
    async probe(ctx: Ctx): Promise<ProbeResult> {
      try {
        const token = await accessToken(ctx);
        const res = await call(() => api.getPublishingLimit(ctx.http, { version: version(ctx), token, igUserId: ctx.channel.externalId, signal: ctx.signal }));
        if (!res.ok) throw errorFromResponse(res, ctx.now());
        const parsed = api.publishingLimitSchema.safeParse(res.json);
        const row = parsed.success ? parsed.data.data[0] : undefined;
        return {
          health: 'healthy',
          quota: {
            used: row?.quota_usage ?? 0,
            total: row?.config?.quota_total ?? INSTAGRAM_LIMITS.publishBudgetPer24h,
            resetAt: null, // rolling 24 h window
          },
        };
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
        out.push({ status: 'blocking', rule: 'post_type', message: `Unknown Instagram post type "${part.postTypeId}".`, field: 'postType' });
        return out;
      }
      if (settings.postType !== part.postTypeId) {
        out.push({ status: 'blocking', rule: 'post_type.mismatch', message: 'The post type in the settings does not match this post.', field: 'postType' });
      }
      const n = assets.length;
      if (n < def.media.min || n > def.media.max) {
        const want = def.media.min === def.media.max ? `${def.media.min}` : `${def.media.min} to ${def.media.max}`;
        out.push({ status: 'blocking', rule: 'media.count', message: `An Instagram ${def.label.toLowerCase()} needs ${want} media item${def.media.max === 1 ? '' : 's'} (got ${n}).`, field: 'media' });
      }
      for (const a of assets) {
        if (!(def.media.kinds as readonly string[]).includes(a.kind)) {
          out.push({ status: 'blocking', rule: 'media.kind', message: `An Instagram ${def.label.toLowerCase()} cannot contain ${a.kind === 'video' ? 'videos' : 'images'}.`, assetId: a.assetId, field: 'media' });
        }
      }
      const chars = countCodePoints(part.text);
      if (chars > INSTAGRAM_LIMITS.captionMaxChars) {
        out.push({ status: 'blocking', rule: 'text.caption.max', message: `The caption has ${chars} characters; Instagram allows ${INSTAGRAM_LIMITS.captionMaxChars}.`, field: 'caption' });
      }
      const tags = countHashtags(part.text);
      if (tags > INSTAGRAM_LIMITS.maxHashtags) {
        out.push({ status: 'blocking', rule: 'text.caption.hashtags', message: `The caption has ${tags} hashtags; Instagram allows ${INSTAGRAM_LIMITS.maxHashtags}.`, field: 'caption' });
      }
      const mentions = countMentions(part.text);
      if (mentions > INSTAGRAM_LIMITS.maxMentions) {
        out.push({ status: 'blocking', rule: 'text.caption.mentions', message: `The caption has ${mentions} @mentions; Instagram allows ${INSTAGRAM_LIMITS.maxMentions}.`, field: 'caption' });
      }
      for (const [assetId, alt] of Object.entries(settings.altTexts ?? {})) {
        if (countCodePoints(alt) > INSTAGRAM_LIMITS.altTextMaxChars) {
          out.push({ status: 'blocking', rule: 'text.alt_text.max', message: `Alt text is limited to ${INSTAGRAM_LIMITS.altTextMaxChars} characters.`, assetId, field: 'altTexts' });
        }
      }
      for (const m of part.media) {
        if (m.altText !== null && countCodePoints(m.altText) > INSTAGRAM_LIMITS.altTextMaxChars && settings.altTexts?.[m.assetId] === undefined) {
          out.push({ status: 'blocking', rule: 'text.alt_text.max', message: `Alt text is limited to ${INSTAGRAM_LIMITS.altTextMaxChars} characters.`, assetId: m.assetId, field: 'altTexts' });
        }
      }
      return out;
    },

    // --------------------------------------------------------------------------------- prepare
    async prepare(ctx, part, settings, prev): Promise<PrepareOutcome> {
      const mediaType = mediaTypeFor(part.postTypeId);
      if (!mediaType) return { status: 'failed', kind: 'validation', message: `Unknown Instagram post type "${part.postTypeId}".`, rule: 'post_type' };
      const fingerprint = fingerprintOf(ctx, part, settings);
      const log = ctx.log.child({ connector: 'instagram', part_id: part.id });
      try {
        const token = await accessToken(ctx);
        const now = ctx.now();
        const old = parseRef(prev);
        if (old && old.fingerprint === fingerprint && old.igUserId === ctx.channel.externalId) {
          const lifeLeftMs = refExpiresAt(old).getTime() - Math.max(now.getTime(), part.dueAt.getTime());
          if (lifeLeftMs >= CONTAINER_REUSE_MARGIN_MS) {
            const status = await reuseStatus(ctx, token, old.containerId, mediaType === 'IMAGE' ? maxImageWaitMs : maxVideoWaitMs);
            if (status !== 'gone') {
              if (status === 'PUBLISHED') log.warn({ container_id: old.containerId }, 'prepared container is already published; reusing it (never creating a second one)');
              log.debug({ container_id: old.containerId }, 'reusing prepared container');
              return { status: 'prepared', preparedRef: refToJson(old), expiresAt: refExpiresAt(old) };
            }
          }
        }
        const createdAt = ctx.now();
        const built = await buildContainers(ctx, token, part, settings, mediaType);
        const ref: InstagramPreparedRef = {
          v: 1,
          kind: 'instagram_container',
          igUserId: ctx.channel.externalId,
          containerId: built.containerId,
          childIds: built.childIds,
          mediaType,
          createdAt: createdAt.toISOString(),
          fingerprint,
        };
        log.info({ container_id: ref.containerId, children: ref.childIds.length }, 'instagram container ready');
        return { status: 'prepared', preparedRef: refToJson(ref), expiresAt: refExpiresAt(ref) };
      } catch (err) {
        if (err instanceof ConnectorError) return prepareFailure(err);
        if (err instanceof HttpTransportError) return prepareFailure(transportError(err));
        throw err;
      }
    },

    // --------------------------------------------------------------------------------- commit
    async commit(ctx, _part, _settings, preparedRef, _idemKey): Promise<Outcome> {
      const ref = parseRef(preparedRef);
      if (!ref) return outcomes.notSent('transient', 'Nothing is prepared for this post yet; it will be prepared again.');
      const now = ctx.now();
      if (refExpiresAt(ref).getTime() <= now.getTime()) return outcomes.notSent('transient', 'The prepared Instagram container expired; it will be prepared again.');
      let token: string;
      try {
        token = await accessToken(ctx);
      } catch (err) {
        if (err instanceof ConnectorError) return outcomes.notSent(nonUnknown(err.kind), err.userMessage, err.retryAt);
        throw err;
      }
      const log = ctx.log.child({ connector: 'instagram', container_id: ref.containerId });
      let res: HttpResponse;
      try {
        res = await api.publishContainer(ctx.http, { version: version(ctx), token, igUserId: ref.igUserId, containerId: ref.containerId, signal: ctx.signal });
      } catch (err) {
        if (!(err instanceof HttpTransportError)) throw err;
        if (err.sent === 'no') return outcomes.notSent('transient', `Could not reach Instagram (${err.code ?? err.phase}); nothing was sent.`);
        log.warn({ phase: err.phase, code: err.code }, 'media_publish outcome unknown (transport)');
        return outcomes.unknown('The publish request to Instagram did not complete; checking whether it went through.', { phase: err.phase, code: err.code ?? null, containerId: ref.containerId });
      }
      const excerpt = responseExcerpt(res);
      if (res.ok) {
        const parsed = api.createdSchema.safeParse(res.json);
        if (!parsed.success) return outcomes.unknown('Instagram answered without a media id; checking whether it went through.', { status: res.status, containerId: ref.containerId }, excerpt);
        const id = platformId(parsed.data.id);
        const permalink = await readPermalink(ctx, token, id);
        log.info({ platform_id: id }, 'instagram media published');
        return outcomes.accepted(id, permalink);
      }
      if (res.status >= 500) return outcomes.unknown(`Instagram answered ${res.status} to the publish request; checking whether it went through.`, { status: res.status, containerId: ref.containerId }, excerpt);
      const c = classifyInstagramError(res, now);
      if ((!c.facts.parsed && res.status !== 429) || c.row.ambiguousAfterSend) {
        return outcomes.unknown('Instagram gave an unclear answer to the publish request; checking whether it went through.', { status: res.status, platformCode: c.platformCode ?? null, containerId: ref.containerId }, excerpt);
      }
      return outcomes.rejected(c.row.kind, instagramUserMessage(c), {
        ...(c.platformCode ? { platformCode: c.platformCode } : {}),
        ...(c.retryAt ? { retryAt: c.retryAt } : {}),
        ...(c.row.field ? { field: c.row.field } : {}),
        ...(c.row.rule ? { rule: c.row.rule } : {}),
        ...(excerpt ? { excerpt } : {}),
      });
    },

    // --------------------------------------------------------------------------------- reconcile
    async reconcile(ctx, attempt: AttemptInput, part, preparedRef): Promise<ReconcileResult> {
      const ref = parseRef(preparedRef);
      const token = await accessToken(ctx);
      const mediaType = ref?.mediaType ?? mediaTypeFor(part.postTypeId);
      const plan = lookupPlan(attempt.dispatchedAt, ctx.now());
      if (ref) {
        const res = await call(() => api.getContainerStatus(ctx.http, { version: version(ctx), token, containerId: ref.containerId, signal: ctx.signal }));
        if (res.ok) {
          const parsed = api.containerStatusSchema.safeParse(res.json);
          if (!parsed.success) throw new ConnectorError('transient', 'Instagram returned an unreadable container status; checking again.');
          const code = parsed.data.status_code;
          const evidence: JsonObject = { containerId: ref.containerId, containerStatus: code, ...(parsed.data.status ? { containerStatusText: parsed.data.status } : {}) };
          if (code === 'PUBLISHED') {
            const media = await findPublishedMedia(ctx, token, part, mediaType, attempt.dispatchedAt, new Set(attempt.claimedPlatformIds ?? []));
            if (media) return { found: { platformId: platformId(media.id), ...(media.permalink ? { permalink: media.permalink } : {}) } };
            if (plan.action !== 'read' || !plan.decisive) {
              throw new ConnectorError('transient', 'Instagram says the post is published but it is not listed yet; checking again.', { retryAt: plan.retryAt });
            }
            return { unknowable: true, evidence: { ...evidence, lookup: 'The container is published but no recent post matched the caption.' } };
          }
          if (code === 'FINISHED' || code === 'IN_PROGRESS') {
            // Right after a timed-out media_publish, Instagram may still be publishing the container:
            // read it again at +60 s before concluding absent (a re-publish of a container that did go
            // out has no documented answer).
            if (plan.action === 'wait') throw new ConnectorError('transient', 'Instagram may still be publishing; checking the container again shortly.', { retryAt: plan.retryAt });
            return { absent: true, evidence };
          }
          if (code === 'EXPIRED') return { absent: true, reprepare: true, evidence };
          if (code === 'ERROR') return { rejected: { kind: 'media_rejected', message: `Instagram could not process the media${parsed.data.status ? `: ${parsed.data.status}` : '.'}` } };
          return { unknowable: true, evidence: { ...evidence, note: 'Unrecognised container status.' } };
        }
        if (!isMissingContainer(res)) throw errorFromResponse(res, ctx.now());
        // The container is gone: fall back to the lookup (secondary strategy).
      }
      if (plan.action === 'wait') throw new ConnectorError('transient', 'Too early to look for the post; checking again shortly.', { retryAt: plan.retryAt });
      const media = await findPublishedMedia(ctx, token, part, mediaType, attempt.dispatchedAt, new Set(attempt.claimedPlatformIds ?? []));
      if (media) return { found: { platformId: platformId(media.id), ...(media.permalink ? { permalink: media.permalink } : {}) } };
      if (!plan.decisive) throw new ConnectorError('transient', 'The post is not listed yet; checking again at +5 min.', { retryAt: plan.retryAt });
      return { absent: true, reprepare: true, evidence: { lookup: 'No recent post matched the caption after two reads.', ...(ref ? { containerId: ref.containerId, container: 'missing' } : {}) } };
    },

    // --------------------------------------------------------------------------------- verify
    async verify(ctx, id): Promise<VerifyResult> {
      const token = await accessToken(ctx);
      const res = await call(() => api.getMedia(ctx.http, { version: version(ctx), token, mediaId: id, fields: 'id,permalink,media_product_type', signal: ctx.signal }));
      if (res.ok) {
        const parsed = api.mediaSchema.safeParse(res.json);
        if (!parsed.success) throw new ConnectorError('transient', 'Instagram returned an unreadable media object; checking again later.');
        return { status: 'live', ...(parsed.data.permalink ? { permalink: parsed.data.permalink } : {}) };
      }
      if (isMissingObject(res)) return { status: 'missing', reason: 'The post no longer exists on Instagram.' };
      throw errorFromResponse(res, ctx.now());
    },

    // --------------------------------------------------------------------------------- places (§4a)
    async searchPlaces(ctx, { query, known }): Promise<PlaceSearchResult> {
      const local = localPlaces(known);
      const q = query.trim();
      if (q === '') return { items: local.slice(0, SUGGESTION_LIMIT).map((l) => l.place), note: null };
      const input = parsePlaceInput(q);
      switch (input.kind) {
        case 'unusable':
          return { items: [], note: input.reason };
        case 'search': {
          // Presets and places used before match at once; Meta's search adds to them when it may run.
          const matches = local.filter((l) => matchesName(input.value, l.texts)).map((l) => l.place);
          const found = await searchByName(ctx, input.value);
          const items = mergePlaces(matches, found.items);
          return { items, note: items.length > 0 ? null : found.note };
        }
        case 'id': {
          // A preset or a place used before keeps its name, and Meta is not asked.
          const same = local.find((l) => l.place.id === input.value);
          return { items: [same ? same.place : await pastedPlace(ctx, input)], note: null };
        }
        case 'name':
          return { items: [await pastedPlace(ctx, input)], note: null };
      }
    },

    // --------------------------------------------------------------------------------- audio (§4b)
    async searchAudio(ctx, { type, query }): Promise<AudioSearchResult> {
      let res: HttpResponse;
      try {
        const token = await accessToken(ctx);
        res = await call(() => api.searchAudio(ctx.http, { version: version(ctx), token, igUserId: ctx.channel.externalId, type, q: query.trim(), signal: ctx.signal }));
      } catch (err) {
        if (err instanceof ConnectorError) return { items: [], note: audioSearchNote(err) };
        throw err;
      }
      if (!res.ok) return { items: [], note: audioSearchNote(errorFromResponse(res, ctx.now())) };
      const list = audioListOf(res.json);
      if (!list) {
        // Only the outline of the answer: never its titles, the search text or the token.
        ctx.log.warn({ connector: 'instagram', op: 'ig.audio_search', status: res.status, shape: shapeOf(res.json) }, 'instagram audio list unreadable');
        return { items: [], note: AUDIO_TEXT.searchUnreadable };
      }
      return { items: tracksOf(list, type), note: null };
    },
  };

  /** Meta's Pages Search (spec §4a). Any refusal becomes the note; the presets still answer. */
  async function searchByName(ctx: Ctx, text: string): Promise<{ items: PlaceResult[]; note: string | null }> {
    let res: HttpResponse;
    try {
      const token = await accessToken(ctx);
      res = await call(() => api.searchPages(ctx.http, { version: version(ctx), token, q: text, signal: ctx.signal }));
    } catch (err) {
      if (err instanceof ConnectorError) return { items: [], note: searchNote(err) };
      throw err;
    }
    if (!res.ok) return { items: [], note: searchNote(errorFromResponse(res, ctx.now())) };
    const parsed = api.pageSearchSchema.safeParse(res.json);
    if (!parsed.success) return { items: [], note: PLACE_TEXT.searchUnreadable };
    return { items: parsed.data.data.filter(hasLocation).map((p) => pagePlace(p, 'search')), note: null };
  }

  /**
   * A pasted Page ID or link (spec §4a). A Page Meta shows without location data is refused. When
   * Meta will not show the Page, an ID is still usable (unchecked: Instagram checks it when the
   * post is prepared) and the user names it; a Page username is not. A revoked token is an error.
   */
  async function pastedPlace(ctx: Ctx, input: Extract<PlaceInput, { kind: 'id' } | { kind: 'name' }>): Promise<PlaceResult> {
    let res: HttpResponse | null = null;
    let failure: ConnectorError | null = null;
    try {
      const token = await accessToken(ctx);
      res = await call(() => api.getPage(ctx.http, { version: version(ctx), token, page: input.value, signal: ctx.signal }));
    } catch (err) {
      if (!(err instanceof ConnectorError)) throw err;
      failure = err;
    }
    if (res?.ok) {
      const parsed = api.pageSchema.safeParse(res.json);
      if (parsed.success) {
        if (!hasLocation(parsed.data)) throw new ConnectorError('validation', PLACE_TEXT.noLocation, { field: 'location' });
        return pagePlace(parsed.data, 'link');
      }
      failure = new ConnectorError('transient', 'Meta returned an unreadable Page; try again.');
    } else if (res) {
      failure = errorFromResponse(res, ctx.now());
    }
    failure ??= new ConnectorError('transient', 'Meta did not answer; try again.');
    if (failure.kind === 'auth_revoked') throw failure;
    if (input.kind === 'id') return uncheckedPlace(input.value, input.nameHint);
    if (failure.kind === 'validation' || failure.kind === 'permission_missing') {
      throw new ConnectorError('validation', PLACE_TEXT.cannotOpenLink, { field: 'location', ...(failure.platformCode ? { platformCode: failure.platformCode } : {}) });
    }
    throw failure;
  }

  /** Status of a previously prepared container: usable (waited until FINISHED) or gone (create a new one). */
  async function reuseStatus(ctx: Ctx, token: string, containerId: string, maxWaitMs: number): Promise<'FINISHED' | 'PUBLISHED' | 'gone'> {
    const res = await call(() => api.getContainerStatus(ctx.http, { version: version(ctx), token, containerId, signal: ctx.signal }));
    if (!res.ok) {
      if (isMissingContainer(res)) return 'gone';
      throw errorFromResponse(res, ctx.now());
    }
    const parsed = api.containerStatusSchema.safeParse(res.json);
    if (!parsed.success) return 'gone';
    const code = parsed.data.status_code;
    if (code === 'FINISHED' || code === 'PUBLISHED') return code;
    if (code === 'IN_PROGRESS') return waitUntilFinished(ctx, token, containerId, maxWaitMs);
    return 'gone'; // EXPIRED or ERROR: build a fresh container
  }

  return connector;
}

export const instagramConnector: InstagramConnector = createInstagramConnector();
