/**
 * Better Auth setup (first-run.md §11, ADR 0009): email + password, server-side sessions in
 * MariaDB, httpOnly SameSite=Lax cookies.
 *
 * Who may sign up: the first account becomes the owner (the sign-up route checks the setup key);
 * every later one needs an open invite. The route checks the invite first (api/app.ts); the
 * `user.create.before` hook below then claims it for the email it is about to create, and the
 * database trigger `user_insert_guard` accepts the new user row only with that claim. Each new
 * user gets a workspace of their own in the after-hook. A user the owner has disabled gets no new
 * session (`session.create.before`).
 *
 * Better Auth speaks to the database through its MySQL path (`type: 'mysql'`: no RETURNING,
 * booleans as 1/0) and writes a sign-up (user, account, session) in one real transaction
 * (`transaction: true`), so a failure half-way cannot leave an account without a password. Its
 * `create.after` hook runs after that transaction has committed.
 *
 * Mounted at /api/auth/* by api/app.ts. Routes read the session through `requireSession` in
 * api/middleware.ts, never directly.
 */
import { betterAuth } from 'better-auth';
import { APIError } from 'better-auth/api';
import { INVITE_HEADER, TIMEZONE_HEADER } from '@cloudclipp/shared';
import type { Config } from '../config/index';
import type { Databases } from '../db/index';
import type { Logger } from '../log';
import { claimInvite, userAccess } from './users';
import { ensureUserWorkspace, hasAnyUser, normaliseTimeZone } from './workspace';

export const INVITE_REQUIRED_MESSAGE = 'Cloudy accounts are by invitation. Ask the owner for an invite link.';
export const INVITE_INVALID_MESSAGE = 'This invite link cannot be used any more: it was used, revoked or has expired. Ask the owner for a new one.';
export const ACCOUNT_DISABLED_MESSAGE = 'This account is disabled. Ask the owner of this Cloudy.';

export interface AuthDeps {
  config: Pick<Config, 'APP_URL' | 'AUTH_SECRET' | 'appOrigin' | 'USER_STORAGE_LIMIT_MB'>;
  dbs: Pick<Databases, 'app'>;
  log: Logger;
}

type HookContext = { body?: { timezone?: unknown }; headers?: Headers; request?: Request } | null;

function headerFrom(ctx: unknown, name: string): string | undefined {
  const c = ctx as HookContext;
  return (c?.headers?.get(name) ?? c?.request?.headers.get(name))?.trim() || undefined;
}

function timezoneFrom(ctx: unknown): string {
  const fromBody = (ctx as HookContext)?.body?.timezone;
  return normaliseTimeZone(fromBody ?? headerFrom(ctx, TIMEZONE_HEADER));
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
          before: async (user, ctx) => {
            // The first account is the owner (the route guard in api/app.ts checked the setup
            // key). Every later one needs an invite: the route guard answers 403 problem+json
            // first; this claims the invite for the email being created, and the trigger
            // user_insert_guard (0006_invited_users.sql) accepts the user row only with that claim.
            if (!(await hasAnyUser(dbs.app))) return;
            const code = headerFrom(ctx, INVITE_HEADER);
            if (!code) throw new APIError('FORBIDDEN', { message: INVITE_REQUIRED_MESSAGE, code: 'INVITE_REQUIRED' });
            if (!(await claimInvite(dbs.app, code, user.email))) throw new APIError('FORBIDDEN', { message: INVITE_INVALID_MESSAGE, code: 'INVITE_INVALID' });
          },
          after: async (user, ctx) => {
            try {
              await ensureUserWorkspace(dbs.app, { id: user.id, name: user.name }, timezoneFrom(ctx), { defaultStorageLimitMb: config.USER_STORAGE_LIMIT_MB });
            } catch (err) {
              // The session middleware retries the bootstrap on the first authenticated request.
              authLog.error({ err }, 'workspace bootstrap failed');
            }
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            // A user the owner has disabled cannot sign in (ADR 0009 §3).
            if ((await userAccess(dbs.app, session.userId)).disabled) {
              throw new APIError('FORBIDDEN', { message: ACCOUNT_DISABLED_MESSAGE, code: 'ACCOUNT_DISABLED' });
            }
          },
        },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

/**
 * Hashes a password the way Better Auth does, for the owner's password reset links (ADR 0009
 * §1.5): the new hash is written in the same transaction that uses the link.
 */
export async function hashPassword(auth: Auth, password: string): Promise<string> {
  const ctx = await auth.$context;
  return ctx.password.hash(password);
}
