/**
 * Thin typed calls to Meta's Graph API for Facebook Pages, all through the shared HTTP client. See
 * docs/spec/platforms/facebook.md (v1) §2-4 and ADR 0015.
 *
 * - Graph calls go to `https://graph.facebook.com/{version}` (the INSTAGRAM_GRAPH_VERSION pin); the
 *   reel upload goes to `https://rupload.facebook.com/video-upload/{version}/{video_id}`.
 * - The token travels as the documented `access_token` parameter (query for GET, form body for POST),
 *   and as `Authorization: OAuth {token}` on the upload host. The HTTP client logs the path only
 *   (never the query, the headers or the body).
 * - Calls return the raw HttpResponse; index.ts classifies non-2xx answers with errors.ts.
 * - POSTs are never retried (HTTP client rule); GETs may be retried twice by the client.
 */
import { z } from 'zod';
import type { HttpClient, HttpResponse } from '../http';

export const FACEBOOK_GRAPH_HOST = 'https://graph.facebook.com';
export const FACEBOOK_UPLOAD_HOST = 'https://rupload.facebook.com';

/** `https://graph.facebook.com/{version}`. */
export function graphBase(version: string): string {
  return `${FACEBOOK_GRAPH_HOST}/${version}`;
}

/** engine.md §16 operation deadlines. Meta fetches the reel during the upload call, so it gets longer. */
export const DEADLINES = {
  read: 15_000,
  create: 30_000,
  upload: 120_000,
  /** A text post (engine.md §16: the commit deadline of a post without media is 30 s). */
  publish: 30_000,
  /** A photo post or a reel's finish call: Meta may fetch or check the media during the call. */
  mediaPublish: 60_000,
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

// ------------------------------------------------------------------ connect (§2)

export const pageAccountSchema = z.object({
  id: idSchema,
  name: z.string().default(''),
  access_token: z.string().min(1).optional(),
  tasks: z.array(z.string()).optional(),
});
export type PageAccount = z.infer<typeof pageAccountSchema>;

export const accountsSchema = z.object({ data: z.array(pageAccountSchema).default([]) });

/** `GET /me/accounts?fields=id,name,access_token,tasks`: the Pages a user token can work on, each with its Page token. */
export function getAccounts(http: HttpClient, o: CallOpts): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/me/accounts`, {
    query: { fields: 'id,name,access_token,tasks', limit: 100, access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'fb.accounts',
    ...sig(o.signal),
  });
}

export const meAsPageSchema = z.object({ id: idSchema, name: z.string().default(''), category: z.string().min(1) });

/** `GET /me?fields=id,name,category`: with a Page token, `/me` is the Page (only a Page has a category). */
export function getMeAsPage(http: HttpClient, o: CallOpts): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/me`, {
    query: { fields: 'id,name,category', access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'fb.me',
    ...sig(o.signal),
  });
}

export const debugTokenSchema = z.object({
  data: z.object({
    is_valid: z.boolean().optional(),
    /** Unix seconds; 0 means the token does not expire. */
    expires_at: z.number().optional(),
    type: z.string().optional(),
  }),
});

/** `GET /debug_token?input_token=…&access_token=…`: the token's expiry (spec §2). Both tokens are the Page token. */
export function debugToken(http: HttpClient, o: CallOpts): Promise<HttpResponse> {
  return http.get(`${FACEBOOK_GRAPH_HOST}/${o.version}/debug_token`, {
    query: { input_token: o.token, access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'fb.debug_token',
    ...sig(o.signal),
  });
}

export const pictureSchema = z.object({ data: z.object({ url: z.string().url().optional() }) });

/** `GET /{page-id}/picture?redirect=0`: the Page's picture as JSON (channel card). VERIFY. */
export function getPagePicture(http: HttpClient, o: CallOpts & { pageId: string }): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/${encodeURIComponent(o.pageId)}/picture`, {
    query: { redirect: 0, type: 'normal', access_token: o.token },
    deadlineMs: DEADLINES.read,
    parse: 'json',
    op: 'fb.page_picture',
    ...sig(o.signal),
  });
}

export const pageSchema = z.object({ id: idSchema, name: z.string().optional() });

/** `GET /{page-id}?fields=id,name` (probe). */
export function getPage(http: HttpClient, o: CallOpts & { pageId: string }): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/${encodeURIComponent(o.pageId)}`, {
    query: { fields: 'id,name', access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'fb.page',
    ...sig(o.signal),
  });
}

// ------------------------------------------------------------------ text and photo posts (§4 commit)

export const feedCreatedSchema = z.object({ id: idSchema });

/** `POST /{page-id}/feed` with `message`: THE irreversible call of a text post. Never retried. */
export function createFeedPost(http: HttpClient, o: CallOpts & { pageId: string; message: string }): Promise<HttpResponse> {
  return http.post(`${graphBase(o.version)}/${encodeURIComponent(o.pageId)}/feed`, {
    form: { message: o.message, access_token: o.token },
    deadlineMs: DEADLINES.publish,
    op: 'fb.feed_post',
    ...sig(o.signal),
  });
}

export const photoCreatedSchema = z.object({ id: idSchema, post_id: idSchema.optional() });

/** `POST /{page-id}/photos` with `url`, `caption`: THE irreversible call of a photo post. Never retried. */
export function createPhotoPost(http: HttpClient, o: CallOpts & { pageId: string; url: string; caption: string; altText: string | null }): Promise<HttpResponse> {
  return http.post(`${graphBase(o.version)}/${encodeURIComponent(o.pageId)}/photos`, {
    form: {
      url: o.url,
      caption: o.caption,
      published: 'true',
      ...(o.altText ? { alt_text_custom: o.altText } : {}),
      access_token: o.token,
    },
    deadlineMs: DEADLINES.mediaPublish,
    op: 'fb.photo_post',
    ...sig(o.signal),
  });
}

// ------------------------------------------------------------------ reels (§4 prepare / commit)

export const reelStartSchema = z.object({ video_id: idSchema, upload_url: z.string().optional() });

/** `POST /{page-id}/video_reels` with `upload_phase=start` → `video_id`. Publishes nothing. */
export function startReel(http: HttpClient, o: CallOpts & { pageId: string }): Promise<HttpResponse> {
  return http.post(`${graphBase(o.version)}/${encodeURIComponent(o.pageId)}/video_reels`, {
    form: { upload_phase: 'start', access_token: o.token },
    deadlineMs: DEADLINES.create,
    op: 'fb.reel_start',
    ...sig(o.signal),
  });
}

export const uploadSchema = z.object({ success: z.boolean() });

/**
 * `POST rupload.facebook.com/video-upload/{version}/{video_id}` with the header `file_url`: Meta
 * downloads the hosted file (the signed media link). Publishes nothing. Never retried.
 */
export function uploadReelFromUrl(http: HttpClient, o: CallOpts & { videoId: string; fileUrl: string }): Promise<HttpResponse> {
  return http.post(`${FACEBOOK_UPLOAD_HOST}/video-upload/${o.version}/${encodeURIComponent(o.videoId)}`, {
    headers: { authorization: `OAuth ${o.token}`, file_url: o.fileUrl },
    deadlineMs: DEADLINES.upload,
    parse: 'json',
    op: 'fb.reel_upload',
    ...sig(o.signal),
  });
}

export const finishSchema = z.object({ success: z.boolean().optional(), post_id: idSchema.optional() });

/** `POST /{page-id}/video_reels` with `upload_phase=finish`, `video_state=PUBLISHED`: THE irreversible call of a reel. Never retried. */
export function publishReel(http: HttpClient, o: CallOpts & { pageId: string; videoId: string; description: string; title: string | null }): Promise<HttpResponse> {
  return http.post(`${graphBase(o.version)}/${encodeURIComponent(o.pageId)}/video_reels`, {
    form: {
      upload_phase: 'finish',
      video_id: o.videoId,
      video_state: 'PUBLISHED',
      description: o.description,
      ...(o.title ? { title: o.title } : {}),
      access_token: o.token,
    },
    deadlineMs: DEADLINES.mediaPublish,
    op: 'fb.reel_publish',
    ...sig(o.signal),
  });
}

const phaseSchema = z
  .object({
    status: z.string().optional(),
    publish_status: z.string().optional(),
    error: z.object({ message: z.string().optional() }).passthrough().optional(),
  })
  .passthrough();

export const videoStatusSchema = z.object({
  id: idSchema.optional(),
  permalink_url: z.string().optional(),
  status: z
    .object({
      video_status: z.string().optional(),
      uploading_phase: phaseSchema.optional(),
      processing_phase: phaseSchema.optional(),
      publishing_phase: phaseSchema.optional(),
    })
    .passthrough()
    .optional(),
});
export type VideoStatus = z.infer<typeof videoStatusSchema>;

/** `GET /{video_id}?fields=…` (status, and permalink_url for verify). */
export function getVideo(http: HttpClient, o: CallOpts & { videoId: string; fields: string }): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/${encodeURIComponent(o.videoId)}`, {
    query: { fields: o.fields, access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'fb.video',
    ...sig(o.signal),
  });
}

// ------------------------------------------------------------------ reads (§4 reconcile, verify)

export const postSchema = z.object({
  id: idSchema,
  message: z.string().optional(),
  created_time: z.string().optional(),
  permalink_url: z.string().optional(),
});
export type FacebookPost = z.infer<typeof postSchema>;

export const feedSchema = z.object({ data: z.array(postSchema).default([]) });

/** `GET /{page-id}/feed?fields=id,message,created_time,permalink_url&limit=10` (reconcile lookup). */
export function listRecentPosts(http: HttpClient, o: CallOpts & { pageId: string; limit?: number }): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/${encodeURIComponent(o.pageId)}/feed`, {
    query: { fields: 'id,message,created_time,permalink_url', limit: o.limit ?? 10, access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'fb.feed_list',
    ...sig(o.signal),
  });
}

/** `GET /{post_id}?fields=id,permalink_url` (verify). */
export function getPost(http: HttpClient, o: CallOpts & { postId: string }): Promise<HttpResponse> {
  return http.get(`${graphBase(o.version)}/${encodeURIComponent(o.postId)}`, {
    query: { fields: 'id,permalink_url', access_token: o.token },
    deadlineMs: DEADLINES.read,
    op: 'fb.post',
    ...sig(o.signal),
  });
}
