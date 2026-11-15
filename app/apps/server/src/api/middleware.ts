import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { userAccess } from '../auth/users';
import { ensureUserWorkspace, findMembership } from '../auth/workspace';
import { problems } from './problem';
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
 */
export function originCheck(deps: Pick<AppDeps, 'config'>): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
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

/** The Better Auth endpoints M1 uses (first-run.md §8: sign up, sign in, sign out, session). */
export const AUTH_ROUTES: ReadonlySet<string> = new Set(['POST /api/auth/sign-up/email', 'POST /api/auth/sign-in/email', 'POST /api/auth/sign-out', 'GET /api/auth/get-session']);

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
 * `workspaceId`, `role` and `isOwner`. 401 problem when not signed in, or when the owner has
 * disabled the user (their sessions are ended when that happens; this covers one still in use).
 */
export function requireSession(deps: Pick<AppDeps, 'auth' | 'dbs' | 'config'>): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const session = await deps.auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) throw problems.unauthorized();
    const { user } = session;
    const access = await userAccess(deps.dbs.app, user.id);
    if (access.disabled) {
      await deps.dbs.app.deleteFrom('session').where('userId', '=', user.id).execute();
      throw problems.unauthorized();
    }
    let membership = await findMembership(deps.dbs.app, user.id);
    // Fallback for a failed after-signup bootstrap.
    membership ??= await ensureUserWorkspace(deps.dbs.app, { id: user.id, name: user.name }, 'UTC', { defaultStorageLimitMb: deps.config.USER_STORAGE_LIMIT_MB });
    c.set('user', { id: user.id, email: user.email, name: user.name, image: user.image ?? null });
    c.set('sessionId', session.session.id);
    c.set('workspaceId', membership.workspaceId);
    c.set('role', membership.role);
    c.set('isOwner', access.isOwner);
    await next();
  };
}

/**
 * For routes that only the install's owner may use (ADR 0009): the Users page and the platform
 * apps. Anyone else gets the same 404 as for an endpoint that does not exist.
 */
export function requireOwner(c: Context<AppEnv>): void {
  if (!c.var.isOwner) throw problems.notFound('Endpoint');
}
