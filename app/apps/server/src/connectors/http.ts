/**
 * The one HTTP client for every connector (connectors.md §5, engine.md §11.1).
 *
 * - Every call has a hard deadline (AbortSignal); an outer signal (job deadline) is honoured too.
 * - **Retries only GET and HEAD**: at most 2, backoff 250 ms then 1 s, on transport errors and 5xx.
 *   POST, PUT, PATCH and DELETE are never retried here: the engine decides.
 * - Any 2xx is success. Non-2xx responses are returned (not thrown) so connectors map them with
 *   their error table. Transport failures throw HttpTransportError with `sent: 'no' | 'maybe'`,
 *   which connectors map to `not_sent` vs `unknown` (engine.md §9 mapping order, step 1).
 * - Outbound-address guard for user-supplied URLs (`guard: 'public'`): after DNS resolution,
 *   private, loopback, link-local, CGNAT, multicast and reserved addresses are refused, at connect
 *   time (no DNS-rebinding window).
 * - Redirects are never followed: the response is returned as it is. (Following one would let a
 *   platform answer steer a request, and its Authorization header, to another host.)
 * - Response bodies are read with a byte cap, so a hostile answer cannot fill the process's memory.
 * - **Outbound proxy** (`proxyUrl`, docs/adr/0008-outbound-proxy.md): every request leaves through
 *   the HTTP(S) proxy by a CONNECT tunnel, except one to this machine itself (loopback). There is
 *   no fallback: when the proxy cannot be used the request fails, and it is never sent directly.
 *   A failure while the tunnel is being built (the proxy is unreachable, refuses the login or the
 *   destination, or hangs up) is `sent: 'no'`: no byte of the request has left. Anything after
 *   that is classified as without a proxy. The proxy's login is never logged or put in an error.
 * - **One address may be answered inside this program** (`local`, the Sandbox's: ADR 0023 §7): no
 *   network, no proxy. Never for a URL that comes from a user. A name under `.invalid` that is not
 *   answered here fails as `sent: 'no'` without a connection: such a name never exists.
 * - Logs method, host, path (query removed), status and duration. Never headers or bodies.
 * - `fetch` is injectable for tests.
 */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici';
import type { Logger } from '../log';
import { redactString } from '../log';
import { parseProxyUrl } from './proxy-url';

/** Request body accepted by fetch (string, bytes, ReadableStream, URLSearchParams…). */
export type HttpBody = NonNullable<RequestInit['body']>;

export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Minimal fetch shape (undici's fetch, global fetch or a test double). */
export type FetchLike = (url: string, init: FetchInit) => Promise<Response>;
export interface FetchInit {
  method: HttpMethod;
  headers: Record<string, string>;
  body?: HttpBody | null;
  signal: AbortSignal;
  redirect: 'manual' | 'follow' | 'error';
  duplex?: 'half';
  /** undici dispatcher (ignored by test doubles). */
  dispatcher?: unknown;
}

export interface HttpRequest {
  method: HttpMethod;
  url: string | URL;
  query?: Record<string, string | number | boolean | undefined | null>;
  headers?: Record<string, string>;
  /** JSON body (sets content-type). */
  json?: unknown;
  /** application/x-www-form-urlencoded body (OAuth token endpoints). */
  form?: Record<string, string | undefined>;
  /** Raw body. Streams need `contentLength`. */
  body?: HttpBody;
  contentLength?: number;
  /** Hard deadline for the whole call, including GET/HEAD retries. */
  deadlineMs: number;
  /** Outer cancellation (e.g. the job's own deadline). */
  signal?: AbortSignal;
  /** Apply the outbound-address guard (URLs that come from users). */
  guard?: 'public';
  /** How to read the body. Default: JSON when the content type says so, else text. */
  parse?: 'auto' | 'json' | 'text' | 'none';
  /** Short operation label for logs, e.g. `ig.media_publish`. */
  op?: string;
  /** Largest response body to keep, in bytes (default MAX_RESPONSE_BYTES). A bigger one fails the call. */
  maxResponseBytes?: number;
}

export interface HttpResponse {
  status: number;
  /** 2xx */
  ok: boolean;
  headers: Headers;
  /** Parsed JSON body when the response was JSON (undefined otherwise or when parsing failed). */
  json: unknown;
  /** Raw text body (undefined for HEAD or parse: 'none'). */
  text: string | undefined;
  /** True when the content type said JSON but the body did not parse. */
  jsonParseError: boolean;
  durationMs: number;
  /** Parsed Retry-After (seconds or HTTP date). */
  retryAfter: Date | null;
  /** Location header (resumable session URIs, redirects). */
  location: string | null;
  attempts: number;
}

export type TransportPhase = 'guard' | 'connect' | 'send' | 'timeout' | 'aborted';

export class HttpTransportError extends Error {
  /** `no`: the request certainly never reached the server. `maybe`: it may have been processed. */
  readonly sent: 'no' | 'maybe';
  readonly phase: TransportPhase;
  readonly code: string | undefined;
  constructor(message: string, opts: { sent: 'no' | 'maybe'; phase: TransportPhase; code?: string; cause?: unknown }) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'HttpTransportError';
    this.sent = opts.sent;
    this.phase = opts.phase;
    this.code = opts.code;
  }
}

/**
 * True when no answer came back from the platform: the error is an HttpTransportError, or one is in
 * its cause chain (connectors keep it as the cause of their 'transient' ConnectorError). That is no
 * connection, DNS, the outbound proxy down or refusing, or a deadline with nothing back. Such a
 * failure says nothing about the sign-in, only about the way there (ADR 0020).
 */
export function noAnswerFromPlatform(err: unknown): boolean {
  let e: unknown = err;
  for (let i = 0; i < 5 && e; i++, e = (e as { cause?: unknown }).cause) {
    if (e instanceof HttpTransportError) return true;
  }
  return false;
}

export class OutboundAddressError extends HttpTransportError {
  constructor(host: string, address: string) {
    super(`refusing to connect to ${host}: it resolves to a non-public address (${address})`, { sent: 'no', phase: 'guard', code: 'EBLOCKED' });
    this.name = 'OutboundAddressError';
  }
}

// ------------------------------------------------------------------ outbound address guard

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  // IPv4-compatible addresses (::a.b.c.d, deprecated by RFC 4291; the WHATWG URL parser serialises
  // http://[::127.0.0.1]/ as [::7f00:1]) and IPv4-translated ones (::ffff:0:a.b.c.d): no legitimate
  // destination uses them, and they can embed loopback or metadata addresses.
  ['::', 96],
  ['::ffff:0:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32], // Teredo (embeds an obfuscated IPv4 address)
  ['2001:10::', 28], // ORCHID (deprecated)
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10], // site-local (deprecated by RFC 3879, still routed on some networks)
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

/**
 * The path as logged (connectors.md §5: method, host, path without the query string). Capability
 * segments are redacted: a signed media URL (`/m/<token>`, first-run.md §10) is a bearer capability
 * until it expires, so its token never reaches a log line or an error message.
 */
export function loggablePath(url: URL): string {
  return url.pathname.replace(/\/m\/[^/]+/g, '/m/[redacted]');
}

/** True when `address` (an IP literal) is private, loopback, link-local, reserved or multicast. */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family === 6) {
    const lower = address.toLowerCase();
    // IPv4-compatible (::a.b.c.d, any spelling): deprecated, always refused (see the ::/96 entry).
    if (/^::(\d+\.\d+\.\d+\.\d+)$/.test(lower)) return true;
    // IPv4-mapped (::ffff:a.b.c.d): check the embedded IPv4 address.
    const mapped = /^(?:0*:)*:?ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped?.[1]) return blocked.check(mapped[1], 'ipv4');
    const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
    if (hexMapped?.[1] && hexMapped[2]) {
      const hi = parseInt(hexMapped[1], 16);
      const lo = parseInt(hexMapped[2], 16);
      return blocked.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, 'ipv4');
    }
    return blocked.check(lower, 'ipv6');
  }
  return true; // not an IP: refuse
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** dns.lookup replacement used at connect time by the guarded agent. */
function guardedLookup(hostname: string, options: { all?: boolean; family?: number | string }, callback: LookupCallback): void {
  dnsLookup(hostname, { all: true, family: typeof options.family === 'number' ? options.family : 0 }, (err, addresses) => {
    if (err) return callback(err, []);
    const bad = addresses.find((a) => isBlockedAddress(a.address));
    if (bad) return callback(new OutboundAddressError(hostname, bad.address) as unknown as NodeJS.ErrnoException, []);
    if (options.all) return callback(null, addresses);
    const first = addresses[0];
    if (!first) return callback(Object.assign(new Error(`no address for ${hostname}`), { code: 'ENOTFOUND' }), []);
    callback(null, first.address, first.family);
  });
}

// ------------------------------------------------------------------ client

const GET_RETRY_BACKOFF_MS = [250, 1000] as const;

/** Platform answers are small JSON documents. 8 MB is far above any of them. */
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

function tooLarge(maxBytes: number): HttpTransportError {
  // `maybe`: the platform answered, so it may well have processed the request.
  return new HttpTransportError(`response body larger than ${maxBytes} bytes`, { sent: 'maybe', phase: 'send', code: 'ERESPONSE_TOO_LARGE' });
}

/** Reads a response body as text, stopping (and failing) once it passes `maxBytes`. */
async function readBodyCapped(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw tooLarge(maxBytes);
  }
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge(maxBytes);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
const NOT_SENT_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_FAIL',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT',
  'EBLOCKED',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
]);

/** An address of this machine itself: never sent through the proxy (the proxy could not reach it, and it is nobody's platform). */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const family = isIP(host);
  if (family === 4) return host.startsWith('127.');
  if (family === 6) return host === '::1' || /^::ffff:(?:127\.|7f)/.test(host);
  return false;
}

/** A name that can never exist (`.invalid`, RFC 6761): the Sandbox's address in a program that does not run it. */
function isImpossibleHost(hostname: string): boolean {
  const host = hostname.replace(/\.$/, '').toLowerCase();
  return host === 'invalid' || host.endsWith('.invalid');
}

/** Socket codes of a proxy that cannot be reached: through a proxy this process never connects to the platform itself. */
const PROXY_UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_FAIL',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function proxyError(message: string, code: string, cause: unknown): HttpTransportError {
  return new HttpTransportError(message, { sent: 'no', phase: 'connect', code, cause });
}

/**
 * A failure of the proxy's own leg, told from the error alone; nothing of the request has left in
 * any of these. undici reports a tunnel the proxy would not open as an aborted request whose
 * message starts "Proxy response (407) !== 200", a proxy that hangs up while the tunnel is being
 * built as UND_ERR_PRX_CONN, and a failed TLS connection to an https proxy as UND_ERR_PRX_TLS.
 * test/unit/http-proxy.test.ts pins these to the pinned undici version.
 */
function proxyFailure(err: unknown): HttpTransportError | undefined {
  let e: unknown = err;
  for (let i = 0; i < 5 && e; i++, e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    const message = (e as { message?: unknown }).message;
    if (code === 'UND_ERR_ABORTED' && typeof message === 'string') {
      const refused = /^Proxy response \((\d{3})\) !== 200/.exec(message);
      if (refused?.[1]) {
        const status = Number(refused[1]);
        return status === 407
          ? proxyError('the proxy refused the user name or password (407)', 'EPROXY_AUTH', err)
          : proxyError(`the proxy would not open a connection to the destination (${status})`, 'EPROXY_REFUSED', err);
      }
    }
    if (code === 'UND_ERR_PRX_TLS') return proxyError('the secure connection to the proxy failed', 'EPROXY_TLS', err);
    if (code === 'UND_ERR_PRX_CONN') return proxyError('the proxy closed the connection while opening the tunnel', 'EPROXY_CONNECT', err);
    if (typeof code === 'string' && PROXY_UNREACHABLE_CODES.has(code)) return proxyError(`the proxy could not be reached (${code})`, 'EPROXY_UNREACHABLE', err);
  }
  return undefined;
}

function errorCode(err: unknown): string | undefined {
  let e: unknown = err;
  for (let i = 0; i < 5 && e; i++) {
    if (e instanceof OutboundAddressError) return 'EBLOCKED';
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

function findGuardError(err: unknown): OutboundAddressError | undefined {
  let e: unknown = err;
  for (let i = 0; i < 5 && e; i++) {
    if (e instanceof OutboundAddressError) return e;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

export function parseRetryAfter(value: string | null, now: Date): Date | null {
  if (!value) return null;
  const secs = Number(value.trim());
  if (Number.isFinite(secs) && secs >= 0) return new Date(now.getTime() + secs * 1000);
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t);
}

/** `Range: bytes=0-1234` (YouTube resumable 308) → last received byte, or null. */
export function parseRangeEnd(range: string | null): number | null {
  if (!range) return null;
  const m = /bytes=(\d+)-(\d+)/.exec(range);
  return m?.[2] ? Number(m[2]) : null;
}

/** Redacted, byte-capped excerpt of a response body for `attempt.response_excerpt` (≤ 2 KB). */
export function responseExcerpt(res: Pick<HttpResponse, 'text'>, maxBytes = 2048): string | undefined {
  if (res.text === undefined || res.text === '') return undefined;
  // Only the start can end up in the excerpt: mask that, not megabytes of body.
  const redacted = redactString(res.text.slice(0, maxBytes * 4));
  const buf = Buffer.from(redacted, 'utf8');
  if (buf.length <= maxBytes) return redacted;
  // cut on a character boundary and leave room for the marker
  let cut = buf.subarray(0, maxBytes - 3).toString('utf8');
  if (cut.endsWith('�')) cut = cut.slice(0, -1);
  return cut + '...';
}

/** An address this program answers itself, in place of a platform on the network. */
export interface LocalAddress {
  /** `http://host`, compared exactly. */
  origin: string;
  fetch: FetchLike;
}

export interface HttpClientOptions {
  /** Injected fetch (tests). Default: undici fetch. */
  fetch?: FetchLike;
  /** The Sandbox's address and this program's copy of it (connectors/sandbox/platform.ts, `sandboxAddress`). */
  local?: LocalAddress;
  log?: Logger;
  now?: () => Date;
  /** Override sleeping between GET retries (tests). */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Send every request through this HTTP(S) proxy, except one to this machine itself (OUTBOUND_PROXY_URL).
   * The address holds the proxy's login: it is handed to the connection code and nowhere else.
   * Ignored when `fetch` is injected (a test double makes no connection).
   */
  proxyUrl?: string;
}

export class HttpClient {
  readonly #fetch: FetchLike;
  readonly #log: Logger | undefined;
  readonly #now: () => Date;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #platformAgent: Agent | undefined;
  readonly #guardedAgent: Agent | undefined;
  readonly #proxyAgent: ProxyAgent | undefined;
  readonly #proxyLabel: string | null;
  readonly #local: LocalAddress | undefined;
  /** This client opens connections (no `fetch` was injected). */
  readonly #connects: boolean;

  constructor(opts: HttpClientOptions = {}) {
    this.#local = opts.local;
    this.#connects = opts.fetch === undefined;
    this.#log = opts.log;
    this.#now = opts.now ?? (() => new Date());
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    const proxy = opts.proxyUrl === undefined ? null : parseProxyUrl(opts.proxyUrl);
    this.#proxyLabel = proxy?.label ?? null;
    if (opts.fetch) {
      this.#fetch = opts.fetch;
    } else {
      this.#platformAgent = new Agent({ connect: { timeout: 10_000 } });
      this.#guardedAgent = new Agent({ connect: { timeout: 10_000, lookup: guardedLookup } });
      // proxyTunnel: a CONNECT tunnel for every destination (platform hosts are all https, which
      // tunnels anyway), so the proxy never sees a request in the clear. Certificates of the
      // platform and of an https proxy are checked as usual.
      if (proxy) this.#proxyAgent = new ProxyAgent({ uri: proxy.href, proxyTunnel: true, connectTimeout: 10_000 });
      this.#fetch = undiciFetch as unknown as FetchLike;
    }
  }

  /** `host:port` of the proxy, without its login, or null when requests go out directly. */
  get proxyLabel(): string | null {
    return this.#proxyLabel;
  }

  /** Closes pooled connections (main.ts shutdown). */
  async close(): Promise<void> {
    await Promise.allSettled([this.#platformAgent?.close(), this.#guardedAgent?.close(), this.#proxyAgent?.close()]);
  }

  async request(req: HttpRequest): Promise<HttpResponse> {
    const url = new URL(req.url);
    if (req.query) for (const [k, v] of Object.entries(req.query)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    if (req.guard === 'public') {
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new HttpTransportError(`unsupported protocol ${url.protocol}`, { sent: 'no', phase: 'guard' });
      const host = url.hostname.replace(/^\[|\]$/g, '');
      if (isIP(host) && isBlockedAddress(host)) throw new OutboundAddressError(host, host);
      if (host === 'localhost' || host.endsWith('.localhost')) throw new OutboundAddressError(host, 'loopback');
    }
    // The one address answered here. A URL that came from a user (guard) never is.
    const local = this.#local !== undefined && req.guard === undefined && url.origin === this.#local.origin ? this.#local : undefined;
    if (!local && this.#connects && isImpossibleHost(url.hostname)) {
      throw new HttpTransportError(`${url.hostname} is not an address: nothing was sent`, { sent: 'no', phase: 'connect', code: 'ENOTFOUND' });
    }

    const headers: Record<string, string> = { 'user-agent': 'CloudClipp/0.1', ...(req.headers ?? {}) };
    let body: HttpBody | undefined;
    if (req.json !== undefined) {
      body = JSON.stringify(req.json);
      headers['content-type'] ??= 'application/json; charset=utf-8';
    } else if (req.form) {
      const form = new URLSearchParams();
      for (const [k, v] of Object.entries(req.form)) if (v !== undefined) form.set(k, v);
      body = form.toString();
      headers['content-type'] ??= 'application/x-www-form-urlencoded';
    } else if (req.body !== undefined) {
      body = req.body;
    }
    if (req.contentLength !== undefined) headers['content-length'] = String(req.contentLength);
    const streaming = body instanceof ReadableStream;

    const retryable = req.method === 'GET' || req.method === 'HEAD';
    const maxAttempts = retryable ? 1 + GET_RETRY_BACKOFF_MS.length : 1;
    const started = Date.now();
    const deadlineAt = started + req.deadlineMs;
    // Through the proxy unless the destination is this machine. With a proxy set there is no other way out.
    const viaProxy = !local && this.#proxyAgent !== undefined && !isLoopbackHost(url.hostname);
    const logBase = { op: req.op, method: req.method, host: url.host, path: loggablePath(url), ...(viaProxy ? { proxy: true } : {}), ...(local ? { local: true } : {}) };

    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) break;
      const timeout = AbortSignal.timeout(remaining);
      const signal = req.signal ? AbortSignal.any([timeout, req.signal]) : timeout;
      const t0 = Date.now();
      try {
        const init: FetchInit = {
          method: req.method,
          headers,
          body: body ?? null,
          signal,
          redirect: 'manual',
          ...(streaming ? { duplex: 'half' as const } : {}),
        };
        // The address guard (guard: 'public') resolves names itself at connect time, which a proxy
        // makes impossible: the proxy resolves them, outside this machine's network. What stays is
        // the check above for literal private addresses and local names, which runs for every
        // request, and each connector's rule that a platform answer's address is the platform's own.
        const agent = local ? undefined : viaProxy ? this.#proxyAgent : req.guard === 'public' ? this.#guardedAgent : this.#platformAgent;
        if (agent) init.dispatcher = agent;
        const res = await (local?.fetch ?? this.#fetch)(url.toString(), init);
        let text: string | undefined;
        if (req.method === 'HEAD' || req.parse === 'none') {
          // Not wanted: drop it, so the connection is freed and nothing is buffered.
          await res.body?.cancel().catch(() => undefined);
        } else {
          text = await readBodyCapped(res, req.maxResponseBytes ?? MAX_RESPONSE_BYTES);
        }
        const contentType = res.headers.get('content-type') ?? '';
        let json: unknown;
        let jsonParseError = false;
        if (text !== undefined && text !== '' && (req.parse === 'json' || ((req.parse ?? 'auto') === 'auto' && /[/+]json\b/i.test(contentType)))) {
          try {
            json = JSON.parse(text) as unknown;
          } catch {
            jsonParseError = true;
          }
        }
        const durationMs = Date.now() - t0;
        const out: HttpResponse = {
          status: res.status,
          ok: res.status >= 200 && res.status < 300,
          headers: res.headers,
          json,
          text,
          jsonParseError,
          durationMs,
          retryAfter: parseRetryAfter(res.headers.get('retry-after'), this.#now()),
          location: res.headers.get('location'),
          attempts: attempt,
        };
        this.#log?.debug({ ...logBase, status: res.status, durationMs, attempt }, 'http');
        if (retryable && res.status >= 500 && attempt < maxAttempts && deadlineAt - Date.now() > (GET_RETRY_BACKOFF_MS[attempt - 1] ?? 0)) {
          await this.#sleep(GET_RETRY_BACKOFF_MS[attempt - 1] ?? 1000);
          continue;
        }
        return out;
      } catch (err) {
        const durationMs = Date.now() - t0;
        const transport = this.#classify(err, timeout, req.signal, viaProxy);
        this.#log?.debug({ ...logBase, error: transport.code ?? transport.phase, sent: transport.sent, durationMs, attempt }, 'http failed');
        lastError = transport;
        const canRetry =
          retryable &&
          attempt < maxAttempts &&
          transport.phase !== 'guard' &&
          transport.phase !== 'aborted' &&
          // An answer over the size cap would be just as big the second time.
          transport.code !== 'ERESPONSE_TOO_LARGE' &&
          deadlineAt - Date.now() > (GET_RETRY_BACKOFF_MS[attempt - 1] ?? 0);
        if (canRetry) {
          await this.#sleep(GET_RETRY_BACKOFF_MS[attempt - 1] ?? 1000);
          continue;
        }
        throw transport;
      }
    }
    throw lastError instanceof HttpTransportError
      ? lastError
      : new HttpTransportError(`${req.method} ${url.host}${loggablePath(url)} ran out of time`, { sent: 'no', phase: 'timeout' });
  }

  #classify(err: unknown, timeout: AbortSignal, outer: AbortSignal | undefined, viaProxy: boolean): HttpTransportError {
    if (err instanceof HttpTransportError) return err;
    const guard = findGuardError(err);
    if (guard) return guard;
    if (outer?.aborted) return new HttpTransportError('request aborted', { sent: 'maybe', phase: 'aborted', cause: err });
    if (timeout.aborted) return new HttpTransportError('request deadline exceeded', { sent: 'maybe', phase: 'timeout', code: 'ETIMEDOUT', cause: err });
    if (viaProxy) {
      const proxy = proxyFailure(err);
      if (proxy) return proxy;
    }
    const code = errorCode(err);
    if (code && NOT_SENT_CODES.has(code)) return new HttpTransportError(`could not connect (${code})`, { sent: 'no', phase: 'connect', code, cause: err });
    return new HttpTransportError(`connection failed${code ? ` (${code})` : ''}`, { sent: 'maybe', phase: 'send', ...(code ? { code } : {}), cause: err });
  }

  get(url: string | URL, opts: Omit<HttpRequest, 'method' | 'url'>): Promise<HttpResponse> {
    return this.request({ ...opts, method: 'GET', url });
  }
  head(url: string | URL, opts: Omit<HttpRequest, 'method' | 'url'>): Promise<HttpResponse> {
    return this.request({ ...opts, method: 'HEAD', url });
  }
  post(url: string | URL, opts: Omit<HttpRequest, 'method' | 'url'>): Promise<HttpResponse> {
    return this.request({ ...opts, method: 'POST', url });
  }
  put(url: string | URL, opts: Omit<HttpRequest, 'method' | 'url'>): Promise<HttpResponse> {
    return this.request({ ...opts, method: 'PUT', url });
  }

  /**
   * Uploads one chunk of a resumable upload: `Content-Range: bytes start-end/total` with the bytes
   * of `data` (end = start + data.length - 1). Never retried.
   */
  uploadChunk(opts: {
    url: string;
    method?: 'PUT' | 'POST';
    data: Uint8Array;
    start: number;
    total: number;
    contentType?: string;
    headers?: Record<string, string>;
    deadlineMs: number;
    signal?: AbortSignal;
    op?: string;
  }): Promise<HttpResponse> {
    const end = opts.start + opts.data.length - 1;
    return this.request({
      method: opts.method ?? 'PUT',
      url: opts.url,
      headers: {
        ...(opts.headers ?? {}),
        'content-type': opts.contentType ?? 'application/octet-stream',
        'content-range': `bytes ${opts.start}-${end}/${opts.total}`,
      },
      body: opts.data as HttpBody,
      contentLength: opts.data.length,
      deadlineMs: opts.deadlineMs,
      ...(opts.signal ? { signal: opts.signal } : {}),
      op: opts.op ?? 'upload.chunk',
    });
  }

  /** Streams a whole body (e.g. a file) with a known length. Never retried. */
  uploadStream(opts: {
    url: string;
    method?: 'PUT' | 'POST';
    stream: ReadableStream<Uint8Array>;
    length: number;
    contentType?: string;
    headers?: Record<string, string>;
    deadlineMs: number;
    signal?: AbortSignal;
    op?: string;
  }): Promise<HttpResponse> {
    return this.request({
      method: opts.method ?? 'PUT',
      url: opts.url,
      headers: { ...(opts.headers ?? {}), 'content-type': opts.contentType ?? 'application/octet-stream' },
      body: opts.stream as HttpBody,
      contentLength: opts.length,
      deadlineMs: opts.deadlineMs,
      ...(opts.signal ? { signal: opts.signal } : {}),
      op: opts.op ?? 'upload.stream',
    });
  }

  /** Resumable-upload status probe: `PUT` with `Content-Length: 0` and `Content-Range: bytes * /total`. */
  uploadStatus(opts: { url: string; total: number; headers?: Record<string, string>; deadlineMs: number; signal?: AbortSignal }): Promise<HttpResponse> {
    return this.request({
      method: 'PUT',
      url: opts.url,
      headers: { ...(opts.headers ?? {}), 'content-range': `bytes */${opts.total}` },
      body: '',
      contentLength: 0,
      deadlineMs: opts.deadlineMs,
      ...(opts.signal ? { signal: opts.signal } : {}),
      op: 'upload.status',
    });
  }
}
