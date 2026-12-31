/**
 * Calls from the Sandbox connector to the in-process fake platform (sandbox/platform.ts), through
 * the shared HTTP client like any real platform. The client answers this one address inside the
 * program (`local` in ../http.ts): no network and no proxy (ADR 0023 §7).
 */
import type { HttpClient, HttpResponse } from '../http';

/** The path of the fake platform, and where a test may mount it on the main HTTP app. */
export const SANDBOX_PLATFORM_MOUNT = '/sandbox-platform';

/**
 * The fake platform's address. A name under `.invalid` never exists (RFC 6761), so in a program
 * that does not run the Sandbox a request to it cannot reach anyone: it fails as "not sent".
 */
export const SANDBOX_ORIGIN = 'http://sandbox.invalid';
export const SANDBOX_BASE_URL = `${SANDBOX_ORIGIN}${SANDBOX_PLATFORM_MOUNT}`;

/** Header carrying the per-instance access key of a mounted platform (api/app.ts refuses requests without it). */
export const SANDBOX_KEY_HEADER = 'x-cloudclipp-sandbox-key';

/** Whose request it is. The stored platform keeps every workspace's posts apart by these two. */
export const SANDBOX_WORKSPACE_HEADER = 'x-sandbox-workspace';
export const SANDBOX_CHANNEL_HEADER = 'x-sandbox-channel';
/** On a request that asks what became of an earlier one whose reply was lost: the part it is about. */
export const SANDBOX_CHECK_HEADER = 'x-sandbox-check';

export interface SandboxCall {
  http: HttpClient;
  baseUrl: string;
  signal: AbortSignal;
  deadlineMs: number;
  headers?: Record<string, string>;
}

export interface PostPayload {
  text: string;
  kind: 'root' | 'reply' | 'comment';
  parentId: string | null;
  mediaCount: number;
  partKey: string;
  rkey?: string;
  publishAt?: string;
}

const enc = encodeURIComponent;

export function createPost(call: SandboxCall, account: string, body: PostPayload, idempotencyKey?: string): Promise<HttpResponse> {
  return call.http.post(`${call.baseUrl}/v1/accounts/${enc(account)}/posts`, {
    json: body,
    headers: { ...(call.headers ?? {}), ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}) },
    deadlineMs: call.deadlineMs,
    signal: call.signal,
    op: 'sandbox.create_post',
  });
}

export function createContainer(call: SandboxCall, account: string, body: PostPayload): Promise<HttpResponse> {
  return call.http.post(`${call.baseUrl}/v1/accounts/${enc(account)}/containers`, {
    json: body,
    headers: call.headers ?? {},
    deadlineMs: call.deadlineMs,
    signal: call.signal,
    op: 'sandbox.create_container',
  });
}

export function getContainer(call: SandboxCall, containerId: string): Promise<HttpResponse> {
  return call.http.get(`${call.baseUrl}/v1/containers/${enc(containerId)}`, { headers: call.headers ?? {}, deadlineMs: call.deadlineMs, signal: call.signal, op: 'sandbox.get_container' });
}

export function publishContainer(call: SandboxCall, containerId: string): Promise<HttpResponse> {
  return call.http.post(`${call.baseUrl}/v1/containers/${enc(containerId)}/publish`, {
    json: {},
    headers: call.headers ?? {},
    deadlineMs: call.deadlineMs,
    signal: call.signal,
    op: 'sandbox.publish_container',
  });
}

export function getRecord(call: SandboxCall, account: string, rkey: string): Promise<HttpResponse> {
  return call.http.get(`${call.baseUrl}/v1/accounts/${enc(account)}/records/${enc(rkey)}`, { headers: call.headers ?? {}, deadlineMs: call.deadlineMs, signal: call.signal, op: 'sandbox.get_record' });
}

export function listRecent(call: SandboxCall, account: string, since: Date, limit = 50): Promise<HttpResponse> {
  return call.http.get(`${call.baseUrl}/v1/accounts/${enc(account)}/posts`, {
    query: { since: since.toISOString(), limit },
    headers: call.headers ?? {},
    deadlineMs: call.deadlineMs,
    signal: call.signal,
    op: 'sandbox.list_posts',
  });
}

export function getPost(call: SandboxCall, postId: string): Promise<HttpResponse> {
  return call.http.get(`${call.baseUrl}/v1/posts/${enc(postId)}`, { headers: call.headers ?? {}, deadlineMs: call.deadlineMs, signal: call.signal, op: 'sandbox.get_post' });
}

/** Takes back a scheduled post (engine.md §13.3). Never retried by the HTTP client. */
export function deletePost(call: SandboxCall, postId: string): Promise<HttpResponse> {
  return call.http.request({ method: 'DELETE', url: `${call.baseUrl}/v1/posts/${enc(postId)}`, headers: call.headers ?? {}, deadlineMs: call.deadlineMs, signal: call.signal, op: 'sandbox.delete_post' });
}

export function getQuota(call: SandboxCall, account: string): Promise<HttpResponse> {
  return call.http.get(`${call.baseUrl}/v1/accounts/${enc(account)}/quota`, { headers: call.headers ?? {}, deadlineMs: call.deadlineMs, signal: call.signal, op: 'sandbox.quota' });
}
