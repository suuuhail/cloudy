/**
 * Thin typed calls to the Instagram Graph API (Instagram API with Instagram Login), all through the
 * shared HTTP client. See docs/spec/platforms/instagram.md §2-4.
 *
 * - Every versioned call goes to `https://graph.instagram.com/{INSTAGRAM_GRAPH_VERSION}`.
 * - The access token travels as the documented `access_token` parameter (query for GET, form body
 *   for POST). The HTTP client logs the path only (never the query or the body).
 * - Calls return the raw HttpResponse; index.ts classifies non-2xx answers with errors.ts.
 * - POSTs are never retried (HTTP client rule); GETs may be retried twice by the client.
 */
import { z } from 'zod';
import type { HttpClient, HttpResponse } from '../http';

export const INSTAGRAM_GRAPH_HOST = 'https://graph.instagram.com';

/** `https://graph.instagram.com/{version}` (version from INSTAGRAM_GRAPH_VERSION). */
export function graphBase(version: string): string {
  return `${INSTAGRAM_GRAPH_HOST}/${version}`;
}

/** engine.md §16 operation deadlines. */
export const DEADLINES = {
  read: 15_000,
  create: 30_000,
  publish: 30_000,
} as const;

export interface CallOpts {
  version: string;
  token: string;
  signal?: AbortSignal;
}

function sig(signal: AbortSignal | undefined): { signal?: AbortSignal } {
  return signal ? { signal } : {};
}

const idSchema = z.union([z.string().min(1), z.number().transform(String)]);

// ------------------------------------------------------------------ /me (§2)

export const meSchema = z.object({
  user_id: idSchema.optional(),
  id: idSchema.optional(),
  username: z.string().min(1),
  name: z.string().optional(),
  account_type: z.string().optional(),
  profile_picture_url: z.string().optional(),
});
export type InstagramMe = z.infer<typeof meSchema>;

export function getMe(http: HttpClient, o: CallOpts): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/me`, {
    query: { fields: 'user_id,username,name,account_type,profile_picture_url', access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'ig.me',
    ...sig(o.signal),
  });
}

// ------------------------------------------------------------------ token refresh (§3)

export const refreshSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  expires_in: z.number().positive().optional(),
});

/** `GET https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=…` (unversioned). */
export function refreshToken(http: HttpClient, o: Omit<CallOpts, 'version'>): Promise<HttpResponse> {
  return http.get(`${INSTAGRAM_GRAPH_HOST}/refresh_access_token`, {
    query: { grant_type: 'ig_refresh_token', access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'ig.refresh_access_token',
    ...sig(o.signal),
  });
}

// ------------------------------------------------------------------ containers (§4 prepare)

export const createdSchema = z.object({ id: idSchema });

export type ContainerParams = Record<string, string | undefined>;

/** `POST /{ig_id}/media` (image, reel, carousel item or carousel). Never retried. */
export function createContainer(http: HttpClient, o: CallOpts & { igUserId: string; params: ContainerParams }): Promise<HttpResponse> {
  return http.post(`${graphBase(o.version)}/${encodeURIComponent(o.igUserId)}/media`, {
    form: { ...o.params, access_token: o.token },
    deadlineMs: DEADLINES.create,
    op: 'ig.create_container',
    ...sig(o.signal),
  });
}

export const CONTAINER_STATUSES = ['EXPIRED', 'ERROR', 'FINISHED', 'IN_PROGRESS', 'PUBLISHED'] as const;
export type ContainerStatus = (typeof CONTAINER_STATUSES)[number];

export const containerStatusSchema = z.object({
  status_code: z.string(),
  status: z.string().optional(),
  id: idSchema.optional(),
});

/** `GET /{container_id}?fields=status_code,status`. */
export function getContainerStatus(http: HttpClient, o: CallOpts & { containerId: string }): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/${encodeURIComponent(o.containerId)}`, {
    query: { fields: 'status_code,status', access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'ig.container_status',
    ...sig(o.signal),
  });
}

// ------------------------------------------------------------------ publish (§4 commit)

/** `POST /{ig_id}/media_publish` with `creation_id`: THE irreversible call. Never retried. */
export function publishContainer(http: HttpClient, o: CallOpts & { igUserId: string; containerId: string }): Promise<HttpResponse> {
  return http.post(`${graphBase(o.version)}/${encodeURIComponent(o.igUserId)}/media_publish`, {
    form: { creation_id: o.containerId, access_token: o.token },
    deadlineMs: DEADLINES.publish,
    op: 'ig.media_publish',
    ...sig(o.signal),
  });
}

// ------------------------------------------------------------------ media reads (§4 commit permalink, reconcile, verify)

export const mediaSchema = z.object({
  id: idSchema,
  permalink: z.string().optional(),
  timestamp: z.string().optional(),
  caption: z.string().optional(),
  media_type: z.string().optional(),
});
export type InstagramMedia = z.infer<typeof mediaSchema>;

/** `GET /{media_id}?fields=…`. */
export function getMedia(http: HttpClient, o: CallOpts & { mediaId: string; fields: string }): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/${encodeURIComponent(o.mediaId)}`, {
    query: { fields: o.fields, access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'ig.media',
    ...sig(o.signal),
  });
}

export const mediaListSchema = z.object({ data: z.array(mediaSchema) });

/** `GET /{ig_id}/media?fields=id,caption,timestamp,permalink,media_type&limit=10` (reconcile lookup). */
export function listRecentMedia(http: HttpClient, o: CallOpts & { igUserId: string; limit?: number }): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/${encodeURIComponent(o.igUserId)}/media`, {
    query: { fields: 'id,caption,timestamp,permalink,media_type', limit: o.limit ?? 10, access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'ig.media_list',
    ...sig(o.signal),
  });
}

// ------------------------------------------------------------------ quota (§4 probe)

export const publishingLimitSchema = z.object({
  data: z
    .array(
      z.object({
        quota_usage: z.number().optional(),
        config: z.object({ quota_total: z.number().optional(), quota_duration: z.number().optional() }).optional(),
      }),
    )
    .default([]),
});

/** `GET /{ig_id}/content_publishing_limit?fields=config,quota_usage`. */
export function getPublishingLimit(http: HttpClient, o: CallOpts & { igUserId: string }): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/${encodeURIComponent(o.igUserId)}/content_publishing_limit`, {
    query: { fields: 'config,quota_usage', access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'ig.content_publishing_limit',
    ...sig(o.signal),
  });
}
