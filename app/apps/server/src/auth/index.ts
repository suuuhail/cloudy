/**
 * Better Auth setup (first-run.md §11): email + password, server-side sessions in MariaDB,
 * httpOnly SameSite=Lax cookies. Signup is allowed only while no user exists; the first user gets a
 * new workspace (timezone from the request) and an owner membership.
 *
 * Better Auth speaks to the database through its MySQL path (`type: 'mysql'`: no RETURNING,
 * booleans as 1/0) and writes a sign-up (user, account, session) in one real transaction
 * (`transaction: true`), so a failure half-way cannot leave an owner without a password and
 * sign-up closed. Its `create.after` hook runs after that transaction has committed.
 *
 * Mounted at /api/auth/* by api/app.ts. Routes read the session through `requireSession` in
 * api/middleware.ts, never directly.
 */
import { betterAuth } from 'better-auth';
import { APIError } from 'better-auth/api';
import { TIMEZONE_HEADER } from '@cloudclipp/shared';
import type { Config } from '../config/index';
import type { Databases } from '../db/index';
import type { Logger } from '../log';
import { ensureOwnerWorkspace, hasAnyUser, normaliseTimeZone } from './workspace';

export const OWNER_EXISTS_MESSAGE = 'this install already has an owner';

export interface AuthDeps {
  config: Pick<Config, 'APP_URL' | 'AUTH_SECRET' | 'appOrigin'>;
  dbs: Pick<Databases, 'app'>;
  log: Logger;
}

function timezoneFrom(ctx: unknown): string {
  const c = ctx as { body?: { timezone?: unknown }; headers?: Headers; request?: Request } | null;
  const fromBody = c?.body?.timezone;
  const fromHeader = c?.headers?.get(TIMEZONE_HEADER) ?? c?.request?.headers.get(TIMEZONE_HEADER);
  return normaliseTimeZone(fromBody ?? fromHeader);
}

export function createAuth(deps: AuthDeps) {
  const { config, dbs, log } = deps;
  const secure = new URL(config.APP_URL).protocol === 'https:';
  const authLog = log.child({ component: 'auth' });
  return betterAuth({
    appName: 'CloudClipp',
    baseURL: config.APP_URL,
    basePath: '/api/auth',
    secret: config.AUTH_SECRET,
    database: { db: dbs.app, type: 'mysql', transaction: true },
    trustedOrigins: [config.appOrigin],
    telemetry: { enabled: false },
    emailAndPassword: {
      enabled: true,
      autoSignIn: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
    },
    session: {
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
    },
    rateLimit: {
      enabled: true,
      window: 60,
      max: 60,
      customRules: {
        '/sign-in/email': { window: 60, max: 10 },
        '/sign-up/email': { window: 60, max: 5 },
      },
    },
    advanced: {
      cookiePrefix: 'cloudclipp',
      useSecureCookies: secure,
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax', secure },
    },
    logger: {
      level: 'warn',
      log: (level, message) => {
        authLog[level](message);
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async () => {
            // The route guard in api/app.ts answers 403 problem+json first; this is the in-process
            // backstop, and the database trigger user_first_only (0001_auth.sql, with the
            // install_owner slot) is the race-proof one.
            if (await hasAnyUser(dbs.app)) {
              throw new APIError('FORBIDDEN', { message: OWNER_EXISTS_MESSAGE, code: 'OWNER_EXISTS' });
            }
          },
          after: async (user, ctx) => {
            try {
              await ensureOwnerWorkspace(dbs.app, { id: user.id, name: user.name }, timezoneFrom(ctx));
            } catch (err) {
              // The session middleware retries the bootstrap on the first authenticated request.
              authLog.error({ err }, 'owner workspace bootstrap failed');
            }
          },
        },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
