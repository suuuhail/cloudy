/**
 * The three sign-in addresses a guest of the demo uses (ADR 0023 §3, §4, §6; spec/first-run.md §8),
 * in front of the sign-in library:
 *
 * POST /api/auth/sign-in/anonymous   starts a demo: 200 with the session cookie
 *        404                     guest login is off, or Cloudy has no owner yet
 *        409 already_signed_in   the browser is signed in to a real account
 *        503 guest_unavailable   the publisher could not send a guest's posts
 *        503 guest_demo_full     every place is taken
 *        429 guest_demo_busy     too many started in the last minute
 *      A demo that still runs in this browser simply goes on (200, no new one).
 * POST /api/auth/sign-out            also ends the demo: its data is deleted within minutes
 * GET  /api/auth/get-session         an ended demo is not signed in (null)
 *
 * The library makes the user and the session. It gets a request made here, with nothing of the
 * visitor's but their time zone and address (for its own rate limit): no body and no old cookie.
 */
import type { Context, MiddlewareHandler } from 'hono';
import { GUEST_MESSAGES } from '@cloudclipp/shared';
import { demoIsRunning, endGuestDemo, guestPostsGoOut } from '../auth/guests';
import { addGuestExamples } from '../auth/guest-posts';
import { installOwnerId, userAccess, type UserAccess } from '../auth/users';
import { ensureUserWorkspace } from '../auth/workspace';
import { serviceCore } from '../engine/service';
import { ProblemError, problems } from './problem';
import type { AppDeps, AppEnv } from './types';

interface SignedIn {
  userId: string;
  access: UserAccess;
}

/** Who the request's cookie belongs to, or null. */
async function signedIn(deps: AppDeps, c: Context<AppEnv>): Promise<SignedIn | null> {
  const session = await deps.auth.api.getSession({ headers: c.req.raw.headers });
  if (!session) return null;
  const access = await userAccess(deps.dbs.app, session.user.id);
  return access.exists && !access.disabled ? { userId: session.user.id, access } : null;
}

const unavailable = (): ProblemError => new ProblemError(503, 'Guest demo not available', { detail: GUEST_MESSAGES.unavailable, code: 'guest_unavailable' });

/** The library's refusal, in Cloudy's words. Its own rate limit answers 429 without a code. */
async function refusal(res: Response): Promise<ProblemError> {
  const code = ((await res.json().catch(() => null)) as { code?: unknown } | null)?.code;
  if (code === 'GUEST_DEMO_FULL') return new ProblemError(503, 'Guest demo full', { detail: GUEST_MESSAGES.full, code: 'guest_demo_full' });
  if (res.status === 429) return new ProblemError(429, 'Too many guest demos', { detail: GUEST_MESSAGES.busy, code: 'guest_demo_busy' });
  return unavailable();
}

export function startGuestDemo(deps: AppDeps): (c: Context<AppEnv>) => Promise<Response> {
  const core = serviceCore(deps);
  return async (c) => {
    const { config, dbs, auth } = deps;
    if (!config.guestLogin || (await installOwnerId(dbs.app)) === null) throw problems.notFound('Endpoint');
    const current = await signedIn(deps, c);
    if (current && !current.access.guest) throw problems.conflict(GUEST_MESSAGES.signedIn, { code: 'already_signed_in' });
    if (current && demoIsRunning(config, current.access.guest)) return c.json({ user: { id: current.userId } });
    if (!(await guestPostsGoOut(config, deps.now()))) {
      c.var.log.warn('a guest demo was refused: the publisher has not run lately, or has the Sandbox off');
      throw unavailable();
    }

    const headers = new Headers(c.req.raw.headers);
    // An ended demo's cookie would make the library refuse a new one.
    for (const name of ['cookie', 'authorization', 'content-length', 'transfer-encoding']) headers.delete(name);
    headers.set('content-type', 'application/json');
    const res = await auth.handler(new Request(c.req.raw.url, { method: 'POST', headers, body: '{}' }));
    if (!res.ok) {
      const problem = await refusal(res);
      c.var.log.warn({ status: res.status, code: problem.code }, 'a guest demo did not start');
      throw problem;
    }

    const userId = ((await res.clone().json()) as { user: { id: string } }).user.id;
    c.var.log.info({ user_id: userId }, 'guest demo started');
    try {
      const { workspaceId } = await ensureUserWorkspace(dbs.app, { id: userId }, 'UTC', { defaultStorageLimitMb: 0 });
      await addGuestExamples(core, dbs.app, { workspaceId, userId });
    } catch (err) {
      // They are only examples: the demo starts without them.
      c.var.log.warn({ err }, 'the example drafts of a guest demo could not be made');
    }
    return res;
  };
}

/** "End demo": signing out ends a guest's demo for good. For everyone else, signing out as always. */
export function signOutEndsDemo(deps: AppDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    try {
      const who = await signedIn(deps, c);
      if (who?.access.guest) await endGuestDemo(deps.dbs.app, who.userId);
    } catch (err) {
      // Signing out must work in any case; the demo then ends at its own time.
      c.var.log.warn({ err }, 'a guest demo could not be ended at sign-out');
    }
    await next();
  };
}

/** The library knows nothing of a demo's end and would go on calling the guest signed in. */
export function endedDemoIsSignedOut(deps: AppDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const who = await signedIn(deps, c);
    if (who?.access.guest && !demoIsRunning(deps.config, who.access.guest)) return c.json(null);
    await next();
    return undefined;
  };
}
