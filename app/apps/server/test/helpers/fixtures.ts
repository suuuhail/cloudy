/**
 * Row fixtures and an in-process app for tests.
 *
 *   const ws = await createWorkspace(t.dbs.owner, { name: 'A' });
 *   const user = await createUser(t.dbs.owner, { email: 'a@example.com' });   // past the single-owner rule (see ./rows.ts)
 *   const { app, deps } = createTestApp(t);
 *   const res = await app.request('/api/health');
 *   const cookie = await signUp(app, deps);                                     // first user -> owner
 *   await app.request('/api/me', { headers: { cookie } });
 *
 * Mutating requests need `origin: deps.config.appOrigin` (use `jsonInit()`).
 */
import { randomBytes } from 'node:crypto';
import { INVITE_HEADER } from '@cloudclipp/shared';
import { createApp } from '../../src/api/app';
import type { AppDeps } from '../../src/api/types';
import { createAuth } from '../../src/auth/index';
import { parseConfig, type Config } from '../../src/config/index';
import { HttpClient, type FetchLike } from '../../src/connectors/http';
import { CONNECTORS } from '../../src/connectors/registry';
import { createLogger, type Logger } from '../../src/log';
import { createMediaService } from '../../src/media/index';
import { Vault } from '../../src/vault/index';
import type { TestDatabase } from './db';

// Row fixtures live in ./rows.ts (no dependency on the app); re-exported so existing imports keep working.
export { addMember, createUser, createWorkspace } from './rows';

/** A valid Config pointing at the test database, with fresh secrets. */
export function testConfig(t: Pick<TestDatabase, 'url'> | Pick<TestDatabase, 'ownerUrl'>, overrides: Record<string, string> = {}): Config {
  return parseConfig({
    DATABASE_URL: 'url' in t ? t.url : t.ownerUrl,
    PORT: '18787',
    MEDIA_PORT: '18788',
    APP_URL: 'http://localhost:5173',
    CLOUDCLIPP_KEK: randomBytes(32).toString('base64'),
    AUTH_SECRET: randomBytes(48).toString('base64url'),
    DATA_DIR: './.data/test',
    ENABLE_SANDBOX: 'true',
    LOG_LEVEL: 'silent',
    ...overrides,
  });
}

export function silentLogger(): Logger {
  return createLogger({ level: 'silent', pretty: false });
}

export interface TestApp {
  app: ReturnType<typeof createApp>;
  deps: AppDeps;
}

/** The main HTTP app wired to a test database (media and engine are the stubs unless overridden). */
export function createTestApp(t: TestDatabase, overrides: Partial<AppDeps> & { config?: Config; fetch?: FetchLike } = {}): TestApp {
  const config = overrides.config ?? testConfig(t);
  const log = overrides.log ?? silentLogger();
  const vault = overrides.vault ?? Vault.fromBase64(config.CLOUDCLIPP_KEK);
  const deps: AppDeps = {
    config,
    dbs: t.dbs,
    log,
    auth: overrides.auth ?? createAuth({ config, dbs: t.dbs, log }),
    vault,
    media: overrides.media ?? createMediaService({ config, dbs: t.dbs, log, vault }),
    http: overrides.http ?? new HttpClient({ log, ...(overrides.fetch ? { fetch: overrides.fetch } : {}) }),
    connectors: overrides.connectors ?? CONNECTORS,
    now: overrides.now ?? (() => new Date()),
    ...(overrides.sandbox ? { sandbox: overrides.sandbox } : {}),
  };
  return { app: createApp(deps), deps };
}

/** RequestInit for a JSON request with the app's Origin. */
export function jsonInit(deps: Pick<AppDeps, 'config'>, method: string, body?: unknown, cookie?: string): RequestInit {
  return {
    method,
    headers: {
      origin: deps.config.appOrigin,
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
}

/** Collects `name=value` pairs from Set-Cookie headers into a Cookie header value. */
export function cookieFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .filter(Boolean)
    .join('; ');
}

/**
 * The sign-up request itself, answer and all. After the owner, a sign-up needs an invite code
 * (ADR 0009): pass `invite`, the part of an invite link after `#`.
 */
export async function signUpRequest(
  testApp: TestApp,
  user: { email?: string; password?: string; name?: string; timezone?: string; invite?: string } = {},
): Promise<Response> {
  const init = jsonInit(testApp.deps, 'POST', {
    name: user.name ?? 'Owner',
    email: user.email ?? 'owner@example.com',
    password: user.password ?? 'correct-horse-battery',
    ...(user.timezone ? { timezone: user.timezone } : {}),
  });
  if (user.invite !== undefined) init.headers = { ...(init.headers as Record<string, string>), [INVITE_HEADER]: user.invite };
  return testApp.app.request('/api/auth/sign-up/email', init);
}

/** Signs up through Better Auth (the first call makes the owner) and returns the session cookie. */
export async function signUp(
  testApp: TestApp,
  user: { email?: string; password?: string; name?: string; timezone?: string; invite?: string } = {},
): Promise<string> {
  const res = await signUpRequest(testApp, user);
  if (res.status !== 200) throw new Error(`sign-up failed: ${res.status} ${await res.text()}`);
  const cookie = cookieFrom(res);
  if (!cookie) throw new Error('sign-up returned no session cookie');
  return cookie;
}
