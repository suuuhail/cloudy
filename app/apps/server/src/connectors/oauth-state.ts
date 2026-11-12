/**
 * OAuth authorization-code helpers shared by the connectors that sign in on a platform's consent
 * screen (YouTube, LinkedIn). Pure functions; the state row is stored by api/routes/connect.ts
 * (server-side, session-bound, 10 minutes).
 *
 * - `state`: 128 random bits, base64url. Only its SHA-256 is stored, so a database read does not
 *   reveal a usable state value.
 * - PKCE (for platforms that support it): a 256-bit `code_verifier` (43 base64url characters,
 *   RFC 7636 §4.1) and its S256 `code_challenge`.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ConnectorId } from '@cloudclipp/shared';

/** State expires after 10 minutes. */
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;
/** 128-bit state. */
export const OAUTH_STATE_BYTES = 16;

export function base64url(buf: Buffer): string {
  return buf.toString('base64url');
}

export function hashState(state: string): string {
  return createHash('sha256').update(state, 'utf8').digest('hex');
}

/** A fresh state value and the hash to store. */
export function createOAuthState(): { state: string; stateHash: string } {
  const state = base64url(randomBytes(OAUTH_STATE_BYTES));
  return { state, stateHash: hashState(state) };
}

/** Shape check before hashing a state that came back in a query string. */
export function isWellFormedState(state: string | undefined): state is string {
  return typeof state === 'string' && /^[A-Za-z0-9_-]{22}$/.test(state);
}

/** RFC 7636 S256: BASE64URL(SHA256(ASCII(code_verifier))). */
export function pkceChallenge(codeVerifier: string): string {
  return base64url(createHash('sha256').update(codeVerifier, 'ascii').digest());
}

export function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = base64url(randomBytes(32));
  return { codeVerifier, codeChallenge: pkceChallenge(codeVerifier) };
}

/** Constant-time comparison of two hex hashes. */
export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/**
 * What the connect routes need to know about one platform's sign-in. Each OAuth connector exports
 * one from its own folder, so the routes hold no platform branches (connectors.md).
 */
export interface OAuthFlow {
  connectorId: ConnectorId;
  /** Who shows the consent screen, for messages: "Google", "LinkedIn". */
  provider: string;
  /** Whether the platform supports PKCE. When false, no challenge is sent and no verifier is kept. */
  pkce: boolean;
  /** `{APP_URL}/api/connect/<id>/callback` */
  redirectUri(appUrl: string): string;
  authorizeUrl(input: { clientId: string; redirectUri: string; state: string; codeChallenge?: string }): string;
  /** `error` values on the callback that mean the person backed out. */
  cancelledErrors: readonly string[];
}
