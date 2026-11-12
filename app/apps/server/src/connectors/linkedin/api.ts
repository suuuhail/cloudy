/**
 * Thin typed calls to LinkedIn OAuth, OpenID Connect userinfo and the versioned REST API
 * (Posts, Images, Videos), all through the shared HTTP client. See docs/spec/platforms/linkedin.md.
 *
 * - Bearer tokens travel in the Authorization header; the client secret in a form body. The HTTP
 *   client logs method, host and path only.
 * - POST and PUT are never retried by the client.
 * - Upload URLs come from LinkedIn's answers. They are used only when they are https on
 *   linkedin.com (see `isLinkedinUploadUrl`), because the image upload carries the access token.
 */
import { z } from 'zod';
import type { HttpBody, HttpClient, HttpResponse } from '../http';

export const LINKEDIN_AUTHORIZE_URL = 'https://www.linkedin.com/oauth/v2/authorization';
export const LINKEDIN_TOKEN_URL = 'https://www.linkedin.com/oauth/v2/accessToken';
export const LINKEDIN_USERINFO_URL = 'https://api.linkedin.com/v2/userinfo';
export const LINKEDIN_REST_BASE = 'https://api.linkedin.com/rest';

/** `{APP_URL}/api/connect/linkedin/callback` */
export function linkedinRedirectUri(appUrl: string): string {
  return new URL('/api/connect/linkedin/callback', appUrl).toString();
}

/** engine.md §16 operation deadlines. */
export const DEADLINES = {
  read: 15_000,
  token: 30_000,
  create: 30_000,
  init: 30_000,
  upload: 120_000,
} as const;

function sig(signal: AbortSignal | undefined): { signal?: AbortSignal } {
  return signal ? { signal } : {};
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

/** Headers of every versioned REST call (spec §4). */
function rest(token: string, version: string): Record<string, string> {
  return { ...bearer(token), 'linkedin-version': version, 'x-restli-protocol-version': '2.0.0' };
}

/** True for an https URL on linkedin.com or one of its subdomains. */
export function isLinkedinUploadUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && (url.hostname === 'linkedin.com' || url.hostname.endsWith('.linkedin.com'));
}

// ------------------------------------------------------------------ OAuth token endpoint (§2)

export const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive().optional(),
  scope: z.string().optional(),
});

export function exchangeCode(http: HttpClient, o: { code: string; redirectUri: string; clientId: string; clientSecret: string; signal?: AbortSignal }): Promise<HttpResponse> {
  return http.post(LINKEDIN_TOKEN_URL, {
    form: { grant_type: 'authorization_code', code: o.code, client_id: o.clientId, client_secret: o.clientSecret, redirect_uri: o.redirectUri },
    parse: 'json',
    deadlineMs: DEADLINES.token,
    op: 'li.token.exchange',
    ...sig(o.signal),
  });
}

// ------------------------------------------------------------------ OpenID Connect userinfo (§2)

export const userinfoSchema = z
  .object({
    sub: z.string().min(1),
    name: z.string().optional(),
    given_name: z.string().optional(),
    family_name: z.string().optional(),
    picture: z.string().optional(),
  })
  .loose();

export function userinfo(http: HttpClient, o: { token: string; signal?: AbortSignal }): Promise<HttpResponse> {
  return http.get(LINKEDIN_USERINFO_URL, { headers: bearer(o.token), deadlineMs: DEADLINES.read, op: 'li.userinfo', ...sig(o.signal) });
}

// ------------------------------------------------------------------ Posts API (§4 commit)

export interface PostBody {
  author: string;
  commentary: string;
  visibility: 'PUBLIC' | 'CONNECTIONS';
  distribution: { feedDistribution: 'MAIN_FEED'; targetEntities: []; thirdPartyDistributionChannels: [] };
  lifecycleState: 'PUBLISHED';
  isReshareDisabledByAuthor: false;
  content?: { media: { id: string; altText?: string; title?: string } } | { multiImage: { images: { id: string; altText?: string }[] } };
}

/** `POST /rest/posts`: the single irreversible call. Success is 201 with the URN in `x-restli-id`. */
export function createPost(http: HttpClient, o: { token: string; version: string; body: PostBody; signal?: AbortSignal }): Promise<HttpResponse> {
  return http.post(`${LINKEDIN_REST_BASE}/posts`, { headers: rest(o.token, o.version), json: o.body, deadlineMs: DEADLINES.create, op: 'li.posts.create', ...sig(o.signal) });
}

// ------------------------------------------------------------------ Images API (§4 prepare)

export const imageInitSchema = z.object({ value: z.object({ uploadUrl: z.string().min(1), image: z.string().min(1) }).loose() });

export function initImageUpload(http: HttpClient, o: { token: string; version: string; owner: string; signal?: AbortSignal }): Promise<HttpResponse> {
  return http.post(`${LINKEDIN_REST_BASE}/images`, {
    query: { action: 'initializeUpload' },
    headers: rest(o.token, o.version),
    json: { initializeUploadRequest: { owner: o.owner } },
    deadlineMs: DEADLINES.init,
    op: 'li.images.init',
    ...sig(o.signal),
  });
}

/** `PUT {uploadUrl}` with the image bytes and the bearer token. */
export function putImage(http: HttpClient, o: { uploadUrl: string; token: string; data: Uint8Array; signal?: AbortSignal }): Promise<HttpResponse> {
  return http.put(o.uploadUrl, {
    headers: { ...bearer(o.token), 'content-type': 'application/octet-stream' },
    body: o.data as HttpBody,
    contentLength: o.data.length,
    guard: 'public',
    parse: 'none',
    deadlineMs: DEADLINES.upload,
    op: 'li.images.upload',
    ...sig(o.signal),
  });
}

// ------------------------------------------------------------------ Videos API (§4 prepare)

export const videoInitSchema = z.object({
  value: z
    .object({
      video: z.string().min(1),
      uploadToken: z.string().default(''),
      uploadInstructions: z.array(z.object({ uploadUrl: z.string().min(1), firstByte: z.number().int().nonnegative(), lastByte: z.number().int().nonnegative() })).min(1),
    })
    .loose(),
});

export function initVideoUpload(http: HttpClient, o: { token: string; version: string; owner: string; fileSizeBytes: number; signal?: AbortSignal }): Promise<HttpResponse> {
  return http.post(`${LINKEDIN_REST_BASE}/videos`, {
    query: { action: 'initializeUpload' },
    headers: rest(o.token, o.version),
    json: { initializeUploadRequest: { owner: o.owner, fileSizeBytes: o.fileSizeBytes, uploadCaptions: false, uploadThumbnail: false } },
    deadlineMs: DEADLINES.init,
    op: 'li.videos.init',
    ...sig(o.signal),
  });
}

/** `PUT {uploadUrl}` with one part's bytes. No Authorization header (spec §4). The ETag answer header identifies the part. */
export function putVideoPart(http: HttpClient, o: { uploadUrl: string; data: Uint8Array; signal?: AbortSignal }): Promise<HttpResponse> {
  return http.put(o.uploadUrl, {
    headers: { 'content-type': 'application/octet-stream' },
    body: o.data as HttpBody,
    contentLength: o.data.length,
    guard: 'public',
    parse: 'none',
    deadlineMs: DEADLINES.upload,
    op: 'li.videos.part',
    ...sig(o.signal),
  });
}

export function finalizeVideoUpload(
  http: HttpClient,
  o: { token: string; version: string; video: string; uploadToken: string; uploadedPartIds: readonly string[]; signal?: AbortSignal },
): Promise<HttpResponse> {
  return http.post(`${LINKEDIN_REST_BASE}/videos`, {
    query: { action: 'finalizeUpload' },
    headers: rest(o.token, o.version),
    json: { finalizeUploadRequest: { video: o.video, uploadToken: o.uploadToken, uploadedPartIds: [...o.uploadedPartIds] } },
    deadlineMs: DEADLINES.init,
    op: 'li.videos.finalize',
    ...sig(o.signal),
  });
}

export const videoStatusSchema = z.object({ status: z.string().optional(), processingFailureReason: z.string().optional() }).loose();

/** `GET /rest/videos/{urn}`: may be refused for tokens that only hold w_member_social. */
export function getVideo(http: HttpClient, o: { token: string; version: string; urn: string; signal?: AbortSignal }): Promise<HttpResponse> {
  return http.get(`${LINKEDIN_REST_BASE}/videos/${encodeURIComponent(o.urn)}`, { headers: rest(o.token, o.version), deadlineMs: DEADLINES.read, op: 'li.videos.get', ...sig(o.signal) });
}
