/**
 * Sandbox error-mapping table (connectors.md §4): the fake platform answers
 * `{ "error": { "code", "message", "field"? } }` with an HTTP status. Rows match on status, then the
 * structured `code`, and last on a documented message pattern.
 *
 * Note: a 5xx on a commit-like call is NOT mapped here: the request may have been processed, so the
 * connector reports `unknown` (engine.md §9). These rows apply to calls that create nothing
 * irreversible (prepare, reads).
 */
import type { HttpResponse } from '../http';
import { matchErrorTable, unmappedClientError, type ErrorFacts, type ErrorRow, type ErrorTable } from '../error-table';

export const errorTable: ErrorTable = [
  { match: { status: 401 }, kind: 'auth_expired', userMessage: 'The Sandbox sign-in expired.', retryable: true },
  { match: { status: 403, code: 'forbidden' }, kind: 'permission_missing', userMessage: 'The Sandbox account is missing a permission.', retryable: false },
  { match: { status: 403, code: 'policy' }, kind: 'policy_blocked', userMessage: 'The Sandbox refused this post (policy).', retryable: false },
  { match: { status: 429, code: 'quota' }, kind: 'quota_exhausted', userMessage: 'The Sandbox daily limit is used up.', retryable: true },
  { match: { status: 429 }, kind: 'rate_limited', userMessage: 'The Sandbox is rate limiting; retrying automatically.', retryable: true },
  { match: { status: 400, code: 'media' }, kind: 'media_rejected', userMessage: 'The Sandbox refused the media.', retryable: false, rule: 'sandbox.media' },
  { match: { status: 400, code: 'validation' }, kind: 'validation', userMessage: 'The Sandbox refused the post.', retryable: false },
  { match: { status: 410, code: 'container_expired' }, kind: 'transient', userMessage: 'The prepared Sandbox container expired; preparing again.', retryable: true },
  { match: { status: { min: 500, max: 599 }, code: 'unavailable' }, kind: 'platform_down', userMessage: 'The Sandbox is temporarily unavailable.', retryable: true },
  { match: { status: { min: 500, max: 599 } }, kind: 'transient', userMessage: 'The Sandbox had a server error.', retryable: true },
  { match: { messagePattern: /temporarily unavailable/i }, kind: 'platform_down', userMessage: 'The Sandbox is temporarily unavailable.', retryable: true },
];

/** Facts from a Sandbox error response. */
export function errorFacts(res: Pick<HttpResponse, 'status' | 'json'>): ErrorFacts {
  const body = res.json && typeof res.json === 'object' ? (res.json as Record<string, unknown>) : {};
  const err = body.error && typeof body.error === 'object' ? (body.error as Record<string, unknown>) : {};
  return {
    status: res.status,
    ...(typeof err.code === 'string' ? { code: err.code } : {}),
    ...(typeof err.message === 'string' ? { message: err.message } : {}),
  };
}

/** The table row for an error response, or the engine.md §9 unmapped-4xx fallback. */
export function mapError(res: Pick<HttpResponse, 'status' | 'json'>): ErrorRow & { platformMessage?: string; field?: string } {
  const facts = errorFacts(res);
  const row = matchErrorTable(errorTable, facts) ?? unmappedClientError(facts);
  const body = res.json && typeof res.json === 'object' ? (res.json as Record<string, unknown>) : {};
  const err = body.error && typeof body.error === 'object' ? (body.error as Record<string, unknown>) : {};
  return {
    ...row,
    ...(facts.message ? { platformMessage: facts.message } : {}),
    ...(typeof err.field === 'string' ? { field: err.field } : {}),
  };
}

/** The structured code of an error body (e.g. `record_exists`), if any. */
export function errorCode(res: Pick<HttpResponse, 'json'>): string | undefined {
  const c = errorFacts({ status: 0, json: res.json }).code;
  return typeof c === 'string' ? c : undefined;
}
