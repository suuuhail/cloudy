/**
 * The main HTTP app on PORT (first-run.md §8, §11):
 *
 *   *                    Host must be a loopback name or APP_URL's host (DNS rebinding), request id
 *                        + access log, security headers
 *   /api/* (mutating)    Origin must equal APP_URL's origin
 *   /api/auth/*          Better Auth, only the routes M1 uses (sign-up only while no user exists ->
 *                        else 403 problem; sign-in, sign-out, session); redirect targets off
 *                        APP_URL's origin are refused (no open redirect). Starting and ending a
 *                        guest demo: guest-auth.ts
 *   /api/*               session required except /api/health, /api/healthz, /api/install; a
 *                        program may send an API key instead (ADR 0011), for the endpoints its
 *                        scopes allow, and is then exempt from the Origin rules. A guest of the
 *                        demo reaches only the endpoints marked for guests (ADR 0023)
 *   /api/...             one router per file (routes/index.ts)
 *   /sandbox-platform/*  only for a copy of the fake platform kept in memory (tests), and only for
 *                        callers holding its access key; the real programs mount nothing here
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
import { INVITE_INVALID_MESSAGE, INVITE_REQUIRED_MESSAGE } from '../auth/index';
import { inviteIsOpen } from '../auth/users';
import { hasAnyUser } from '../auth/workspace';
import { WEB_DIST_DIR } from '../config/paths';
import { SANDBOX_KEY_HEADER } from '../connectors/sandbox/api';
import { INVITE_HEADER, SETUP_KEY_HEADER } from '@cloudclipp/shared';
import { signedMediaHandler } from '../media/listener';
import { endedDemoIsSignedOut, signOutEndsDemo, startGuestDemo } from './guest-auth';
import { authAllowList, guestAccess, hostCheck, isPublicApiPath, keyMatches, originCheck, requestContext, requireSessionOrKey } from './middleware';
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
  // One address (Hostinger): signed media is served here. Registered before the headers below,
  // so the media answer keeps its own (cross-origin readable, sandboxed, never cached).
  if (deps.config.mediaOnMainAddress) {
    app.on(['GET', 'HEAD'], '/m/:token', signedMediaHandler({ media: deps.media, log: deps.log.child({ component: 'media-listener' }) }));
  }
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
              // https: Instagram's audio previews play straight from Meta (platforms/instagram.md §4b).
              mediaSrc: ["'self'", 'blob:', 'https:'],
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
  // caller-chosen callbackURL. Once the owner exists, sign-up needs an invite (ADR 0009).
  app.use('/api/auth/*', authAllowList(deps));
  app.post('/api/auth/sign-up/email', async (_c, next) => {
    if (await hasAnyUser(deps.dbs.app)) {
      // After the owner, only an open invite opens sign-up (ADR 0009 §1). The sign-up's own hook
      // claims it for the new email, and the database trigger is the backstop (auth/index.ts).
      const code = _c.req.header(INVITE_HEADER)?.trim();
      if (!code) throw problems.forbidden(INVITE_REQUIRED_MESSAGE, { code: 'invite_required' });
      if (!(await inviteIsOpen(deps.dbs.app, code))) throw problems.forbidden(INVITE_INVALID_MESSAGE, { code: 'invite_invalid' });
      await next();
      return;
    }
    // Claiming the install (PLAN §3.5): with SETUP_KEY set, only someone who knows it may create the owner.
    const setupKey = deps.config.SETUP_KEY;
    if (setupKey !== undefined && !keyMatches(_c.req.header(SETUP_KEY_HEADER)?.trim(), setupKey)) {
      throw problems.forbidden('The setup key is missing or wrong. It is the SETUP_KEY value in your hosting settings.', { code: 'setup_key_required' });
    }
    await next();
  });
  // The guest demo (ADR 0023). Starting one is answered here in full: the sign-in library sees only
  // the request made for it.
  const startDemo = startGuestDemo(deps);
  app.post('/api/auth/sign-in/anonymous', async (c) => withoutSessionToken(await startDemo(c)));
  app.post('/api/auth/sign-out', signOutEndsDemo(deps));
  app.get('/api/auth/get-session', endedDemoIsSignedOut(deps));
  app.on(['GET', 'POST'], '/api/auth/*', async (c) => {
    const res = await deps.auth.handler(c.req.raw);
    return c.req.path === '/api/auth/sign-out' ? res : withoutSessionToken(res);
  });

  // A session, or an API key for a program (ADR 0011: only the endpoints its scopes allow).
  const session = requireSessionOrKey(deps);
  app.use('/api/*', async (c, next) => (isPublicApiPath(c.req.path) ? next() : session(c, next)));
  // A guest of the demo: only what the endpoint table lists for guests (ADR 0023 §4).
  app.use('/api/*', guestAccess(deps));
  // Signed in from here on. The upload route limits its own stream (media/upload.ts).
  app.use('/api/*', async (c, next) => (isPublicApiPath(c.req.path) || isUploadRequest(c.req.method, c.req.path) ? next() : apiBodyLimit(c, next)));

  mountRoutes(app, deps);
  app.all('/api/*', (c) => problemResponse(c, problems.notFound('Endpoint')));

  if (deps.sandbox?.accessKey !== undefined) {
    // A mounted fake platform answers only callers that hold its access key: no session or Origin
    // applies here, so a page on another site (a simple text/plain POST) or a DNS-rebinding page
    // must not be able to forge or read Sandbox posts. The stored platform of the real programs has
    // no key and no address at all: the connector reaches it inside the program (ADR 0023 §7).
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

  // Signed media (/m/:token) is served by the media listener on MEDIA_PORT (first-run.md §10), or
  // above when this install has one address. Anything else under /m/ is a plain 404, never the
  // SPA page, so a tunnel pointed at PORT fails visibly.
  app.all('/m/*', (c) => c.text('Not Found', 404));

  if (deps.serveWeb && existsSync(WEB_DIST_DIR)) {
    // serveStatic resolves `root` against the working directory.
    const root = relative(process.cwd(), WEB_DIST_DIR).replace(/\\/g, '/') || '.';
    // Built files under /assets/ carry a hash in their name and never change; everything else
    // (the page itself above all) is checked with the server every time.
    app.use(
      '/*',
      serveStatic({
        root,
        onFound: (file, c) => {
          c.header('cache-control', /[\\/]assets[\\/]/.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache');
        },
      }),
    );
    // The app page answers only for addresses that look like pages: a missing file is a 404.
    app.get('*', (c, next) => (/\.[A-Za-z0-9]{1,8}$/.test(c.req.path) ? c.text('Not Found', 404) : next()));
    app.get(
      '*',
      serveStatic({
        root,
        path: 'index.html',
        onFound: (_file, c) => {
          c.header('cache-control', 'no-store');
        },
      }),
    );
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
