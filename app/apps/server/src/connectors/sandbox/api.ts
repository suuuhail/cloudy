/**
 * Calls from the Sandbox connector to the in-process fake platform (sandbox/platform.ts), through
 * the shared HTTP client like any real platform.
 */
import type { HttpClient, HttpResponse } from '../http';

/** Mount point of the fake platform on the main HTTP app (when ENABLE_SANDBOX=true). */
export const SANDBOX_PLATFORM_MOUNT = '/sandbox-platform';

/** `http://127.0.0.1:{PORT}/sandbox-platform` */
export function sandboxBaseUrl(port: number): string {
  return `http://127.0.0.1:${port}${SANDBOX_PLATFORM_MOUNT}`;
}

/** Header carrying the mounted platform's per-boot access key (api/app.ts refuses requests without it). */
export const SANDBOX_KEY_HEADER = 'x-cloudclipp-sandbox-key';

let mountedKey: string | undefined;

/** Registers the access key of the platform this process mounts (main.ts, at boot). */
export function setSandboxAccessKey(key: string | undefined): void {
  mountedKey = key;
}

/** The access key the Sandbox connector sends (undefined when no platform is mounted, e.g. tests). */
export function sandboxAccessKey(): string | undefined {
  return mountedKey;
}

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
