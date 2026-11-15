/**
 * Helpers for the invited-user tests (ADR 0009): the owner makes invites, people sign up and in.
 *
 * Better Auth limits sign-ups to 5 and sign-ins to 10 a minute, in one map for the whole process
 * (without a trusted client address every request shares one bucket per path). Vitest gives
 * each test file its own modules, so a file that keeps under those numbers is never refused:
 * that is why these tests are spread over several files.
 */
import { expect } from 'vitest';
import { jsonInit, type TestApp } from './fixtures';

export interface MadeInvite {
  id: string;
  /** The part of the link after `#`. */
  code: string;
  link: string;
}

/** The owner makes an invite through the API. */
export async function makeInvite(ta: TestApp, ownerCookie: string, note?: string): Promise<MadeInvite> {
  const res = await ta.app.request('/api/invites', jsonInit(ta.deps, 'POST', note ? { note } : {}, ownerCookie));
  expect(res.status).toBe(201);
  const body = (await res.json()) as { invite: { id: string }; link: string };
  const link = new URL(body.link);
  expect(link.pathname).toBe('/join');
  return { id: body.invite.id, code: link.hash.slice(1), link: body.link };
}

export function signIn(ta: TestApp, email: string, password = 'correct-horse-battery'): Promise<Response> {
  return Promise.resolve(ta.app.request('/api/auth/sign-in/email', jsonInit(ta.deps, 'POST', { email, password })));
}

export interface MeView {
  user: { id: string };
  workspace: { id: string };
  isOwner: boolean;
  storage: { usedBytes: number; limitMb: number | null };
}

export async function meOf(ta: TestApp, cookie: string): Promise<MeView> {
  const res = await ta.app.request('/api/me', { headers: { cookie } });
  expect(res.status).toBe(200);
  return (await res.json()) as MeView;
}

/** The `code` of a problem answer. */
export async function problemCode(res: Response): Promise<string | undefined> {
  return ((await res.json()) as { code?: string }).code;
}
