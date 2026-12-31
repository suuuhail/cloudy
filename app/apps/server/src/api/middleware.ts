import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { API_KEY_WRITES_PER_MINUTE, GUEST_MESSAGES, GUEST_WRITES_PER_MINUTE, RAW_ENDPOINTS, endpoints, type ApiKeyScope } from '@cloudclipp/shared';
import { findApiKey } from '../auth/api-keys';
import { demoIsRunning } from '../auth/guests';
import { userAccess } from '../auth/users';
import { ensureUserWorkspace, findMembership } from '../auth/workspace';
import { ProblemError, problemResponse, problems } from './problem';
import type { AppDeps, AppEnv } from './types';

/** Request id (x-request-id), request-scoped logger and an access log line. */
export function requestContext(deps: Pick<AppDeps, 'log'>): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const incoming = c.req.header('x-request-id');
    const requestId = incoming && /^[A-Za-z0-9_-]{8,64}$/.test(incoming) ? incoming : randomUUID();
    const log = deps.log.child({ request_id: requestId });
    c.set('requestId', requestId);
    c.set('log', log);
    const started = performance.now();
    await next();
    c.header('x-request-id', requestId);
    const url = new URL(c.req.url);
    log.info({ method: c.req.method, path: loggablePath(url.pathname), status: c.res.status, durationMs: Math.round(performance.now() - started) }, 'request');
  };
}

/** A signed media link is a secret while it lasts: the access log keeps only that it was one. */
export function loggablePath(pathname: string): string {
  if (pathname.startsWith('/m/')) return '/m/[redacted]';
  // Anyone can ask for a path of any length; the log keeps the start of it.
  return pathname.length > MAX_LOGGED_PATH ? `${pathname.slice(0, MAX_LOGGED_PATH)}…` : pathname;
}

const MAX_LOGGED_PATH = 512;

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * /api paths another website's page may legitimately send the browser to: the platform's redirect
 * back after a sign-in (it carries a single-use state bound to the owner's session), and the two
 * public health answers.
 */
const CROSS_SITE_ENTRY = [/^\/api\/connect\/[a-z0-9_-]+\/callback$/, /^\/api\/health$/, /^\/api\/healthz$/];

/**
 * Two rules for /api (first-run.md §11):
 *
 * 1. Mutating routes must come from the app's own origin: `Origin` must equal the origin of
 *    APP_URL. Requests without an Origin header are refused too.
 * 2. No request of any method may come from another website. Browsers say where a request comes
 *    from in `Sec-Fetch-Site`; `cross-site` and `same-site` (another site under the same domain)
 *    are refused. This closes what rule 1 leaves open: a GET carries the session cookie on a
 *    top-level navigation, so without it another page could send the owner's browser to a GET with
 *    side effects (starting a platform sign-in, running the health checks). A request without the
 *    header (an old browser, a script, an uptime monitor) is judged by rule 1 and the session alone.
 *
 * Neither rule applies to a program that sends an API key and no cookie to an endpoint that needs
 * a session (ADR 0011): a browser never adds an Authorization header by itself, so another website
 * cannot borrow a key the way it could borrow a session cookie. The public paths (sign-in,
 * sign-up, password reset, health) keep both rules whatever the headers. A request with a key and
 * a cookie is judged as a browser's, and the key check then refuses it.
 */
export function originCheck(deps: Pick<AppDeps, 'config'>): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (isKeyRequest(c) && !isPublicApiPath(c.req.path)) {
      await next();
      return;
    }
    const fetchSite = c.req.header('sec-fetch-site');
    if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none' && !CROSS_SITE_ENTRY.some((p) => p.test(c.req.path))) {
      throw problems.forbidden(`Request from another website refused. Open CloudClipp at ${deps.config.appOrigin}.`, { code: 'cross_site' });
    }
    if (MUTATING.has(c.req.method)) {
      const origin = c.req.header('origin');
      if (origin !== deps.config.appOrigin) {
        throw problems.forbidden(`Cross-origin request refused. Open CloudClipp at ${deps.config.appOrigin}.`, { code: 'bad_origin' });
      }
    }
    await next();
  };
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Hostname of a Host header value (lower case, port removed; IPv6 literals keep their brackets). */
function hostnameOf(host: string): string {
  const h = host.trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 0 ? h.slice(0, end + 1) : h;
  }
  const colon = h.indexOf(':');
  return colon >= 0 ? h.slice(0, colon) : h;
}

/**
 * PORT serves the app and API to the owner's own browser only (first-run.md §4: never tunnel it).
 * A Host header other than a loopback name or APP_URL's host means a DNS-rebinding page (or a
 * misrouted tunnel): refuse it before anything else runs. The media listener on MEDIA_PORT is a
 * separate app and is not affected.
 */
export function hostCheck(deps: Pick<AppDeps, 'config'>): MiddlewareHandler<AppEnv> {
  const allowed = new Set([...LOOPBACK_HOSTS, new URL(deps.config.APP_URL).hostname.toLowerCase()]);
  return async (c, next) => {
    const host = c.req.header('host') ?? new URL(c.req.url).host;
    if (!allowed.has(hostnameOf(host))) {
      return c.body(JSON.stringify({ type: 'about:blank', title: 'Misdirected request', status: 421, detail: `Open CloudClipp at ${deps.config.appOrigin}.` }), 421, {
        'content-type': 'application/problem+json',
      });
    }
    await next();
    return undefined;
  };
}

/** Constant-time comparison of a presented key with the expected one. */
export function keyMatches(presented: string | undefined, expected: string): boolean {
  if (!presented) return false;
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The Better Auth endpoints M1 uses (first-run.md §8: sign up, sign in, sign out, session), and
 * the start of a guest demo, which answers 404 itself while guest login is off (./guest-auth.ts).
 */
export const AUTH_ROUTES: ReadonlySet<string> = new Set([
  'POST /api/auth/sign-up/email',
  'POST /api/auth/sign-in/email',
  'POST /api/auth/sign-in/anonymous',
  'POST /api/auth/sign-out',
  'GET /api/auth/get-session',
]);

/** Redirect-target parameters Better Auth accepts on some endpoints. */
const REDIRECT_PARAMS = ['callbackURL', 'redirectTo', 'errorCallbackURL', 'newUserCallbackURL'] as const;

/**
 * Only the allow-listed Better Auth routes are reachable (404 for the rest), and none of them may be
 * given a redirect target outside APP_URL's origin (query string or JSON body): no open redirect.
 */
export function authAllowList(deps: Pick<AppDeps, 'config'>): MiddlewareHandler<AppEnv> {
  const sameOrigin = (v: unknown): boolean => {
    if (typeof v !== 'string' || v === '') return true;
    try {
      return new URL(v, deps.config.appOrigin).origin === deps.config.appOrigin;
    } catch {
      return false;
    }
  };
  return async (c, next) => {
    if (!AUTH_ROUTES.has(`${c.req.method} ${c.req.path}`)) throw problems.notFound('Endpoint');
    const url = new URL(c.req.url);
    let targets: unknown[] = REDIRECT_PARAMS.map((p) => url.searchParams.get(p));
    if (c.req.method === 'POST' && /json/i.test(c.req.header('content-type') ?? '')) {
      const body = (await c.req.raw
        .clone()
        .json()
        .catch(() => null)) as Record<string, unknown> | null;
      if (body && typeof body === 'object') targets = targets.concat(REDIRECT_PARAMS.map((p) => body[p]));
    }
    if (!targets.every(sameOrigin)) {
      throw problems.badRequest('Redirect targets must stay on this app.', { code: 'bad_redirect' });
    }
    await next();
  };
}

/** Paths under /api that need no session. */
export const PUBLIC_API_PATHS: readonly (string | RegExp)[] = ['/api/health', '/api/healthz', '/api/install', '/api/password-reset', /^\/api\/auth(\/|$)/];

export function isPublicApiPath(path: string): boolean {
  return PUBLIC_API_PATHS.some((p) => (typeof p === 'string' ? p === path : p.test(path)));
}

/**
 * Resolves the Better Auth session and the user's own workspace; sets `user`, `sessionId`,
 * `workspaceId`, `role`, `isOwner` and `guest`. 401 problem when not signed in, or when the owner has
 * disabled the user (their sessions are ended when that happens; this covers one still in use).
 *
 * A guest whose demo has ended gets 401 `guest_demo_ended`, whatever the session says (ADR 0023 §4).
 * The session is left for the publisher to delete with the guest, so every request of an open page
 * gets this answer, not only the first.
 */
export function requireSession(deps: Pick<AppDeps, 'auth' | 'dbs' | 'config'>): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const session = await deps.auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) throw problems.unauthorized();
    const { user } = session;
    const access = await userAccess(deps.dbs.app, user.id);
    // Deleted a moment ago, after the session was read.
    if (!access.exists) throw problems.unauthorized();
    if (access.disabled) {
      await deps.dbs.app.deleteFrom('session').where('userId', '=', user.id).execute();
      throw problems.unauthorized();
    }
    const { guest } = access;
    if (guest && (!demoIsRunning(deps.config, guest) || guest.endsAt === null)) {
      throw new ProblemError(401, 'Guest demo ended', { detail: GUEST_MESSAGES.ended, code: 'guest_demo_ended' });
    }
    let membership = await findMembership(deps.dbs.app, user.id);
    // Fallback for a failed after-signup bootstrap.
    membership ??= await ensureUserWorkspace(deps.dbs.app, { id: user.id, name: user.name }, 'UTC', { defaultStorageLimitMb: deps.config.USER_STORAGE_LIMIT_MB });
    c.set('user', { id: user.id, email: user.email, name: user.name, image: user.image ?? null });
    c.set('sessionId', session.session.id);
    c.set('workspaceId', membership.workspaceId);
    c.set('role', membership.role);
    c.set('isOwner', access.isOwner);
    c.set('apiKey', null);
    c.set('guest', guest?.endsAt ? { endsAt: guest.endsAt } : null);
    await next();
  };
}

/** A request with an Authorization header and no cookie: a program using an API key (ADR 0011). */
export function isKeyRequest(c: Context<AppEnv>): boolean {
  return c.req.header('authorization') !== undefined && c.req.header('cookie') === undefined;
}

/** The key in `Authorization: Bearer <key>`, or null when the header has another form. */
function bearerKey(header: string): string | null {
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return m?.[1] ?? null;
}

interface ApiRoute {
  method: string;
  pattern: RegExp;
  params: number;
  keyScope: ApiKeyScope | undefined;
  guest: boolean;
}

/** `/api/media/:id` → a pattern matching exactly one segment for each `:param`. */
function pathPattern(path: string): RegExp {
  const parts = path.split('/').map((seg) => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  return new RegExp(`^${parts.join('/')}$`);
}

/**
 * The shared endpoint table, with who may use what: API keys (`keyScope`) and guests (`guest`).
 * Fixed paths come before those with a `:param`, so `/api/things/settings` is judged by its own
 * entry and never by that of `/api/things/:id`.
 */
const API_ROUTES: readonly ApiRoute[] = [...Object.values(endpoints), ...Object.values(RAW_ENDPOINTS)]
  .map((e) => ({
    method: e.method,
    pattern: pathPattern(e.path),
    params: e.path.split('/').filter((seg) => seg.startsWith(':')).length,
    keyScope: 'keyScope' in e ? e.keyScope : undefined,
    guest: 'guest' in e && e.guest,
  }))
  .sort((a, b) => a.params - b.params);

function routeFor(method: string, path: string): ApiRoute | undefined {
  return API_ROUTES.find((r) => r.method === method && r.pattern.test(path));
}

/** The scope a key needs for this request, or undefined when no key may make it. */
export function keyScopeFor(method: string, path: string): ApiKeyScope | undefined {
  return routeFor(method, path)?.keyScope;
}

/** May a guest of the demo make this request? Only when the endpoint table says so. */
export function guestMayUse(method: string, path: string): boolean {
  return routeFor(method, path)?.guest === true;
}

/**
 * At most `perMinute` writes per key (or per guest) in any minute, counted in this process. It stops
 * a program stuck in a loop from filling the database; it is not a security boundary.
 */
export class KeyWriteLimit {
  private readonly writes = new Map<string, number[]>();
  constructor(private readonly perMinute: number) {}

  /** 0 when the write may go ahead (it is then counted), else the seconds to wait. */
  take(keyId: string, nowMs: number): number {
    // Guests come and go: forget those who did nothing for a minute.
    if (this.writes.size > 500) for (const [id, times] of this.writes) if ((times.at(-1) ?? 0) <= nowMs - 60_000) this.writes.delete(id);
    const recent = (this.writes.get(keyId) ?? []).filter((t) => t > nowMs - 60_000);
    if (recent.length >= this.perMinute) {
      this.writes.set(keyId, recent);
      return Math.max(1, Math.ceil(((recent[0] ?? nowMs) + 60_000 - nowMs) / 1000));
    }
    recent.push(nowMs);
    this.writes.set(keyId, recent);
    return 0;
  }
}

/**
 * `requireSession`, or an API key for a program (ADR 0011). A key request:
 *
 * - must not carry a cookie as well (400 `key_and_cookie`);
 * - needs a key that is valid: well formed, not revoked or expired, its user not disabled
 *   (401 `bad_api_key`, the same answer for every reason);
 * - may only reach an endpoint with a `keyScope` (403 `key_not_allowed`), and only with that
 *   scope (403 `key_scope`);
 * - may make API_KEY_WRITES_PER_MINUTE writes a minute (429 `key_rate_limited`).
 *
 * It then runs as the key's user in their own workspace, never as the owner: `isOwner` is false,
 * so an owner-only check refuses it even if a route were wrongly given a scope.
 */
export function requireSessionOrKey(deps: Pick<AppDeps, 'auth' | 'dbs' | 'config' | 'now'>, limit = new KeyWriteLimit(API_KEY_WRITES_PER_MINUTE)): MiddlewareHandler<AppEnv> {
  const session = requireSession(deps);
  return async (c, next) => {
    const header = c.req.header('authorization');
    if (header === undefined) return session(c, next);
    if (c.req.header('cookie') !== undefined) {
      throw problems.badRequest('Send an API key or a session cookie, not both.', { code: 'key_and_cookie' });
    }
    const secret = bearerKey(header);
    const key = secret ? await findApiKey(deps.dbs.app, secret, deps.now()) : null;
    if (!key) throw new ProblemError(401, 'Not signed in', { detail: 'The API key is missing, wrong, revoked or expired.', code: 'bad_api_key' });
    const scope = keyScopeFor(c.req.method, c.req.path);
    if (!scope) throw problems.forbidden('An API key cannot use this endpoint. It needs the signed-in app.', { code: 'key_not_allowed' });
    if (!key.scopes.includes(scope)) {
      throw problems.forbidden(`This API key may not do this: it needs the "${scope}" scope.`, { code: 'key_scope', extra: { scope } });
    }
    if (MUTATING.has(c.req.method)) {
      const wait = limit.take(key.keyId, deps.now().getTime());
      if (wait > 0) return tooManyChanges(c, wait, `This API key may make ${API_KEY_WRITES_PER_MINUTE} changes a minute. Try again in ${wait} s.`, 'key_rate_limited');
    }
    c.set('user', key.user);
    c.set('sessionId', `api-key:${key.keyId}`);
    c.set('workspaceId', key.workspaceId);
    c.set('role', key.role);
    c.set('isOwner', false);
    c.set('apiKey', { id: key.keyId, scopes: key.scopes });
    c.set('guest', null);
    await next();
    return undefined;
  };
}

function tooManyChanges(c: Context<AppEnv>, waitSeconds: number, detail: string, code: string): Response {
  const res = problemResponse(c, new ProblemError(429, 'Too many requests', { detail, code }));
  res.headers.set('retry-after', String(waitSeconds));
  return res;
}

/**
 * What a guest of the demo may do (ADR 0023 §4, §5). Runs after the session check, for everyone;
 * only a guest is held to it:
 *
 * - only the endpoints marked `guest` in the shared table, whatever else exists or is added later
 *   (403 `guest_not_allowed`);
 * - at most GUEST_WRITES_PER_MINUTE changes a minute (429 `rate_limited`).
 *
 * What a guest's post may hold is checked where the post is read (./guest-rules.ts).
 */
export function guestAccess(deps: Pick<AppDeps, 'now'>, limit = new KeyWriteLimit(GUEST_WRITES_PER_MINUTE)): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (c.var.guest) {
      if (!guestMayUse(c.req.method, c.req.path)) throw problems.forbidden(GUEST_MESSAGES.notAllowed, { code: 'guest_not_allowed' });
      const wait = MUTATING.has(c.req.method) ? limit.take(c.var.user.id, deps.now().getTime()) : 0;
      if (wait > 0) return tooManyChanges(c, wait, GUEST_MESSAGES.tooManyChanges, 'rate_limited');
    }
    await next();
    return undefined;
  };
}

/** For routes that let a key do more with an extra scope: refuses a key without it. A session always passes. */
export function requireKeyScope(c: Context<AppEnv>, scope: ApiKeyScope, what: string): void {
  const key = c.var.apiKey;
  if (key && !key.scopes.includes(scope)) {
    throw problems.forbidden(`This API key may not ${what}: it needs the "${scope}" scope.`, { code: 'key_scope', extra: { scope } });
  }
}

/**
 * For routes that only the install's owner may use (ADR 0009): the Users page and the platform
 * apps. Anyone else gets the same 404 as for an endpoint that does not exist.
 */
export function requireOwner(c: Context<AppEnv>): void {
  if (!c.var.isOwner) throw problems.notFound('Endpoint');
}
