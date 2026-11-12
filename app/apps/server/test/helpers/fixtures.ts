/**
 * Row fixtures and an in-process app for tests.
 *
 *   const ws = await createWorkspace(t.dbs.owner, { name: 'A' });
 *   const user = await createUser(t.dbs.owner, { email: 'a@example.com' });   // bypasses the single-owner rule
 *   const { app, deps } = createTestApp(t);
 *   const res = await app.request('/api/health');
 *   const cookie = await signUp(app, deps);                                     // first user -> owner
 *   await app.request('/api/me', { headers: { cookie } });
 *
 * Mutating requests need `origin: deps.config.appOrigin` (use `jsonInit()`).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { createApp } from '../../src/api/app';
import type { AppDeps } from '../../src/api/types';
import { createAuth } from '../../src/auth/index';
import { parseConfig, type Config } from '../../src/config/index';
import { HttpClient, type FetchLike } from '../../src/connectors/http';
import { CONNECTORS } from '../../src/connectors/registry';
import type { DB } from '../../src/db/types';
import { createLogger, type Logger } from '../../src/log';
import { createMediaService } from '../../src/media/index';
import { Vault } from '../../src/vault/index';
import type { TestDatabase } from './db';

/** A valid Config pointing at the test database, with fresh secrets. */
export function testConfig(t: Pick<TestDatabase, 'ownerUrl' | 'appUrl' | 'workerUrl'>, overrides: Record<string, string> = {}): Config {
  return parseConfig({
    DATABASE_URL: t.ownerUrl,
    APP_DATABASE_URL: t.appUrl,
    WORKER_DATABASE_URL: t.workerUrl,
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
    ...(overrides.boss ? { boss: overrides.boss } : {}),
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

/** Signs up through Better Auth (the first call makes the owner) and returns the session cookie. */
export async function signUp(
  testApp: TestApp,
  user: { email?: string; password?: string; name?: string; timezone?: string } = {},
): Promise<string> {
  const res = await testApp.app.request(
    '/api/auth/sign-up/email',
    jsonInit(testApp.deps, 'POST', {
      name: user.name ?? 'Owner',
      email: user.email ?? 'owner@example.com',
      password: user.password ?? 'correct-horse-battery',
      ...(user.timezone ? { timezone: user.timezone } : {}),
    }),
  );
  if (res.status !== 200) throw new Error(`sign-up failed: ${res.status} ${await res.text()}`);
  const cookie = cookieFrom(res);
  if (!cookie) throw new Error('sign-up returned no session cookie');
  return cookie;
}

/** Inserts a workspace with the owner role (bypasses RLS). */
export async function createWorkspace(owner: Kysely<DB>, opts: { name?: string; timezone?: string } = {}): Promise<string> {
  const id = randomUUID();
  await owner
    .insertInto('workspace')
    .values({ id, name: opts.name ?? `ws-${id.slice(0, 8)}`, timezone: opts.timezone ?? 'UTC' })
    .execute();
  return id;
}

/**
 * Inserts a Better Auth user row directly (no password), bypassing the M1 single-owner trigger for
 * this transaction only. Use for RLS/multi-tenant tests.
 */
export async function createUser(owner: Kysely<DB>, opts: { email?: string; name?: string } = {}): Promise<string> {
  const id = randomBytes(16).toString('hex');
  await owner.transaction().execute(async (trx) => {
    await sql`select set_config('cloudclipp.allow_additional_users', 'on', true)`.execute(trx);
    await trx
      .insertInto('user')
      .values({ id, name: opts.name ?? 'Test user', email: opts.email ?? `${id}@example.com`, emailVerified: false, image: null })
      .execute();
  });
  return id;
}

export async function addMember(owner: Kysely<DB>, workspaceId: string, userId: string): Promise<void> {
  await owner.insertInto('member').values({ workspace_id: workspaceId, user_id: userId, role: 'owner' }).execute();
}
