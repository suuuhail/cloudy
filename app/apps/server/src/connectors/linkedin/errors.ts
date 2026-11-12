/**
 * LinkedIn error-mapping table (connectors.md §4, platforms/linkedin.md §8, engine.md §9).
 *
 * REST error body: `{ "status", "code"?, "message", "serviceErrorCode"? }`.
 * OAuth token endpoint body: `{ "error": "invalid_request", "error_description": "…" }` (the string
 * is matched as `code`).
 *
 * Rows match on the OAuth code or the HTTP status and LinkedIn's `code`. One row uses a documented
 * message pattern: LinkedIn refuses a repeat of the same content with 422 "Content is a duplicate
 * of {urn}" and gives no structured code for it. There is no generic 422 row, so that pattern is
 * reached; any other 422 becomes the standard unmapped validation error.
 *
 * This is the only file of the connector that may look inside error text.
 */
import { nextMidnightInZone } from '@cloudclipp/shared/connectors-extra/index';
import { matchErrorTable, unmappedClientError, type ErrorFacts, type ErrorRow } from '../error-table';
import type { HttpResponse } from '../http';

/** LinkedIn's daily limits reset at midnight UTC (spec §7). */
export const LINKEDIN_QUOTA_RESET_TZ = 'UTC';

const MSG = {
  redirect: 'The redirect URL is not registered on your LinkedIn app, or the sign-in took too long. Add the one shown in Settings → Platform apps, then start again.',
  client: 'LinkedIn refused the client ID or secret. Check Settings → Platform apps → LinkedIn.',
  code: 'LinkedIn refused the sign-in code. Start again from Channels.',
  expired: 'LinkedIn sign-in expired or was withdrawn. Reconnect the channel.',
  permission: 'LinkedIn refused: the app or this sign-in may not post. Check that your LinkedIn app has "Share on LinkedIn", then reconnect.',
  tooLong: 'LinkedIn says the text is too long.',
  processing: 'LinkedIn could not process the media file.',
  uploadNotReady: 'The upload to LinkedIn was not complete; uploading again.',
  notFound: 'LinkedIn could not find something this post refers to (an uploaded image or video may have expired).',
  conflict: 'LinkedIn asked to retry; retrying.',
  duplicate: 'LinkedIn already has a post with this content, so it refused a second one.',
  version: 'LinkedIn retired the API version Cloudy is set to use. Set LINKEDIN_API_VERSION to a current version (YYYYMM).',
  rateLimited: "LinkedIn's daily limit was reached; waiting for it to reset.",
  trouble: 'LinkedIn is having trouble; retrying.',
} as const;

export const errorTable: readonly ErrorRow[] = [
  // --- OAuth token endpoint
  { match: { code: 'invalid_redirect_uri' }, kind: 'validation', field: 'redirectUri', userMessage: MSG.redirect, retryable: false },
  { match: { code: ['invalid_client', 'invalid_client_id', 'unauthorized_client'] }, kind: 'permission_missing', userMessage: MSG.client, retryable: false },
  { match: { code: ['invalid_request', 'invalid_grant'] }, kind: 'validation', userMessage: MSG.code, retryable: false },

  // --- auth
  { match: { status: 401 }, kind: 'auth_expired', userMessage: MSG.expired, retryable: true },
  { match: { status: 403 }, kind: 'permission_missing', userMessage: MSG.permission, retryable: false },

  // --- request and media
  { match: { status: 400, code: 'FIELD_LENGTH_TOO_LONG' }, kind: 'validation', field: 'text', userMessage: MSG.tooLong, retryable: false },
  { match: { status: 400, code: 'MEDIA_ASSET_PROCESSING_FAILED' }, kind: 'media_rejected', rule: 'media.processing', userMessage: MSG.processing, retryable: false },
  { match: { status: 400, code: ['MEDIA_ASSET_WAITING_UPLOAD', 'EXPIRED_UPLOAD_URL'] }, kind: 'transient', userMessage: MSG.uploadNotReady, retryable: true },
  { match: { status: 404 }, kind: 'validation', userMessage: MSG.notFound, retryable: false },
  { match: { status: 409 }, kind: 'transient', userMessage: MSG.conflict, retryable: true },
  { match: { status: 426 }, kind: 'validation', userMessage: MSG.version, retryable: false },

  // --- limits
  { match: { status: 429 }, kind: 'rate_limited', userMessage: MSG.rateLimited, retryable: true },

  // --- server errors (the caller turns a 5xx answer to the post call into unknown)
  { match: { status: { min: 500, max: 599 } }, kind: 'transient', userMessage: MSG.trouble, retryable: true },

  // --- last resort: a documented message pattern
  { match: { status: 422, messagePattern: /duplicate/i }, kind: 'policy_blocked', userMessage: MSG.duplicate, retryable: false },
];

export interface LinkedinErrorFacts extends ErrorFacts {
  /** False when the body had no recognisable LinkedIn error fields. */
  parsed: boolean;
}

/** Facts from a REST error or an OAuth token-endpoint error. */
export function linkedinErrorFacts(res: Pick<HttpResponse, 'status' | 'json'>): LinkedinErrorFacts {
  const facts: LinkedinErrorFacts = { status: res.status, parsed: false };
  const body = res.json;
  if (body === null || typeof body !== 'object') return facts;
  const b = body as { error?: unknown; error_description?: unknown; message?: unknown; code?: unknown; serviceErrorCode?: unknown };
  if (typeof b.error === 'string') {
    facts.parsed = true;
    facts.code = b.error;
    if (typeof b.error_description === 'string') facts.message = b.error_description;
    return facts;
  }
  if (typeof b.message === 'string') {
    facts.parsed = true;
    facts.message = b.message;
  }
  if (typeof b.code === 'string' && b.code !== '') {
    facts.parsed = true;
    facts.code = b.code;
  }
  if (typeof b.serviceErrorCode === 'number' || typeof b.serviceErrorCode === 'string') {
    facts.parsed = true;
    facts.subcode = b.serviceErrorCode;
  }
  return facts;
}

export interface LinkedinErrorClass {
  row: ErrorRow;
  facts: LinkedinErrorFacts;
  mapped: boolean;
  /** rate_limited: Retry-After when given, otherwise the next midnight UTC. */
  retryAt?: Date;
  /** `status/code` for the ledger. */
  platformCode?: string;
}

export function classifyLinkedinError(res: Pick<HttpResponse, 'status' | 'json' | 'retryAfter'>, now: Date): LinkedinErrorClass {
  const facts = linkedinErrorFacts(res);
  const hit = matchErrorTable(errorTable, facts);
  const out: LinkedinErrorClass = { row: hit ?? unmappedClientError(facts), facts, mapped: hit !== undefined };
  if (out.row.kind === 'rate_limited') out.retryAt = res.retryAfter ?? nextMidnightInZone(now, LINKEDIN_QUOTA_RESET_TZ);
  const code = facts.code ?? facts.subcode;
  out.platformCode = code !== undefined ? `${res.status}/${code}` : String(res.status);
  return out;
}

/** The message shown to the owner. Refusals of the content also carry what LinkedIn said. */
export function linkedinUserMessage(c: LinkedinErrorClass): string {
  const explain = c.mapped && (c.row.kind === 'validation' || c.row.kind === 'policy_blocked' || c.row.kind === 'media_rejected');
  return explain && c.facts.message ? `${c.row.userMessage} LinkedIn says: ${c.facts.message}` : c.row.userMessage;
}
