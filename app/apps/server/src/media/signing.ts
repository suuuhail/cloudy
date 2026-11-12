/**
 * Signed, expiring media tokens for `GET /m/:token` on the media listener (first-run.md §8, §10).
 *
 *   token = base64url(payload) "." base64url(HMAC-SHA256(key, "cc-media-url/v1" || payload)[0..16])
 *   payload = version(1) | workspace uuid(16) | asset uuid(16) | flags(1) | [rendition uuid(16)] | expiry unix s (uint40)
 *
 * The key is `vault.deriveKey('media-url')` (HKDF from the KEK): changing the KEK invalidates every
 * outstanding URL. The token carries ids only (no secrets); the HMAC makes it unforgeable and the
 * expiry bounds its life (default 24 h).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface MediaTokenClaims {
  workspaceId: string;
  assetId: string;
  renditionId: string | null;
  expiresAt: Date;
}

const VERSION = 1;
const DOMAIN = Buffer.from('cc-media-url/v1', 'utf8');
const TAG_BYTES = 16;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const MAX_TOKEN_LENGTH = 256;
/** Upper bound of a TTL (a week); the default is 24 h. */
export const MAX_MEDIA_URL_TTL_SECONDS = 7 * 24 * 3600;

function uuidToBytes(id: string): Buffer {
  if (!UUID_RE.test(id)) throw new Error('invalid uuid');
  return Buffer.from(id.replace(/-/g, ''), 'hex');
}

function bytesToUuid(b: Buffer): string {
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function tag(key: Buffer, payload: Buffer): Buffer {
  return createHmac('sha256', key).update(DOMAIN).update(payload).digest().subarray(0, TAG_BYTES);
}

export function signMediaToken(key: Buffer, claims: MediaTokenClaims): string {
  const exp = Math.floor(claims.expiresAt.getTime() / 1000);
  if (!Number.isSafeInteger(exp) || exp <= 0 || exp >= 2 ** 40) throw new Error('invalid expiry');
  const parts = [Buffer.from([VERSION]), uuidToBytes(claims.workspaceId), uuidToBytes(claims.assetId)];
  if (claims.renditionId) parts.push(Buffer.from([1]), uuidToBytes(claims.renditionId));
  else parts.push(Buffer.from([0]));
  const expBuf = Buffer.alloc(5);
  expBuf.writeUIntBE(exp, 0, 5);
  parts.push(expBuf);
  const payload = Buffer.concat(parts);
  return `${payload.toString('base64url')}.${tag(key, payload).toString('base64url')}`;
}

/**
 * Verifies a token. Returns null when it is malformed, its HMAC does not match (tampered or signed
 * with another key) or it has expired. Never throws.
 */
export function verifyMediaToken(key: Buffer, token: string, now: Date): MediaTokenClaims | null {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const p64 = token.slice(0, dot);
  const t64 = token.slice(dot + 1);
  if (!B64URL_RE.test(p64) || !B64URL_RE.test(t64)) return null;
  const payload = Buffer.from(p64, 'base64url');
  const given = Buffer.from(t64, 'base64url');
  // Canonical encoding only (no alternative spellings of the same bytes).
  if (payload.toString('base64url') !== p64 || given.toString('base64url') !== t64) return null;
  if (given.length !== TAG_BYTES) return null;
  if (!timingSafeEqual(given, tag(key, payload))) return null;

  if (payload[0] !== VERSION) return null;
  const flags = payload[33];
  const expected = flags === 1 ? 1 + 16 + 16 + 1 + 16 + 5 : flags === 0 ? 1 + 16 + 16 + 1 + 5 : -1;
  if (payload.length !== expected) return null;
  const workspaceId = bytesToUuid(payload.subarray(1, 17));
  const assetId = bytesToUuid(payload.subarray(17, 33));
  const renditionId = flags === 1 ? bytesToUuid(payload.subarray(34, 50)) : null;
  const exp = payload.readUIntBE(payload.length - 5, 5);
  const expiresAt = new Date(exp * 1000);
  if (expiresAt.getTime() <= now.getTime()) return null;
  return { workspaceId, assetId, renditionId, expiresAt };
}
