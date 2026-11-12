/**
 * The main HTTP app on PORT (first-run.md §8, §11):
 *
 *   *                    Host must be a loopback name or APP_URL's host (DNS rebinding), request id
 *                        + access log, security headers
 *   /api/* (mutating)    Origin must equal APP_URL's origin
 *   /api/auth/*          Better Auth, only the routes M1 uses (sign-up only while no user exists ->
 *                        else 403 problem; sign-in, sign-out, session); redirect targets off
 *                        APP_URL's origin are refused (no open redirect)
 *   /api/*               session required except /api/health, /api/healthz, /api/install
 *   /api/...             one router per file (routes/index.ts)
 *   /sandbox-platform/*  the in-process fake platform when ENABLE_SANDBOX: only callers holding the
 *                        per-boot access key (the Sandbox connector) get through
 *   /*                   apps/web/dist when serveWeb (npm start), with SPA fallback
 *
 * Errors are application/problem+json everywhere under /api.
 */
import { relative } from 'node:path';
import { existsSync } from 'node:fs';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { secureHeaders } from 'hono/secure-headers';
import { OWNER_EXISTS_MESSAGE } from '../auth/index';
import { hasAnyUser } from '../auth/workspace';
import { WEB_DIST_DIR } from '../config/paths';
import { SANDBOX_KEY_HEADER } from '../connectors/sandbox/api';
import { authAllowList, hostCheck, isPublicApiPath, keyMatches, originCheck, requestContext, requireSession } from './middleware';
import { ProblemError, problemResponse, problems, toProblem } from './problem';
import { mountRoutes } from './routes/index';
import type { AppDeps, AppEnv } from './types';

/** Largest body on a path that needs no session. The biggest real one is a sign-up: a name, an email and a password. */
const MAX_AUTH_BODY_BYTES = 16 * 1024;
/** Largest JSON body anywhere else under /api (validate.ts applies the same number). */
const MAX_API_BODY_BYTES = 1024 * 1024;
/** The one route that takes a file: its size is limited while it streams (media/upload.ts). */
const isUploadRequest = (method: string, path: string): boolean => method === 'POST' && path === '/api/media';

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const tooLarge = (limit: string) => (): never => {
    throw new ProblemError(413, 'Payload too large', { detail: `This request is limited to ${limit}.`, code: 'payload_too_large' });
  };
  // Counted while the body is read, so a body sent in chunks with no length cannot get around it.
  const publicBodyLimit = bodyLimit({ maxSize: MAX_AUTH_BODY_BYTES, onError: tooLarge('16 KB') });
  const apiBodyLimit = bodyLimit({ maxSize: MAX_API_BODY_BYTES, onError: tooLarge('1 MB') });

  app.onError((err, c) => {
    const log = c.var.log ?? deps.log;
    const p = toProblem(err, log);
    if (p.status >= 500 && p.status !== 501) log.error({ err, status: p.status }, 'request failed');
    return problemResponse(c, p);
  });
  app.notFound((c) => (c.req.path.startsWith('/api/') ? problemResponse(c, problems.notFound('Endpoint')) : c.text('Not Found', 404)));

  app.use('*', requestContext(deps));
  app.use('*', hostCheck(deps));
  app.use(
    '*',
    secureHeaders({
      referrerPolicy: 'same-origin',
      crossOriginResourcePolicy: 'same-origin',
      // Only when the app is really served over HTTPS: on plain http (this PC) browsers ignore it.
      strictTransportSecurity: deps.config.appOrigin.startsWith('https://') ? 'max-age=15552000' : false,
      ...(deps.serveWeb
        ? {
            contentSecurityPolicy: {
              defaultSrc: ["'self'"],
              scriptSrc: ["'self'"],
              styleSrc: ["'self'", "'unsafe-inline'"],
              imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
              mediaSrc: ["'self'", 'blob:'],
              fontSrc: ["'self'", 'data:'],
              connectSrc: ["'self'"],
              objectSrc: ["'none'"],
              baseUri: ["'self'"],
              frameAncestors: ["'none'"],
            },
          }
        : {}),
    }),
  );
  app.use('/api/*', originCheck(deps));
  // Size limits come before anything reads a body. The paths open to the whole internet (sign-in,
  // sign-up, health, install) get the tightest one here; everything else is limited further down,
  // after the session check, so a stranger cannot make the server hold even 1 MB.
  app.use('/api/*', async (c, next) => (isPublicApiPath(c.req.path) ? publicBodyLimit(c, next) : next()));
  // API answers are personal and change constantly: no proxy or browser may keep a copy.
  app.use('/api/*', async (c, next) => {
    await next();
    if (!c.res.headers.has('cache-control')) c.header('cache-control', 'no-store');
  });

  // Better Auth: only the routes M1 uses (first-run.md §8). Every other Better Auth endpoint
  // (password reset, email verification, social callbacks…) is off: several of them redirect to a
  // caller-chosen callbackURL. Sign-up closes once an owner exists (first-run.md §11).
  app.use('/api/auth/*', authAllowList(deps));
  app.post('/api/auth/sign-up/email', async (_c, next) => {
    if (await hasAnyUser(deps.dbs.app)) throw problems.forbidden(OWNER_EXISTS_MESSAGE, { code: 'owner_exists' });
    await next();
  });
  app.on(['GET', 'POST'], '/api/auth/*', async (c) => {
    const res = await deps.auth.handler(c.req.raw);
    return c.req.path === '/api/auth/sign-out' ? res : withoutSessionToken(res);
  });

  const session = requireSession(deps);
  app.use('/api/*', async (c, next) => (isPublicApiPath(c.req.path) ? next() : session(c, next)));
  // Signed in from here on. The upload route limits its own stream (media/upload.ts).
  app.use('/api/*', async (c, next) => (isPublicApiPath(c.req.path) || isUploadRequest(c.req.method, c.req.path) ? next() : apiBodyLimit(c, next)));

  mountRoutes(app, deps);
  app.all('/api/*', (c) => problemResponse(c, problems.notFound('Endpoint')));

  if (deps.sandbox) {
    // The fake platform answers only the Sandbox connector, which sends the per-boot access key: no
    // session or Origin applies here, so a page on another site (a simple text/plain POST) or a
    // DNS-rebinding page must not be able to forge or read Sandbox posts.
    const key = deps.sandbox.accessKey;
    app.use('/sandbox-platform/*', async (c, next) => {
      if (!keyMatches(c.req.header(SANDBOX_KEY_HEADER), key)) {
        return c.body(JSON.stringify({ type: 'about:blank', title: 'Forbidden', status: 403, detail: 'The Sandbox platform answers only the Sandbox connector.' }), 403, { 'content-type': 'application/problem+json' });
      }
      await next();
      return undefined;
    });
    app.route('/sandbox-platform', deps.sandbox.app);
  }

  // Signed media (/m/:token) is served only by the media listener on MEDIA_PORT (first-run.md §10).
  // Answer a plain 404 here instead of the SPA page, so a tunnel pointed at PORT fails visibly.
  app.all('/m/*', (c) => c.text('Not Found', 404));

  if (deps.serveWeb && existsSync(WEB_DIST_DIR)) {
    // serveStatic resolves `root` against the working directory.
    const root = relative(process.cwd(), WEB_DIST_DIR).replace(/\\/g, '/') || '.';
    app.use('/*', serveStatic({ root }));
    app.get('*', serveStatic({ root, path: 'index.html' }));
  }

  return app;
}

/**
 * A Better Auth answer (session read, sign-in, sign-up) without the raw session token in its JSON
 * body. The browser holds the session in its httpOnly cookie; nothing on the page needs the token
 * itself, and a script on the page must not be able to read it.
 */
async function withoutSessionToken(res: Response): Promise<Response> {
  if (!res.ok || !/json/i.test(res.headers.get('content-type') ?? '')) return res;
  const body = (await res.json().catch(() => null)) as { token?: unknown; session?: Record<string, unknown> } | null;
  if (body && typeof body === 'object') {
    delete body.token;
    if (body.session && typeof body.session === 'object') delete body.session.token;
  }
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  return new Response(JSON.stringify(body), { status: res.status, headers });
}
