/**
 * Thin typed calls to the Instagram API with Unified login (Meta Graph API), all through the shared
 * HTTP client. See docs/spec/platforms/instagram.md (v2) §2-4 and ADR 0006.
 *
 * - Every call goes to `https://graph.facebook.com/{INSTAGRAM_GRAPH_VERSION}`.
 * - The access token travels as the documented `access_token` parameter (query for GET, form body
 *   for POST). The HTTP client logs the path only (never the query or the body).
 * - Calls return the raw HttpResponse; index.ts classifies non-2xx answers with errors.ts.
 * - POSTs are never retried (HTTP client rule); GETs may be retried twice by the client.
 */
import { z } from 'zod';
import type { HttpClient, HttpResponse } from '../http';

export const INSTAGRAM_GRAPH_HOST = 'https://graph.facebook.com';

/** `https://graph.facebook.com/{version}` (version from INSTAGRAM_GRAPH_VERSION). */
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

// ------------------------------------------------------------------ accounts (§2)

export const assignedAccountsSchema = z.object({
  data: z.array(z.object({ id: idSchema, username: z.string().optional() })).default([]),
});
export type AssignedAccount = z.infer<typeof assignedAccountsSchema>['data'][number];

/** `GET /me/assigned_instagram_accounts?fields=id,username`: the Instagram accounts this token can use. */
export function getAssignedAccounts(http: HttpClient, o: CallOpts): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/me/assigned_instagram_accounts`, {
    query: { fields: 'id,username', access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'ig.assigned_accounts',
    ...sig(o.signal),
  });
}

export const accountSchema = z.object({
  id: idSchema,
  username: z.string().min(1),
  name: z.string().optional(),
  profile_picture_url: z.string().optional(),
});
export type InstagramAccount = z.infer<typeof accountSchema>;

/** `GET /{ig_id}?fields=id,username,name,profile_picture_url` (channel card). VERIFY: field names on this host. */
export function getAccount(http: HttpClient, o: CallOpts & { igUserId: string }): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/${encodeURIComponent(o.igUserId)}`, {
    query: { fields: 'id,username,name,profile_picture_url', access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'ig.account',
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
  /** `REELS` for a reel (its `media_type` reads back as `VIDEO`), `FEED` for feed posts. */
  media_product_type: z.string().optional(),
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

/** `GET /{ig_id}/media?fields=id,caption,timestamp,permalink,media_type,media_product_type&limit=10` (reconcile lookup). */
export function listRecentMedia(http: HttpClient, o: CallOpts & { igUserId: string; limit?: number }): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/${encodeURIComponent(o.igUserId)}/media`, {
    query: { fields: 'id,caption,timestamp,permalink,media_type,media_product_type', limit: o.limit ?? 10, access_token: o.token },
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

/** `GET /{ig_id}/content_publishing_limit?fields=config,quota_usage`. VERIFY: response format on this host (spec §4). */
export function getPublishingLimit(http: HttpClient, o: CallOpts & { igUserId: string }): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/${encodeURIComponent(o.igUserId)}/content_publishing_limit`, {
    query: { fields: 'config,quota_usage', access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'ig.content_publishing_limit',
    ...sig(o.signal),
  });
}

// ------------------------------------------------------------------ places (§4a)

const pageLocationSchema = z
  .object({
    city: z.string().optional(),
    country: z.string().optional(),
    street: z.string().optional(),
    state: z.string().optional(),
  })
  .passthrough();

export const pageSchema = z.object({
  id: idSchema,
  name: z.string().default(''),
  location: pageLocationSchema.optional(),
});
export type PageResult = z.infer<typeof pageSchema>;

export const pageSearchSchema = z.object({ data: z.array(pageSchema).default([]) });

const PAGE_FIELDS = 'id,name,location,link';

/** `GET /pages/search?q=…&fields=id,name,location,link` (Pages Search API). The query is not logged. */
export function searchPages(http: HttpClient, o: CallOpts & { q: string }): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/pages/search`, {
    query: { q: o.q, fields: PAGE_FIELDS, limit: 10, access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'ig.page_search',
    ...sig(o.signal),
  });
}

/** `GET /{page_id_or_name}?fields=id,name,location,link`: a pasted Page. */
export function getPage(http: HttpClient, o: CallOpts & { page: string }): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/${encodeURIComponent(o.page)}`, {
    query: { fields: PAGE_FIELDS, access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'ig.page',
    ...sig(o.signal),
  });
}

// ------------------------------------------------------------------ audio (§4b)

const nullableText = z.string().nullish();

/** One track of `GET /ig_audio` (Audio API). Meta's table and samples differ on some names and types: both are read. */
export const audioItemSchema = z.object({
  audio_id: idSchema,
  title: nullableText,
  display_artist: nullableText,
  duration_in_ms: z.number().nullish(),
  audio_type: z.union([z.string(), z.number()]).nullish(),
  cover_artwork_thumbnail_uri: nullableText,
  cover_artwork_thumbnail_url: nullableText,
  download_url: nullableText,
  ig_username: nullableText,
  profile_picture_url: nullableText,
});
export type AudioItem = z.infer<typeof audioItemSchema>;

/**
 * `GET /ig_audio?audio_type=…&user_id={ig_id}[&search_query=…]` (Audio API, spec §4b). Without a
 * query Meta returns trending audio. The answer is `{ "audio": [...] }` (audio.ts `audioListOf`),
 * not Graph's usual `data`. The body is read as JSON whatever its content type. The query is not
 * logged (the client logs the path only).
 */
export function searchAudio(http: HttpClient, o: CallOpts & { igUserId: string; type: 'music' | 'original_sound'; q: string }): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/ig_audio`, {
    query: { audio_type: o.type, user_id: o.igUserId, ...(o.q !== '' ? { search_query: o.q } : {}), access_token: o.token },
    deadlineMs: DEADLINES.read,
    parse: 'json',
    op: 'ig.audio_search',
    ...sig(o.signal),
  });
}
