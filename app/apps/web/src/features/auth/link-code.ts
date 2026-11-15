/**
 * The code of an invite or password reset link (ADR 0009): what follows `#` in `/join#…` and
 * `/reset-password#…`. It is 43 characters of base64url; anything else is not a code.
 */
export function linkCodeFromHash(hash: string): string | null {
  const code = hash.startsWith('#') ? hash.slice(1) : hash;
  return /^[A-Za-z0-9_-]{43}$/.test(code) ? code : null;
}
