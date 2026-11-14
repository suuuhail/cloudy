/**
 * Test doubles for connector contract tests (connectors.md §6): a fake platform behind the shared
 * HTTP client's injectable `fetch`, a capturing logger, fake media helpers and a Ctx builder.
 *
 *   const fp = new FakePlatform();
 *   fp.on('GET', '/v27.0/me/assigned_instagram_accounts', { json: { data: [{ id: '1784', username: 'acme' }] } });
 *   fp.on('GET', /\/v27\.0\/ctr-\d+$/, [{ json: { status_code: 'IN_PROGRESS' } }, { json: { status_code: 'FINISHED' } }]);
 *   const ctx = testCtx({ fp, connectorId: 'instagram', externalId: '1784' });
 *
 * Replies given as an array are used in order; the last one repeats. A handler may throw a
 * transport-style error (`transportError('ECONNRESET')`) to simulate resets and refusals.
 */
import { Readable } from 'node:stream';
import type { ConnectorId } from '@cloudclipp/shared';
import { createCtx, createConnectCtx, createRefreshCtx } from '../../src/connectors/context';
import { HttpClient, type FetchInit, type FetchLike } from '../../src/connectors/http';
import type { AppCredentialAccess, ChannelRef, ConnectCtx, ConnectorRuntimeConfig, Ctx, JsonObject, MediaHelpers, MediaRef, RefreshCtx } from '../../src/connectors/sdk';
import { createLogger, type Logger } from '../../src/log';

export interface RecordedCall {
  method: string;
  url: URL;
  path: string;
  headers: Record<string, string>;
  /** Text bodies (JSON, forms); null for binary or empty bodies. */
  bodyText: string | null;
  /** Size of the body in bytes. */
  bodyBytes: number;
  /** Raw binary body (upload chunks). */
  bodyRaw: Uint8Array | null;
}

export function formOf(call: RecordedCall): URLSearchParams {
  return new URLSearchParams(call.bodyText ?? '');
}

export function jsonOf(call: RecordedCall): unknown {
  return call.bodyText ? (JSON.parse(call.bodyText) as unknown) : undefined;
}

export interface FakeReply {
  status?: number;
  json?: unknown;
  text?: string;
  headers?: Record<string, string>;
}

export type FakeHandler = (call: RecordedCall) => FakeReply | Response | Promise<FakeReply | Response>;

interface Route {
  method: string;
  match: string | RegExp;
  replies: FakeHandler[];
  used: number;
}

/** An error the shared HTTP client classifies like a socket failure (`code` decides sent no/maybe). */
export function transportError(code: string): Error {
  return Object.assign(new Error(`simulated ${code}`), { code });
}

export function toResponse(r: FakeReply): Response {
  const headers = new Headers(r.headers ?? {});
  let body: string | null = null;
  if (r.json !== undefined) {
    body = JSON.stringify(r.json);
    if (!headers.has('content-type')) headers.set('content-type', 'application/json; charset=UTF-8');
  } else if (r.text !== undefined) {
    body = r.text;
  }
  const status = r.status ?? 200;
  return new Response(status === 204 || status === 304 ? null : body, { status, headers });
}

export class FakePlatform {
  readonly calls: RecordedCall[] = [];
  readonly unmatched: RecordedCall[] = [];
  readonly #routes: Route[] = [];

  on(method: string, match: string | RegExp, reply: FakeReply | FakeHandler | readonly (FakeReply | FakeHandler)[]): this {
    const list = Array.isArray(reply) ? reply : [reply];
    const replies = list.map((r: FakeReply | FakeHandler) => (typeof r === 'function' ? r : () => r));
    this.#routes.unshift({ method, match, replies, used: 0 });
    return this;
  }

  callsTo(method: string, match: string | RegExp): RecordedCall[] {
    return this.calls.filter((c) => c.method === method && matches(match, c.path));
  }

  readonly fetch: FetchLike = async (url: string, init: FetchInit): Promise<Response> => {
    const u = new URL(url);
    const raw = init.body;
    let bodyText: string | null = null;
    let bodyRaw: Uint8Array | null = null;
    if (typeof raw === 'string') bodyText = raw === '' ? null : raw;
    else if (raw instanceof Uint8Array) bodyRaw = raw;
    else if (raw instanceof URLSearchParams) bodyText = raw.toString();
    const call: RecordedCall = {
      method: init.method,
      url: u,
      path: u.pathname,
      headers: { ...init.headers },
      bodyText,
      bodyRaw,
      bodyBytes: bodyRaw ? bodyRaw.length : bodyText ? Buffer.byteLength(bodyText) : 0,
    };
    this.calls.push(call);
    if (init.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    const route = this.#routes.find((r) => r.method === init.method && matches(r.match, u.pathname));
    if (!route) {
      this.unmatched.push(call);
      return toResponse({ status: 599, text: `no fake route for ${init.method} ${u.pathname}` });
    }
    const handler = route.replies[Math.min(route.used, route.replies.length - 1)];
    route.used++;
    if (!handler) throw new Error('route without replies');
    const out = await handler(call);
    return out instanceof Response ? out : toResponse(out);
  };
}

function matches(m: string | RegExp, path: string): boolean {
  return typeof m === 'string' ? m === path : m.test(path);
}

// ------------------------------------------------------------------ logging capture

export interface CapturedLog {
  log: Logger;
  lines: string[];
  text(): string;
}

/** A debug-level JSON logger whose lines are kept for "no secrets in logs" assertions. */
export function captureLogger(): CapturedLog {
  const lines: string[] = [];
  const log = createLogger({ level: 'debug', pretty: false, destination: { write: (s: string) => void lines.push(s) } });
  return { log, lines, text: () => lines.join('\n') };
}

// ------------------------------------------------------------------ media

export class FakeMedia implements MediaHelpers {
  readonly files = new Map<string, Buffer>();
  readonly publicBase: string;
  publicUrlCalls = 0;

  constructor(publicBase = 'https://media.example.test') {
    this.publicBase = publicBase;
  }

  add(assetId: string, bytes: Buffer, renditionId: string | null = null): this {
    this.files.set(key({ assetId, renditionId }), bytes);
    return this;
  }

  async openStream(ref: MediaRef, range?: { start: number; end?: number }): Promise<Readable> {
    const buf = this.files.get(key(ref));
    if (!buf) throw new Error(`no fake media for ${key(ref)}`);
    const start = range?.start ?? 0;
    const end = range?.end ?? buf.length - 1;
    // emit in a few pieces, like a file stream would
    const slice = buf.subarray(start, end + 1);
    const pieces: Buffer[] = [];
    for (let i = 0; i < slice.length; i += 65_536) pieces.push(slice.subarray(i, Math.min(i + 65_536, slice.length)));
    return Readable.from(pieces);
  }

  async size(ref: MediaRef): Promise<number> {
    const buf = this.files.get(key(ref));
    if (!buf) throw new Error(`no fake media for ${key(ref)}`);
    return buf.length;
  }

  publicUrl(ref: MediaRef): string {
    this.publicUrlCalls++;
    return `${this.publicBase}/m/tok-${ref.assetId}${ref.renditionId ? `-${ref.renditionId}` : ''}`;
  }
}

function key(ref: MediaRef): string {
  return `${ref.assetId}:${ref.renditionId ?? ''}`;
}

// ------------------------------------------------------------------ contexts

export const TEST_WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';
export const TEST_CHANNEL_ID = '00000000-0000-4000-8000-000000000002';

export function runtimeConfig(overrides: Partial<ConnectorRuntimeConfig> = {}): ConnectorRuntimeConfig {
  return {
    appUrl: 'http://localhost:5173',
    mediaPublicUrl: 'https://media.example.test',
    instagramGraphVersion: 'v27.0',
    linkedinApiVersion: '202610',
    sandboxBaseUrl: 'http://127.0.0.1:18787/sandbox-platform',
    ...overrides,
  };
}

export interface TestCtxOptions {
  fp: FakePlatform;
  connectorId: ConnectorId;
  externalId?: string;
  settings?: JsonObject;
  token?: string;
  now?: () => Date;
  log?: Logger;
  media?: MediaHelpers;
  config?: Partial<ConnectorRuntimeConfig>;
  app?: AppCredentialAccess;
  signal?: AbortSignal;
  /** Extra members (e.g. the requested `checkpoint` hook). */
  extra?: Record<string, unknown>;
}

export function testHttp(fp: FakePlatform, log?: Logger): HttpClient {
  return new HttpClient({ fetch: fp.fetch, sleep: async () => undefined, ...(log ? { log } : {}) });
}

export function testChannel(o: Pick<TestCtxOptions, 'connectorId' | 'externalId' | 'settings' | 'app'>): ChannelRef {
  return {
    id: TEST_CHANNEL_ID,
    workspaceId: TEST_WORKSPACE_ID,
    connectorId: o.connectorId,
    externalId: o.externalId ?? 'ext-1',
    settings: o.settings ?? {},
    appCredentialId: o.app?.id ?? null,
  };
}

export function testCtx(o: TestCtxOptions): Ctx {
  const log = o.log ?? createLogger({ level: 'silent', pretty: false });
  const ctx = createCtx({
    channel: testChannel(o),
    http: testHttp(o.fp, log),
    log,
    signal: o.signal ?? new AbortController().signal,
    config: runtimeConfig(o.config),
    now: o.now ?? (() => new Date()),
    getAccessToken: async () => o.token ?? 'TEST-ACCESS-TOKEN',
    media: o.media ?? new FakeMedia(),
    ...(o.app ? { app: o.app } : {}),
  });
  return Object.assign(ctx, o.extra ?? {});
}

export function testConnectCtx(o: Omit<TestCtxOptions, 'connectorId' | 'externalId' | 'settings' | 'media' | 'token'>): ConnectCtx {
  const log = o.log ?? createLogger({ level: 'silent', pretty: false });
  return createConnectCtx({
    workspaceId: TEST_WORKSPACE_ID,
    http: testHttp(o.fp, log),
    log,
    signal: o.signal ?? new AbortController().signal,
    config: runtimeConfig(o.config),
    now: o.now ?? (() => new Date()),
    ...(o.app ? { app: o.app } : {}),
  });
}

export function testRefreshCtx(o: Omit<TestCtxOptions, 'media' | 'token'>): RefreshCtx {
  const log = o.log ?? createLogger({ level: 'silent', pretty: false });
  return createRefreshCtx({
    channel: testChannel(o),
    http: testHttp(o.fp, log),
    log,
    signal: o.signal ?? new AbortController().signal,
    config: runtimeConfig(o.config),
    now: o.now ?? (() => new Date()),
    ...(o.app ? { app: o.app } : {}),
  });
}

export function fakeApp(clientId = 'client-123.apps.googleusercontent.com', clientSecret = 'GOCSPX-test-client-secret'): AppCredentialAccess {
  return { id: '00000000-0000-4000-8000-0000000000a1', clientId, getClientSecret: async () => clientSecret };
}
