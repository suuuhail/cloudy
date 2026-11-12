/**
 * LinkedIn connector (connectors.md §3, platforms/linkedin.md): posts on the owner's own profile
 * through the owner's own LinkedIn app. Text, one image, several images, or one video.
 *
 * | Operation | Calls (spec §2-4)                                                                    |
 * |-----------|--------------------------------------------------------------------------------------|
 * | connect   | POST oauth accessToken (authorization_code), GET /v2/userinfo                         |
 * | refresh   | none: LinkedIn sign-ins last 60 days and are not renewable for self-serve apps         |
 * | probe     | GET /v2/userinfo                                                                     |
 * | prepare   | uploads the media: images init + PUT; video init + PUT parts + finalize               |
 * | commit    | POST /rest/posts (the single irreversible call)                                      |
 * | reconcile | unknowable: LinkedIn has no idempotency key and no read-back for these apps           |
 *
 * `prepare` is safe to repeat: media already uploaded for the same file is reused from the saved
 * reference. There is no `verify`: the manifest declares `readBack: false`.
 */
import { z } from 'zod';
import {
  countCodePoints,
  linkedinCommentary,
  linkedinPermalink,
  linkedinPersonUrn,
  LINKEDIN_LIMITS,
  LINKEDIN_POST_SCOPE,
  type ErrorKind,
  type LinkedinSettings,
  type ValidationResult,
} from '@cloudclipp/shared';
import { HttpTransportError, responseExcerpt, type HttpResponse } from '../http';
import {
  ConnectorError,
  outcomes,
  type ChannelRef,
  type ConnectCtx,
  type Connector,
  type CredentialData,
  type Ctx,
  type Outcome,
  type PartInput,
  type PartMedia,
  type PrepareOutcome,
  type PreparedRef,
  type ProbeResult,
  type ReconcileResult,
  type RefreshCtx,
} from '../sdk';
import * as api from './api';
import { classifyLinkedinError, linkedinUserMessage, type LinkedinErrorClass } from './errors';
import { manifest } from './manifest';

const SECOND = 1000;

type NonUnknownKind = Exclude<ErrorKind, 'outcome_unknown'>;

// ================================================================================================
// prepared_ref: what prepare uploaded, so a repeat reuses it and commit can refer to it
// ================================================================================================

const uploadedSchema = z.object({
  assetId: z.string(),
  renditionId: z.string().nullable(),
  bytes: z.number().int().nonnegative(),
  /** `urn:li:image:…` or `urn:li:video:…` */
  urn: z.string().min(1),
});
type Uploaded = z.infer<typeof uploadedSchema>;

export const linkedinPreparedRefSchema = z.object({
  v: z.literal(1),
  kind: z.literal('linkedin_post'),
  /** `urn:li:person:{sub}`: author of the post and owner of the uploads. */
  owner: z.string().min(1),
  postType: z.string(),
  images: z.array(uploadedSchema),
  video: uploadedSchema.nullable(),
  preparedAt: z.string(),
});
export type LinkedinPreparedRef = z.infer<typeof linkedinPreparedRefSchema>;

function parseRef(ref: PreparedRef | null): LinkedinPreparedRef | null {
  if (!ref) return null;
  const r = linkedinPreparedRefSchema.safeParse(ref);
  return r.success ? r.data : null;
}

function refToJson(r: LinkedinPreparedRef): PreparedRef {
  return {
    v: r.v,
    kind: r.kind,
    owner: r.owner,
    postType: r.postType,
    images: r.images.map((i) => ({ ...i })),
    video: r.video ? { ...r.video } : null,
    preparedAt: r.preparedAt,
  };
}

function sameFile(u: Uploaded, m: PartMedia, bytes: number): boolean {
  return u.assetId === m.assetId && u.renditionId === m.renditionId && u.bytes === bytes;
}

// ================================================================================================
// helpers
// ================================================================================================

function nonUnknown(kind: ErrorKind): NonUnknownKind {
  return kind === 'outcome_unknown' ? 'transient' : kind;
}

function errorFromClass(c: LinkedinErrorClass): ConnectorError {
  return new ConnectorError(c.row.kind, linkedinUserMessage(c), {
    status: c.facts.status ?? 0,
    ...(c.platformCode ? { platformCode: c.platformCode } : {}),
    ...(c.retryAt ? { retryAt: c.retryAt } : {}),
    ...(c.row.field ? { field: c.row.field } : {}),
    ...(c.row.rule ? { rule: c.row.rule } : {}),
  });
}

function errorFromResponse(res: HttpResponse, now: Date): ConnectorError {
  return errorFromClass(classifyLinkedinError(res, now));
}

function transportError(err: HttpTransportError): ConnectorError {
  return new ConnectorError('transient', `Could not reach LinkedIn (${err.code ?? err.phase}); retrying.`, { cause: err });
}

async function call(fn: () => Promise<HttpResponse>): Promise<HttpResponse> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpTransportError) throw transportError(err);
    throw err;
  }
}

/** The author URN saved at connect time, or built from the member id. */
function authorOf(channel: ChannelRef): string {
  const saved = channel.settings.authorUrn;
  return typeof saved === 'string' && saved !== '' ? saved : linkedinPersonUrn(channel.externalId);
}

function grantedScopes(scope: string | undefined): string[] | null {
  return scope === undefined ? null : scope.split(/[\s,]+/).filter((s) => s !== '');
}

async function readBytes(ctx: Ctx, m: PartMedia, range?: { start: number; end: number }): Promise<Uint8Array> {
  const stream = await ctx.media.openStream({ assetId: m.assetId, renditionId: m.renditionId }, range);
  const pieces: Buffer[] = [];
  for await (const piece of stream as AsyncIterable<unknown>) {
    if (Buffer.isBuffer(piece)) pieces.push(piece);
    else if (piece instanceof Uint8Array) pieces.push(Buffer.from(piece));
    else if (typeof piece === 'string') pieces.push(Buffer.from(piece));
  }
  const buf = Buffer.concat(pieces);
  if (range && buf.length !== range.end - range.start + 1) throw new ConnectorError('transient', 'Reading the media file returned fewer bytes than expected; retrying.');
  if (buf.length === 0) throw new ConnectorError('validation', 'The media file is empty.', { rule: 'media.empty' });
  return buf;
}

function imagesOf(part: PartInput): PartMedia[] {
  return part.media.filter((m) => m.kind === 'image');
}

function altTextFor(m: PartMedia, settings: LinkedinSettings): string | undefined {
  const alt = settings.altTexts?.[m.assetId] ?? m.altText ?? undefined;
  return alt && alt.trim() !== '' ? alt.trim() : undefined;
}

/** The request body for the post, or null when the saved reference does not match the part's media. */
function buildPost(part: PartInput, settings: LinkedinSettings, ref: LinkedinPreparedRef): api.PostBody | null {
  const base: api.PostBody = {
    author: ref.owner,
    commentary: linkedinCommentary(part.text),
    visibility: settings.visibility,
    distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
    lifecycleState: 'PUBLISHED',
    isReshareDisabledByAuthor: false,
  };
  if (settings.postType === 'text') return part.media.length === 0 ? base : null;

  if (settings.postType === 'video') {
    const m = part.media[0];
    if (part.media.length !== 1 || !m || m.kind !== 'video' || !ref.video || ref.video.assetId !== m.assetId || ref.video.renditionId !== m.renditionId) return null;
    const title = settings.videoTitle && settings.videoTitle !== '' ? settings.videoTitle : undefined;
    return { ...base, content: { media: { id: ref.video.urn, ...(title ? { title } : {}) } } };
  }

  const images = imagesOf(part);
  if (images.length !== part.media.length || images.length !== ref.images.length) return null;
  const items: { id: string; altText?: string }[] = [];
  for (const [i, m] of images.entries()) {
    const up = ref.images[i];
    if (!up || up.assetId !== m.assetId || up.renditionId !== m.renditionId) return null;
    const alt = altTextFor(m, settings);
    items.push({ id: up.urn, ...(alt ? { altText: alt } : {}) });
  }
  if (settings.postType === 'image') {
    const only = items[0];
    return items.length === 1 && only ? { ...base, content: { media: only } } : null;
  }
  return items.length >= LINKEDIN_LIMITS.multiImageMin ? { ...base, content: { multiImage: { images: items } } } : null;
}

function rejectedFrom(c: LinkedinErrorClass, excerpt: string | undefined): Outcome {
  return outcomes.rejected(c.row.kind, linkedinUserMessage(c), {
    ...(c.platformCode ? { platformCode: c.platformCode } : {}),
    ...(c.retryAt ? { retryAt: c.retryAt } : {}),
    ...(c.row.field ? { field: c.row.field } : {}),
    ...(c.row.rule ? { rule: c.row.rule } : {}),
    ...(excerpt ? { excerpt } : {}),
  });
}

// ================================================================================================
// uploads (prepare)
// ================================================================================================

async function uploadImage(ctx: Ctx, token: string, version: string, owner: string, m: PartMedia): Promise<Uploaded> {
  const init = await call(() => api.initImageUpload(ctx.http, { token, version, owner, signal: ctx.signal }));
  if (!init.ok) throw errorFromResponse(init, ctx.now());
  const parsed = api.imageInitSchema.safeParse(init.json);
  if (!parsed.success) throw new ConnectorError('transient', 'LinkedIn returned an unreadable answer when starting the image upload; retrying.');
  const { uploadUrl, image } = parsed.data.value;
  if (!api.isLinkedinUploadUrl(uploadUrl)) throw new ConnectorError('validation', 'LinkedIn returned an upload address outside linkedin.com; nothing was uploaded.', { rule: 'media.upload_url' });
  const data = await readBytes(ctx, m);
  const put = await call(() => api.putImage(ctx.http, { uploadUrl, token, data, signal: ctx.signal }));
  if (!put.ok) throw errorFromResponse(put, ctx.now());
  return { assetId: m.assetId, renditionId: m.renditionId, bytes: data.length, urn: image };
}

async function uploadVideo(ctx: Ctx, token: string, version: string, owner: string, m: PartMedia, total: number): Promise<Uploaded> {
  const init = await call(() => api.initVideoUpload(ctx.http, { token, version, owner, fileSizeBytes: total, signal: ctx.signal }));
  if (!init.ok) throw errorFromResponse(init, ctx.now());
  const parsed = api.videoInitSchema.safeParse(init.json);
  if (!parsed.success) throw new ConnectorError('transient', 'LinkedIn returned an unreadable answer when starting the video upload; retrying.');
  const { video, uploadToken } = parsed.data.value;
  const parts = [...parsed.data.value.uploadInstructions].sort((a, b) => a.firstByte - b.firstByte);

  // The parts must cover the file exactly once, in order, and every address must be LinkedIn's.
  let next = 0;
  for (const p of parts) {
    if (!api.isLinkedinUploadUrl(p.uploadUrl)) throw new ConnectorError('validation', 'LinkedIn returned an upload address outside linkedin.com; nothing was uploaded.', { rule: 'media.upload_url' });
    if (p.firstByte !== next || p.lastByte < p.firstByte) throw new ConnectorError('transient', 'LinkedIn returned upload instructions that do not cover the file; retrying.');
    next = p.lastByte + 1;
  }
  if (next !== total) throw new ConnectorError('transient', 'LinkedIn returned upload instructions that do not cover the file; retrying.');

  const etags: string[] = [];
  for (const p of parts) {
    const data = await readBytes(ctx, m, { start: p.firstByte, end: p.lastByte });
    const res = await call(() => api.putVideoPart(ctx.http, { uploadUrl: p.uploadUrl, data, signal: ctx.signal }));
    if (!res.ok) throw errorFromResponse(res, ctx.now());
    const etag = res.headers.get('etag');
    if (!etag) throw new ConnectorError('transient', 'LinkedIn did not confirm a part of the video upload; retrying.');
    etags.push(etag);
  }

  const fin = await call(() => api.finalizeVideoUpload(ctx.http, { token, version, video, uploadToken, uploadedPartIds: etags, signal: ctx.signal }));
  if (!fin.ok) throw errorFromResponse(fin, ctx.now());

  // One status read. A refusal is expected for some tokens and is ignored; only a definite
  // processing failure stops the post (spec §4).
  try {
    const st = await api.getVideo(ctx.http, { token, version, urn: video, signal: ctx.signal });
    const status = st.ok ? api.videoStatusSchema.safeParse(st.json) : null;
    if (status?.success && status.data.status === 'PROCESSING_FAILED') {
      const why = status.data.processingFailureReason;
      throw new ConnectorError('media_rejected', `LinkedIn could not process the video${why ? ` (${why})` : ''}.`, { rule: 'video.processing' });
    }
  } catch (err) {
    if (err instanceof ConnectorError) throw err;
    if (!(err instanceof HttpTransportError)) throw err;
  }
  return { assetId: m.assetId, renditionId: m.renditionId, bytes: total, urn: video };
}

// ================================================================================================
// the connector
// ================================================================================================

export type LinkedinConnector = Connector<LinkedinSettings> & { needsPublicMediaUrl: false };

export const linkedinConnector: LinkedinConnector = {
  manifest,
  needsPublicMediaUrl: false,

  // --------------------------------------------------------------------------------- connect
  async connect(ctx: ConnectCtx, input) {
    if (input.kind !== 'oauth_code') throw new ConnectorError('validation', 'LinkedIn connects through LinkedIn sign-in.');
    if (!ctx.app) throw new ConnectorError('permission_missing', 'Add your LinkedIn app (client ID and secret) in Settings → Platform apps first.');
    const clientSecret = await ctx.app.getClientSecret();
    const res = await call(() => api.exchangeCode(ctx.http, { code: input.code, redirectUri: input.redirectUri, clientId: ctx.app?.clientId ?? '', clientSecret, signal: ctx.signal }));
    if (!res.ok) throw errorFromResponse(res, ctx.now());
    const tok = api.tokenResponseSchema.safeParse(res.json);
    if (!tok.success) throw new ConnectorError('transient', 'LinkedIn returned an unreadable token answer; try again.');
    const scopes = grantedScopes(tok.data.scope);
    if (scopes && !scopes.includes(LINKEDIN_POST_SCOPE)) {
      throw new ConnectorError('permission_missing', 'This sign-in does not allow posting. Add the "Share on LinkedIn" product to your LinkedIn app, then connect again.');
    }
    const me = await call(() => api.userinfo(ctx.http, { token: tok.data.access_token, signal: ctx.signal }));
    if (!me.ok) throw errorFromResponse(me, ctx.now());
    const who = api.userinfoSchema.safeParse(me.json);
    if (!who.success) throw new ConnectorError('permission_missing', 'LinkedIn did not say who signed in. Add the "Sign In with LinkedIn using OpenID Connect" product to your LinkedIn app, then connect again.');
    const now = ctx.now();
    const expiresAt = new Date(now.getTime() + (tok.data.expires_in ?? LINKEDIN_LIMITS.accessTokenLifetimeSeconds) * SECOND);
    const name = who.data.name?.trim() || [who.data.given_name, who.data.family_name].filter(Boolean).join(' ').trim() || 'LinkedIn member';
    ctx.log.info({ connector: 'linkedin', external_id: who.data.sub, expires_at: expiresAt.toISOString() }, 'linkedin member authorised');
    return {
      externalId: who.data.sub,
      displayName: name,
      handle: null,
      avatarUrl: who.data.picture ?? null,
      credential: {
        kind: 'oauth',
        // No refresh token is kept: self-serve apps do not get one, and the policy is `refresh: none`.
        secret: { accessToken: tok.data.access_token, tokenType: 'Bearer', ...(tok.data.scope ? { scope: tok.data.scope } : {}) },
        expiresAt,
        refreshAfter: null,
      },
      capabilities: { ...manifest.capabilities },
      settings: { authorUrn: linkedinPersonUrn(who.data.sub) },
      info: { name, expiresAt: expiresAt.toISOString() },
    };
  },

  // --------------------------------------------------------------------------------- refresh
  async refresh(ctx: RefreshCtx, credential: CredentialData) {
    // Nothing to renew (spec §3). A still-valid sign-in is handed back unchanged; an expired one needs the owner.
    if (credential.expiresAt && credential.expiresAt.getTime() <= ctx.now().getTime()) {
      throw new ConnectorError('auth_revoked', 'The LinkedIn sign-in ran out (LinkedIn limits it to 60 days). Reconnect the channel.');
    }
    return { credential: { ...credential, refreshAfter: null } };
  },

  // --------------------------------------------------------------------------------- probe
  async probe(ctx: Ctx): Promise<ProbeResult> {
    try {
      const token = await ctx.getAccessToken();
      const res = await call(() => api.userinfo(ctx.http, { token, signal: ctx.signal }));
      if (!res.ok) throw errorFromResponse(res, ctx.now());
      const who = api.userinfoSchema.safeParse(res.json);
      if (!who.success || who.data.sub !== ctx.channel.externalId) return { health: 'degraded', reason: 'This sign-in no longer matches the connected LinkedIn account. Reconnect it.' };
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
      out.push({ status: 'blocking', rule: 'post_type', message: `Unknown LinkedIn post type "${part.postTypeId}".` });
      return out;
    }
    const chars = countCodePoints(part.text.trim());
    if (chars < LINKEDIN_LIMITS.textMinChars) out.push({ status: 'blocking', rule: 'text.root.min', message: 'LinkedIn needs some text on every post.', field: 'text' });
    if (chars > LINKEDIN_LIMITS.textMaxChars) out.push({ status: 'blocking', rule: 'text.root.max', message: `The text has ${chars} characters; LinkedIn allows ${LINKEDIN_LIMITS.textMaxChars}.`, field: 'text' });

    const label = def.label.toLowerCase();
    if (assets.length < def.media.min || assets.length > def.media.max) {
      const want = def.media.max === 0 ? 'no media' : def.media.min === def.media.max ? `exactly ${def.media.min}` : `${def.media.min} to ${def.media.max}`;
      out.push({ status: 'blocking', rule: 'media.count', message: `A LinkedIn ${label} post takes ${want}${def.media.max === 0 ? '' : def.media.max === 1 ? ' file' : ' files'} (got ${assets.length}).`, field: 'media' });
    }
    for (const a of assets) {
      if (!(def.media.kinds as readonly string[]).includes(a.kind)) {
        out.push({ status: 'blocking', rule: 'media.kind', message: `A LinkedIn ${label} post does not take ${a.kind}s.`, assetId: a.assetId, field: 'media' });
        continue;
      }
      if (a.probe.kind === 'image' && a.probe.width * a.probe.height >= LINKEDIN_LIMITS.imageMaxPixels) {
        out.push({ status: 'blocking', rule: 'image.pixels.max', message: 'This image is too large for LinkedIn (it must have fewer than 36,152,320 pixels).', assetId: a.assetId });
      }
      if (a.probe.kind === 'video' && a.bytes > 0 && a.bytes < LINKEDIN_LIMITS.videoMinBytes) {
        out.push({ status: 'blocking', rule: 'video.bytes.min', message: 'This video is smaller than 75 KB, which LinkedIn does not accept.', assetId: a.assetId });
      }
    }
    for (const alt of Object.values(settings.altTexts ?? {})) {
      if (countCodePoints(alt) > LINKEDIN_LIMITS.altTextMaxChars) out.push({ status: 'blocking', rule: 'text.alt_text.max', message: `Alt text can have at most ${LINKEDIN_LIMITS.altTextMaxChars} characters.`, field: 'altTexts' });
    }
    if (settings.videoTitle && countCodePoints(settings.videoTitle) > LINKEDIN_LIMITS.videoTitleMaxChars) {
      out.push({ status: 'blocking', rule: 'text.title.max', message: `The video title can have at most ${LINKEDIN_LIMITS.videoTitleMaxChars} characters.`, field: 'videoTitle' });
    }
    return out;
  },

  // --------------------------------------------------------------------------------- prepare
  async prepare(ctx, part, settings, prev): Promise<PrepareOutcome> {
    const owner = authorOf(ctx.channel);
    const version = ctx.config.linkedinApiVersion;
    const now = ctx.now();
    const old = parseRef(prev);
    const reusable = old && old.owner === owner ? old : null;
    const log = ctx.log.child({ connector: 'linkedin', part_id: part.id });
    try {
      const token = await ctx.getAccessToken();
      const ref: LinkedinPreparedRef = { v: 1, kind: 'linkedin_post', owner, postType: settings.postType, images: [], video: null, preparedAt: now.toISOString() };

      if (settings.postType === 'text') {
        if (part.media.length > 0) return { status: 'failed', kind: 'validation', message: 'A LinkedIn text post takes no media.', rule: 'media.count' };
        return { status: 'prepared', preparedRef: refToJson(ref) };
      }

      if (settings.postType === 'video') {
        const m = part.media[0];
        if (part.media.length !== 1 || !m || m.kind !== 'video') return { status: 'failed', kind: 'validation', message: 'A LinkedIn video post takes exactly one video.', rule: 'media.count' };
        const total = m.bytes > 0 ? m.bytes : await ctx.media.size({ assetId: m.assetId, renditionId: m.renditionId });
        if (total <= 0) return { status: 'failed', kind: 'validation', message: 'The video file is empty.', rule: 'media.empty' };
        if (reusable?.video && sameFile(reusable.video, m, total)) {
          ref.video = reusable.video;
          ref.preparedAt = reusable.preparedAt;
        } else {
          ref.video = await uploadVideo(ctx, token, version, owner, m, total);
          log.info({ urn: ref.video.urn, bytes: total }, 'linkedin video uploaded');
        }
      } else {
        const images = imagesOf(part);
        const wanted = settings.postType === 'image' ? images.length === 1 : images.length >= LINKEDIN_LIMITS.multiImageMin && images.length <= LINKEDIN_LIMITS.multiImageMax;
        if (images.length !== part.media.length || !wanted) {
          return { status: 'failed', kind: 'validation', message: settings.postType === 'image' ? 'A LinkedIn image post takes exactly one image.' : `A LinkedIn images post takes ${LINKEDIN_LIMITS.multiImageMin} to ${LINKEDIN_LIMITS.multiImageMax} images.`, rule: 'media.count' };
        }
        let reusedAll = reusable !== null && reusable.images.length === images.length;
        for (const [i, m] of images.entries()) {
          const before = reusable?.images[i];
          if (before && before.assetId === m.assetId && before.renditionId === m.renditionId) {
            ref.images.push(before);
          } else {
            reusedAll = false;
            ref.images.push(await uploadImage(ctx, token, version, owner, m));
          }
        }
        if (reusedAll && reusable) ref.preparedAt = reusable.preparedAt;
        else log.info({ images: ref.images.length }, 'linkedin images uploaded');
      }
      // LinkedIn does not say how long unused uploads stay valid: treat them as good for 24 hours.
      const expiresAt = new Date(Date.parse(ref.preparedAt) + LINKEDIN_LIMITS.preparedMediaLifetimeSeconds * SECOND);
      return { status: 'prepared', preparedRef: refToJson(ref), expiresAt };
    } catch (err) {
      if (err instanceof HttpTransportError) return { status: 'failed', kind: 'transient', message: `Could not reach LinkedIn while uploading (${err.code ?? err.phase}); retrying.` };
      if (err instanceof ConnectorError) {
        return {
          status: 'failed',
          kind: nonUnknown(err.kind),
          message: err.userMessage,
          ...(err.platformCode ? { platformCode: err.platformCode } : {}),
          ...(err.retryAt ? { retryAt: err.retryAt } : {}),
          ...(err.rule ? { rule: err.rule } : {}),
        };
      }
      throw err;
    }
  },

  // --------------------------------------------------------------------------------- commit
  async commit(ctx, part, settings, preparedRef, _idemKey): Promise<Outcome> {
    const ref = parseRef(preparedRef);
    if (!ref) return outcomes.notSent('transient', 'This post was not prepared for LinkedIn yet; preparing again.');
    const body = buildPost(part, settings, ref);
    if (!body) return outcomes.notSent('transient', 'The prepared media no longer matches this post; preparing again.');
    let token: string;
    try {
      token = await ctx.getAccessToken();
    } catch (err) {
      if (err instanceof ConnectorError) return outcomes.notSent(nonUnknown(err.kind), err.userMessage, err.retryAt);
      throw err;
    }
    let res: HttpResponse;
    try {
      res = await api.createPost(ctx.http, { token, version: ctx.config.linkedinApiVersion, body, signal: ctx.signal });
    } catch (err) {
      if (!(err instanceof HttpTransportError)) throw err;
      if (err.sent === 'no') return outcomes.notSent('transient', `Could not reach LinkedIn (${err.code ?? err.phase}); nothing was sent.`);
      return outcomes.unknown('The request to LinkedIn did not finish cleanly, so the post may or may not exist.', { phase: err.phase, code: err.code ?? null });
    }
    if (res.ok) {
      const urn = res.headers.get('x-restli-id');
      if (urn && urn.trim() !== '') {
        ctx.log.info({ connector: 'linkedin', part_id: part.id, platform_id: urn }, 'linkedin post created');
        return outcomes.accepted(urn.trim(), linkedinPermalink(urn.trim()));
      }
      return outcomes.unknown('LinkedIn answered success without a post id, so the post may or may not exist.', { status: res.status }, responseExcerpt(res));
    }
    if (res.status >= 500) {
      return outcomes.unknown(`LinkedIn answered ${res.status}, so the post may or may not exist.`, { status: res.status }, responseExcerpt(res));
    }
    return rejectedFrom(classifyLinkedinError(res, ctx.now()), responseExcerpt(res));
  },

  // --------------------------------------------------------------------------------- reconcile
  async reconcile(_ctx, attempt, _part, _preparedRef): Promise<ReconcileResult> {
    // Strategy `none` (spec §4): no idempotency key, and reading a member's posts is not open to these apps.
    return {
      unknowable: true,
      evidence: {
        reason: 'LinkedIn offers no way for this app to check whether the post was created.',
        sentAt: attempt.dispatchedAt.toISOString(),
        whatToDo: 'Open your LinkedIn profile activity and look for the post, then choose "It\'s live" or "It\'s not there".',
      },
    };
  },
};
