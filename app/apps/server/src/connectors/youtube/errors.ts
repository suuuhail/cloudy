/**
 * YouTube error-mapping table (connectors.md §4, platforms/youtube.md §6, engine.md §9).
 *
 * Data API error body: `{ "error": { "code", "message", "errors": [ { "reason", "domain", "message" } ] } }`.
 * OAuth token endpoint body: `{ "error": "invalid_grant", "error_description": "…" }` (the string is
 * matched as `code`).
 *
 * Rows match on HTTP status, then on the structured `errors[].reason` / OAuth error code. There are
 * no message-pattern rows: every documented case has a structured reason. Per Google's videos.insert
 * reference (checked 2026-11-11), `uploadLimitExceeded` is a 400, so that row matches the reason at
 * any status.
 *
 * This is the only file of the connector that may look inside error text.
 */
import { YOUTUBE_QUOTA_RESET_TZ, nextMidnightInZone } from '@cloudclipp/shared/connectors-extra/index';
import { matchErrorTable, unmappedClientError, type ErrorFacts, type ErrorRow } from '../error-table';
import type { HttpResponse } from '../http';

const MSG = {
  expired: 'YouTube sign-in expired. Reconnect the channel.',
  revoked: 'Google revoked access (or the 7-day Testing limit passed). Reconnect, and move the app to In production.',
  quota: 'YouTube API daily quota used up.',
  uploadLimit: "This channel hit YouTube's upload limit.",
  rateLimited: 'YouTube rate limit; retrying automatically.',
  permission: 'Missing youtube.upload permission. Reconnect.',
  trouble: 'YouTube is having trouble; retrying.',
} as const;

export const errorTable: readonly ErrorRow[] = [
  // --- OAuth token endpoint
  { match: { code: 'invalid_grant' }, kind: 'auth_revoked', userMessage: MSG.revoked, retryable: false },
  {
    match: { code: ['invalid_client', 'unauthorized_client'] },
    kind: 'permission_missing',
    userMessage: 'Google refused the client ID or secret. Check Settings → Platform apps → YouTube.',
    retryable: false,
  },
  {
    match: { code: 'redirect_uri_mismatch' },
    kind: 'validation',
    field: 'redirectUri',
    userMessage: 'The redirect URI is not registered on your Google OAuth client. Add the one shown in Settings → Platform apps.',
    retryable: false,
  },

  // --- auth
  { match: { status: 401 }, kind: 'auth_expired', userMessage: MSG.expired, retryable: true },
  { match: { reason: ['authError', 'invalidCredentials'] }, kind: 'auth_expired', userMessage: MSG.expired, retryable: true },

  // --- quota and rate limits
  { match: { status: 403, reason: ['quotaExceeded', 'dailyLimitExceeded'] }, kind: 'quota_exhausted', userMessage: MSG.quota, retryable: true },
  { match: { reason: 'uploadLimitExceeded' }, kind: 'quota_exhausted', userMessage: MSG.uploadLimit, retryable: true },
  { match: { status: 403, reason: ['rateLimitExceeded', 'userRateLimitExceeded'] }, kind: 'rate_limited', userMessage: MSG.rateLimited, retryable: true },
  { match: { status: 429 }, kind: 'rate_limited', userMessage: MSG.rateLimited, retryable: true },

  // --- permissions
  { match: { status: 403, reason: ['forbidden', 'insufficientPermissions'] }, kind: 'permission_missing', userMessage: MSG.permission, retryable: false },

  // --- request validation (field from the reason)
  { match: { status: 400, reason: 'invalidTitle' }, kind: 'validation', field: 'title', userMessage: 'YouTube refused the title.', retryable: false },
  { match: { status: 400, reason: 'invalidDescription' }, kind: 'validation', field: 'description', userMessage: 'YouTube refused the description.', retryable: false },
  { match: { status: 400, reason: 'invalidTags' }, kind: 'validation', field: 'tags', userMessage: 'YouTube refused the tags.', retryable: false },
  { match: { status: 400, reason: 'invalidCategoryId' }, kind: 'validation', field: 'categoryId', userMessage: 'YouTube refused the category.', retryable: false },
  { match: { status: 400, reason: 'invalidPublishAt' }, kind: 'validation', field: 'publishAt', userMessage: 'YouTube refused the scheduled publish time.', retryable: false },
  { match: { status: 400, reason: 'invalidVideoMetadata' }, kind: 'validation', userMessage: 'YouTube refused the video details.', retryable: false },
  { match: { status: 400, reason: 'mediaBodyRequired' }, kind: 'validation', field: 'media', userMessage: 'YouTube received no video content.', retryable: false },
  { match: { status: 403, reason: 'forbiddenPrivacySetting' }, kind: 'validation', field: 'privacy', userMessage: 'YouTube refused the privacy setting.', retryable: false },
  { match: { status: 403, reason: 'forbiddenLicenseSetting' }, kind: 'validation', userMessage: 'YouTube refused the license setting.', retryable: false },

  // --- server errors (before an irreversible step: transient; the caller turns final-chunk 5xx into unknown)
  { match: { status: { min: 500, max: 599 } }, kind: 'transient', userMessage: MSG.trouble, retryable: true },
];

export interface YoutubeErrorFacts extends ErrorFacts {
  /** False when the body had no recognisable Google error object. */
  parsed: boolean;
}

/** Facts from a Data API error or an OAuth token-endpoint error. */
export function youtubeErrorFacts(res: Pick<HttpResponse, 'status' | 'json'>): YoutubeErrorFacts {
  const facts: YoutubeErrorFacts = { status: res.status, parsed: false };
  const body = res.json;
  if (body === null || typeof body !== 'object') return facts;
  const err = (body as { error?: unknown }).error;
  if (typeof err === 'string') {
    // OAuth: { error: 'invalid_grant', error_description }
    facts.parsed = true;
    facts.code = err;
    const desc = (body as { error_description?: unknown }).error_description;
    if (typeof desc === 'string') facts.message = desc;
    return facts;
  }
  if (err === null || typeof err !== 'object') return facts;
  facts.parsed = true;
  const e = err as { code?: unknown; message?: unknown; errors?: unknown; status?: unknown };
  if (typeof e.message === 'string') facts.message = e.message;
  if (Array.isArray(e.errors)) {
    const reasons = e.errors
      .map((x: unknown) => (x !== null && typeof x === 'object' ? (x as { reason?: unknown }).reason : undefined))
      .filter((r): r is string => typeof r === 'string');
    if (reasons.length) facts.reasons = reasons;
  }
  if (typeof e.status === 'string') facts.subcode = e.status; // e.g. PERMISSION_DENIED (informational)
  return facts;
}

export interface YoutubeErrorClass {
  row: ErrorRow;
  facts: YoutubeErrorFacts;
  mapped: boolean;
  /** quota_exhausted: next Pacific midnight; rate_limited: Retry-After when given. */
  retryAt?: Date;
  /** First reason or OAuth code, for the ledger. */
  platformCode?: string;
}

export function classifyYoutubeError(res: Pick<HttpResponse, 'status' | 'json' | 'retryAfter'>, now: Date): YoutubeErrorClass {
  const facts = youtubeErrorFacts(res);
  const hit = matchErrorTable(errorTable, facts);
  const out: YoutubeErrorClass = { row: hit ?? unmappedClientError({ ...facts, ...(facts.reasons?.[0] ? { code: facts.reasons[0] } : {}) }), facts, mapped: hit !== undefined };
  if (out.row.kind === 'quota_exhausted') out.retryAt = nextMidnightInZone(now, YOUTUBE_QUOTA_RESET_TZ);
  if (out.row.kind === 'rate_limited' && res.retryAfter) out.retryAt = res.retryAfter;
  const code = facts.reasons?.[0] ?? (typeof facts.code === 'string' ? facts.code : undefined);
  out.platformCode = code ? `${res.status}/${code}` : String(res.status);
  return out;
}

export function youtubeUserMessage(c: YoutubeErrorClass): string {
  if (c.mapped && c.row.kind === 'validation' && c.facts.message) return `${c.row.userMessage} YouTube says: ${c.facts.message}`;
  return c.row.userMessage;
}
