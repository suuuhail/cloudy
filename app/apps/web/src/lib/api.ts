/**
 * Typed API client (ui.md §4), built on the endpoint table and zod schemas in @cloudclipp/shared.
 *
 *   const me = await api.getMe();
 *   const list = await api.listDeliveries({ query: { from, to, state: ['scheduled'] } });
 *   await api.deliveryAction({ params: { id }, body: { action: 'cancel' } });
 *
 * - Every failure becomes an `ApiError` carrying RFC 9457 problem details (`title`, `detail`,
 *   `errors[]`), including network failures (status 0) and non-problem responses.
 * - Every call has a timeout (default 30 s), so no promise stays pending forever.
 * - Responses are validated against the endpoint's response schema.
 * - Cookies are same-origin (Vite proxies /api in dev; the server serves the app in `npm start`).
 */
import {
  buildPath,
  endpoints,
  MEDIA_UPLOAD_FIELD,
  mediaAssetResponseSchema,
  PROBLEM_CONTENT_TYPE,
  problemDetailsSchema,
  INVITE_HEADER,
  SETUP_KEY_HEADER,
  TIMEZONE_HEADER,
  type EndpointName,
  type Endpoints,
  type MediaAssetResponse,
  type ProblemDetails,
  type ProblemFieldError,
  type SignInBody,
  type SignUpBody,
} from '@cloudclipp/shared';
import type { z } from 'zod';
import { forgetGuestDemo, rememberGuestDemo } from './guest';

export const DEFAULT_TIMEOUT_MS = 30_000;

export class ApiError extends Error {
  readonly status: number;
  readonly problem: ProblemDetails;

  constructor(problem: ProblemDetails) {
    super(problem.detail ? `${problem.title}: ${problem.detail}` : problem.title);
    this.name = 'ApiError';
    this.status = problem.status;
    this.problem = problem;
  }

  get title(): string {
    return this.problem.title;
  }
  get detail(): string | undefined {
    return this.problem.detail;
  }
  get code(): string | undefined {
    return this.problem.code;
  }
  get fieldErrors(): ProblemFieldError[] {
    return this.problem.errors ?? [];
  }
  /** Field problems keyed by dotted path, for forms. */
  fieldError(path: string): string | undefined {
    return this.fieldErrors.find((e) => e.path === path)?.message;
  }
}

/** Turns any failed fetch outcome into problem details. */
export async function toApiError(res: Response): Promise<ApiError> {
  const text = await res.text().catch(() => '');
  const contentType = res.headers.get('content-type') ?? '';
  if (text && (contentType.includes(PROBLEM_CONTENT_TYPE) || contentType.includes('json'))) {
    try {
      const raw: unknown = JSON.parse(text);
      const parsed = problemDetailsSchema.safeParse(raw);
      if (parsed.success) return new ApiError(parsed.data);
      // Better Auth answers { code, message }.
      const o = raw as { message?: unknown; code?: unknown };
      if (typeof o.message === 'string') {
        return new ApiError({
          type: 'about:blank',
          title: res.statusText || 'Request failed',
          status: res.status,
          detail: o.message,
          ...(typeof o.code === 'string' ? { code: o.code } : {}),
        });
      }
    } catch {
      // fall through
    }
  }
  return new ApiError({
    type: 'about:blank',
    title: res.statusText || 'Request failed',
    status: res.status,
    ...(text ? { detail: text.slice(0, 300) } : {}),
  });
}

function networkError(err: unknown): ApiError {
  const timeout = err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError');
  return new ApiError({
    type: 'about:blank',
    title: timeout ? 'Request timed out' : 'Network error',
    status: 0,
    detail: timeout ? 'The server took too long to answer.' : 'Could not reach the CloudClipp server.',
    code: timeout ? 'timeout' : 'network',
  });
}

// ------------------------------------------------------------------ typing from the endpoint table

type Def<N extends EndpointName> = Endpoints[N];

type ExtractParams<P extends string> = P extends `${string}:${infer Param}/${infer Rest}`
  ? Param | ExtractParams<`/${Rest}`>
  : P extends `${string}:${infer Param}`
    ? Param
    : never;

type ParamsPart<N extends EndpointName> = [ExtractParams<Def<N>['path']>] extends [never]
  ? { params?: undefined }
  : { params: Record<ExtractParams<Def<N>['path']>, string> };

type BodyPart<N extends EndpointName> = Def<N> extends { body: infer B extends z.ZodType } ? { body: z.input<B> } : { body?: undefined };

type QueryPart<N extends EndpointName> = Def<N> extends { query: infer Q extends z.ZodType } ? { query?: Partial<z.input<Q>> } : { query?: undefined };

export type CallOptions<N extends EndpointName> = ParamsPart<N> &
  BodyPart<N> &
  QueryPart<N> & {
    signal?: AbortSignal;
    timeoutMs?: number;
  };

export type ResponseOf<N extends EndpointName> = Def<N>['response'] extends z.ZodType ? z.output<Def<N>['response']> : undefined;

type OptionalIfEmpty<N extends EndpointName> = {} extends CallOptions<N> ? [opts?: CallOptions<N>] : [opts: CallOptions<N>];

function queryString(query: Record<string, unknown> | undefined): string {
  if (!query) return '';
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      if (v.length) qs.set(k, v.map(String).join(','));
    } else if (v instanceof Date) qs.set(k, v.toISOString());
    else qs.set(k, String(v));
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const t = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, t]) : t;
}

/** Calls one endpoint from the table. */
export async function apiCall<N extends EndpointName>(name: N, ...args: OptionalIfEmpty<N>): Promise<ResponseOf<N>> {
  const def = endpoints[name] as Def<N> & { body?: z.ZodType; query?: z.ZodType; response: z.ZodType | null };
  const opts = (args[0] ?? {}) as { params?: Record<string, string>; body?: unknown; query?: Record<string, unknown>; signal?: AbortSignal; timeoutMs?: number };
  const url = buildPath(def.path, opts.params) + queryString(opts.query);
  const headers: Record<string, string> = { accept: 'application/json' };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await fetch(url, {
      method: def.method,
      headers,
      ...(body !== undefined ? { body } : {}),
      credentials: 'same-origin',
      signal: withTimeout(opts.signal, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (err) {
    if (opts.signal?.aborted) throw err; // the caller cancelled (e.g. TanStack Query): keep AbortError
    throw networkError(err);
  }
  if (!res.ok) throw await toApiError(res);
  if (def.response === null || res.status === 204) return undefined as ResponseOf<N>;
  const json: unknown = await res.json().catch(() => undefined);
  const parsed = def.response.safeParse(json);
  if (!parsed.success) {
    throw new ApiError({
      type: 'about:blank',
      title: 'Unexpected response',
      status: res.status,
      detail: `The server's ${name} response did not match the expected shape.`,
      code: 'response_shape',
    });
  }
  return parsed.data as ResponseOf<N>;
}

type Api = { [N in EndpointName]: (...args: OptionalIfEmpty<N>) => Promise<ResponseOf<N>> };

/** `api.getMe()`, `api.createPiece({ body })`, … one function per endpoint. */
export const api: Api = Object.fromEntries(
  (Object.keys(endpoints) as EndpointName[]).map((name) => [name, (...args: unknown[]) => (apiCall as (n: EndpointName, ...a: unknown[]) => Promise<unknown>)(name, ...args)]),
) as Api;

// ------------------------------------------------------------------ non-table endpoints

/** POST /api/media (multipart) with upload progress. */
export function uploadMedia(file: File, opts: { onProgress?: (fraction: number) => void; signal?: AbortSignal } = {}): Promise<MediaAssetResponse> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/media');
    xhr.withCredentials = true;
    xhr.responseType = 'text';
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) opts.onProgress?.(e.loaded / e.total);
    };
    xhr.onerror = () => reject(networkError(new Error('network')));
    xhr.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'));
    xhr.onload = async () => {
      const res = new Response(xhr.responseText, { status: xhr.status, headers: { 'content-type': xhr.getResponseHeader('content-type') ?? '' } });
      if (!res.ok) return reject(await toApiError(res));
      const parsed = mediaAssetResponseSchema.safeParse(JSON.parse(xhr.responseText || 'null'));
      if (parsed.success) resolve(parsed.data);
      else reject(new ApiError({ type: 'about:blank', title: 'Unexpected response', status: xhr.status, code: 'response_shape' }));
    };
    opts.signal?.addEventListener('abort', () => xhr.abort());
    const form = new FormData();
    form.append(MEDIA_UPLOAD_FIELD, file, file.name);
    xhr.send(form);
  });
}

/** Better Auth endpoints (POST /api/auth/*). */
async function authPost(path: string, body: unknown, extraHeaders: Record<string, string> = {}): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`/api/auth/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...extraHeaders },
      body: JSON.stringify(body),
      credentials: 'same-origin',
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
  } catch (err) {
    throw networkError(err);
  }
  if (!res.ok) throw await toApiError(res);
  return res.json().catch(() => undefined);
}

export const authApi = {
  /**
   * Creates an account and sends the browser time zone for the new workspace. The first account
   * (the owner) needs the setup key on a hosted install; every later one an invite code (ADR 0009).
   */
  async signUp(body: Omit<SignUpBody, 'timezone'>, keys: { setupKey?: string; invite?: string } = {}): Promise<void> {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    await authPost(
      'sign-up/email',
      { ...body, timezone },
      { [TIMEZONE_HEADER]: timezone, ...(keys.setupKey ? { [SETUP_KEY_HEADER]: keys.setupKey } : {}), ...(keys.invite ? { [INVITE_HEADER]: keys.invite } : {}) },
    );
    forgetGuestDemo();
  },
  async signIn(body: SignInBody): Promise<void> {
    await authPost('sign-in/email', body);
    forgetGuestDemo();
  },
  /** "Try it as a guest" (ADR 0023): no account, a day long. Goes on with this browser's demo if it still runs. */
  async startGuestDemo(): Promise<void> {
    await authPost('sign-in/anonymous', {}, { [TIMEZONE_HEADER]: Intl.DateTimeFormat().resolvedOptions().timeZone });
    rememberGuestDemo();
  },
  /** For a guest, this ends the demo for good. */
  async signOut(): Promise<void> {
    await authPost('sign-out', {});
    forgetGuestDemo();
  },
};
