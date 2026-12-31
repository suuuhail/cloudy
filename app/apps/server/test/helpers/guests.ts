/**
 * Guests of the demo for tests (ADR 0023).
 *
 *   const ta = guestApp(t);                    // guest login on, the Sandbox in the database
 *   await signUp(ta);                          // a guest needs an owner
 *   const guest = await startGuest(ta);        // through the real sign-in route
 *   await ta.app.request('/api/me', { headers: { cookie: guest.cookie } });
 *   await publish(t, ta, published(t, ids));   // one run of the cron publisher, until these posts are out
 */
import { sql } from 'kysely';
import type { Config } from '../../src/config/index';
import { createOutbound } from '../../src/connectors/outbound';
import type { AppDeps } from '../../src/api/types';
import { runPublisher } from '../../src/cron/publisher';
import type { TestDatabase } from './db';
import { cookieFrom, createTestApp, jsonInit, silentLogger, testConfig, type TestApp } from './fixtures';
import { runPublisherUntil } from './publisher';

export const GUEST_START = '/api/auth/sign-in/anonymous';

/** The app with guest login on and the Sandbox over the test database, as the real website has it. */
export function guestApp(t: TestDatabase, overrides: Partial<AppDeps> & { env?: Record<string, string> } = {}): TestApp {
  const { env, ...rest } = overrides;
  const config: Config = rest.config ?? testConfig(t, { ENABLE_GUEST_LOGIN: 'true', ...env });
  const { http, sandbox } = createOutbound({ config, db: t.dbs.app, log: silentLogger() });
  return createTestApp(t, { http, ...(sandbox ? { sandbox } : {}), ...rest, config });
}

let visitor = 0;

/** Asks for a demo, as a browser at an address of its own (the sign-in library limits each address). */
export function requestGuest(ta: TestApp, opts: { cookie?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<Response> {
  visitor++;
  const init = jsonInit(ta.deps, 'POST', opts.body, opts.cookie);
  const headers = { ...(init.headers as Record<string, string>), 'x-forwarded-for': `203.0.113.${visitor % 250}`, ...opts.headers };
  return Promise.resolve(ta.app.request(GUEST_START, { ...init, headers }));
}

export interface TestGuest {
  cookie: string;
  userId: string;
  workspaceId: string;
}

export async function startGuest(ta: TestApp, opts: { headers?: Record<string, string> } = {}): Promise<TestGuest> {
  const res = await requestGuest(ta, opts);
  if (res.status !== 200) throw new Error(`the demo did not start: ${res.status} ${await res.text()}`);
  const userId = ((await res.json()) as { user: { id: string } }).user.id;
  const member = await ta.deps.dbs.owner.selectFrom('member').select('workspace_id').where('user_id', '=', userId).executeTakeFirstOrThrow();
  return { cookie: cookieFrom(res), userId, workspaceId: member.workspace_id };
}

/**
 * One run of the cron publisher, with a Sandbox and an HTTP client of its own, as the real program
 * has: for so many milliseconds, after which it deletes ended guests, or until something is true
 * (./publisher.ts).
 */
export async function publish(t: TestDatabase, ta: TestApp, run: number | (() => Promise<boolean>)): Promise<void> {
  const { config, log, vault, media } = ta.deps;
  const { http } = createOutbound({ config, db: t.dbs.worker, log });
  const deps = { config, dbs: t.dbs, log, vault, media, http };
  try {
    if (typeof run === 'function') return await runPublisherUntil(deps, run);
    const done = await runPublisher(deps, { runMs: run, graceMs: 5_000 });
    if (!done.ran) throw new Error('another publisher run holds the lock');
  } finally {
    await http.close();
  }
}

/** Makes every demo started so far older, so that a test can start more than ten in a minute. */
export async function ageGuests(t: Pick<TestDatabase, 'dbs'>): Promise<void> {
  await sql`update guest set created_at = created_at - interval 5 minute`.execute(t.dbs.owner);
}

/** Moves the end of a guest's demo to now (or `minutes` from now), as if the 24 hours had passed. */
export async function endGuestAt(t: Pick<TestDatabase, 'dbs'>, userId: string, minutes = 0): Promise<void> {
  await sql`update guest set expires_at = now(3) + interval ${minutes} minute where email = (select email from user where id = ${userId})`.execute(t.dbs.owner);
}
