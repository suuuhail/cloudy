/**
 * Thin typed calls to Google OAuth and the YouTube Data API v3, all through the shared HTTP client.
 * See docs/spec/platforms/youtube.md §2-4.
 *
 * - Bearer tokens travel in the Authorization header; client secrets and refresh tokens in form
 *   bodies. The HTTP client logs method, host and path only.
 * - POST and PUT are never retried by the client; the connector decides (resumable protocol).
 */
import { z } from 'zod';
import { HttpTransportError, type HttpClient, type HttpResponse } from '../http';

export const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const YOUTUBE_API_BASE = 'https://www.googleapis.com/youtube/v3';
export const YOUTUBE_UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos';

/**
 * True for an https URL on googleapis.com. The upload session address comes from a response
 * header and then receives the access token and the video, so it must be one of Google's hosts
 * (spec §3: upload protocol, step 1).
 */
export function isYoutubeUploadUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && (url.hostname === 'www.googleapis.com' || url.hostname.endsWith('.googleapis.com'));
}

/** Refuses, before anything is sent, a session address that is not on Google's hosts. */
function assertUploadUrl(sessionUri: string): void {
  if (!isYoutubeUploadUrl(sessionUri)) {
    throw new HttpTransportError('refusing an upload session address that is not on googleapis.com', { sent: 'no', phase: 'guard', code: 'EBLOCKED' });
  }
}

/** `{APP_URL}/api/connect/youtube/callback` */
export function youtubeRedirectUri(appUrl: string): string {
  return new URL('/api/connect/youtube/callback', appUrl).toString();
}

/** engine.md §16 operation deadlines. */
export const DEADLINES = {
  read: 15_000,
  token: 30_000,
  sessionStart: 30_000,
  chunk: 120_000,
  status: 15_000,
  /** videos.delete when taking back a scheduled video (§3.1). */
  delete: 30_000,
} as const;

function sig(signal: AbortSignal | undefined): { signal?: AbortSignal } {
  return signal ? { signal } : {};
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

// ------------------------------------------------------------------ OAuth token endpoint (§2)

export const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive().optional(),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
  token_type: z.string().optional(),
});
export type GoogleTokenResponse = z.infer<typeof tokenResponseSchema>;

export function exchangeCode(
  http: HttpClient,
  o: { code: string; codeVerifier: string; redirectUri: string; clientId: string; clientSecret: string; signal?: AbortSignal },
): Promise<HttpResponse> {
  return http.post(GOOGLE_TOKEN_URL, {
    form: {
      grant_type: 'authorization_code',
      code: o.code,
      redirect_uri: o.redirectUri,
      client_id: o.clientId,
      client_secret: o.clientSecret,
      code_verifier: o.codeVerifier,
    },
    parse: 'json',
    deadlineMs: DEADLINES.token,
    op: 'google.token.exchange',
    ...sig(o.signal),
  });
}

export function refreshAccessToken(http: HttpClient, o: { refreshToken: string; clientId: string; clientSecret: string; signal?: AbortSignal }): Promise<HttpResponse> {
  return http.post(GOOGLE_TOKEN_URL, {
    form: { grant_type: 'refresh_token', refresh_token: o.refreshToken, client_id: o.clientId, client_secret: o.clientSecret },
    parse: 'json',
    deadlineMs: DEADLINES.token,
    op: 'google.token.refresh',
    ...sig(o.signal),
  });
}

// ------------------------------------------------------------------ channels.list mine (§2), 1 unit

export const channelsListSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string().min(1),
        snippet: z
          .object({
            title: z.string().optional(),
            customUrl: z.string().optional(),
            thumbnails: z.record(z.string(), z.object({ url: z.string() }).loose()).optional(),
          })
          .loose()
          .optional(),
        contentDetails: z.object({ relatedPlaylists: z.object({ uploads: z.string().optional() }).loose().optional() }).loose().optional(),
      }),
    )
    .default([]),
});

export function channelsMine(http: HttpClient, o: { token: string; part?: string; signal?: AbortSignal }): Promise<HttpResponse> {
  return http.get(`${YOUTUBE_API_BASE}/channels`, {
    query: { part: o.part ?? 'snippet,contentDetails', mine: 'true' },
    headers: bearer(o.token),
    deadlineMs: DEADLINES.read,
    op: 'yt.channels.list',
    ...sig(o.signal),
  });
}

// ------------------------------------------------------------------ resumable upload (§3)

export interface VideoMetadata {
  snippet: { title: string; description: string; tags?: string[]; categoryId: string };
  status: { privacyStatus: 'public' | 'unlisted' | 'private'; publishAt?: string; selfDeclaredMadeForKids: boolean; embeddable: true; license: 'youtube' };
}

/** Step 1: `POST …/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status`. Creates nothing. */
export function startResumableSession(
  http: HttpClient,
  o: { token: string; metadata: VideoMetadata; total: number; mime: string; signal?: AbortSignal },
): Promise<HttpResponse> {
  return http.post(YOUTUBE_UPLOAD_URL, {
    query: { uploadType: 'resumable', part: 'snippet,status' },
    headers: {
      ...bearer(o.token),
      'content-type': 'application/json; charset=UTF-8',
      'x-upload-content-length': String(o.total),
      'x-upload-content-type': o.mime,
    },
    json: o.metadata,
    deadlineMs: DEADLINES.sessionStart,
    op: 'yt.upload.start',
    ...sig(o.signal),
  });
}

/** Step 2: `PUT {session}` with `Content-Range: bytes start-end/total`. */
export function putChunk(
  http: HttpClient,
  o: { sessionUri: string; token: string; data: Uint8Array; start: number; total: number; mime: string; signal?: AbortSignal },
): Promise<HttpResponse> {
  try {
    assertUploadUrl(o.sessionUri);
  } catch (err) {
    return Promise.reject(err as Error);
  }
  return http.uploadChunk({
    url: o.sessionUri,
    method: 'PUT',
    data: o.data,
    start: o.start,
    total: o.total,
    contentType: o.mime,
    headers: bearer(o.token),
    deadlineMs: DEADLINES.chunk,
    ...(o.signal ? { signal: o.signal } : {}),
    op: 'yt.upload.chunk',
  });
}

/** Step 3: status probe `PUT {session}` with `Content-Length: 0` and `Content-Range: bytes * /total`. */
export function statusProbe(http: HttpClient, o: { sessionUri: string; token: string; total: number; signal?: AbortSignal }): Promise<HttpResponse> {
  try {
    assertUploadUrl(o.sessionUri);
  } catch (err) {
    return Promise.reject(err as Error);
  }
  return http.uploadStatus({
    url: o.sessionUri,
    total: o.total,
    headers: bearer(o.token),
    deadlineMs: DEADLINES.status,
    ...(o.signal ? { signal: o.signal } : {}),
  });
}

export const videoResourceSchema = z.object({ id: z.string().min(1) }).loose();

// ------------------------------------------------------------------ lookup (§3 step 4), 1 unit

export const playlistItemsSchema = z.object({
  items: z
    .array(
      z.object({
        snippet: z
          .object({
            title: z.string().optional(),
            publishedAt: z.string().optional(),
            resourceId: z.object({ videoId: z.string().optional() }).loose().optional(),
          })
          .loose()
          .optional(),
        contentDetails: z.object({ videoId: z.string().optional(), videoPublishedAt: z.string().optional() }).loose().optional(),
      }),
    )
    .default([]),
});

export function uploadsPlaylistItems(http: HttpClient, o: { token: string; playlistId: string; signal?: AbortSignal }): Promise<HttpResponse> {
  return http.get(`${YOUTUBE_API_BASE}/playlistItems`, {
    query: { part: 'snippet,contentDetails', playlistId: o.playlistId, maxResults: 10 },
    headers: bearer(o.token),
    deadlineMs: DEADLINES.read,
    op: 'yt.playlistItems.list',
    ...sig(o.signal),
  });
}

// ------------------------------------------------------------------ verify (§3), 1 unit

export const videosListSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string(),
        status: z
          .object({
            uploadStatus: z.string().optional(),
            privacyStatus: z.string().optional(),
            publishAt: z.string().optional(),
            rejectionReason: z.string().optional(),
            failureReason: z.string().optional(),
          })
          .loose()
          .optional(),
        processingDetails: z.object({ processingStatus: z.string().optional() }).loose().optional(),
      }),
    )
    .default([]),
});

export function videosStatus(http: HttpClient, o: { token: string; videoId: string; signal?: AbortSignal }): Promise<HttpResponse> {
  return http.get(`${YOUTUBE_API_BASE}/videos`, {
    query: { part: 'status,processingDetails', id: o.videoId },
    headers: bearer(o.token),
    deadlineMs: DEADLINES.read,
    op: 'yt.videos.list',
    ...sig(o.signal),
  });
}

// ------------------------------------------------------------------ take back (§3.1), 50 units

/**
 * `DELETE videos?id=` (videos.delete): 204 with no body on success, 404 `videoNotFound`, 403
 * `forbidden`. Needs the youtube.force-ssl scope. Never retried by the HTTP client (only GET and
 * HEAD are); the connector reads the video again after an unclear answer.
 */
export function deleteVideo(http: HttpClient, o: { token: string; videoId: string; signal?: AbortSignal }): Promise<HttpResponse> {
  return http.request({
    method: 'DELETE',
    url: `${YOUTUBE_API_BASE}/videos`,
    query: { id: o.videoId },
    headers: bearer(o.token),
    deadlineMs: DEADLINES.delete,
    op: 'yt.videos.delete',
    ...sig(o.signal),
  });
}
