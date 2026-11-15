/**
 * Instagram error-mapping table (connectors.md §4, platforms/instagram.md §6, engine.md §9).
 *
 * Error body: `{ "error": { "message", "type", "code", "error_subcode", "fbtrace_id" } }`.
 * Rows match on HTTP status, then the structured `code` / `error_subcode` (the error `type`, e.g.
 * `OAuthException`, is matched as a `reason`), and only last on a documented message pattern.
 * The first matching structured row wins, so specific sub-code rows come before their code rows.
 *
 * Sub-codes and their meanings follow Meta's "Error Codes" reference for the Instagram Platform
 * (checked 2026-11-11): 2207042 daily publishing limit (code 9), 2207027 media not ready (code
 * 9007), 2207052 media URI could not be fetched (code 9004), 2207008 container missing or expired
 * (code 24), 2207051 suspected spam (code 4), 2207050 restricted account (code 25), 2207026
 * unsupported video (code 352), 36000/36001/36003/36004 image size/format/aspect/caption, and the
 * code 100 2207xxx parameter errors. Spec v2 §6 (Unified login, graph.facebook.com) carries them
 * over; VERIFY them against the error-codes reference for this host.
 *
 * This is the only file of the connector that may look inside error text.
 */
import { matchErrorTable, unmappedClientError, type ErrorFacts, type ErrorRow } from '../error-table';
import type { HttpResponse } from '../http';

export interface InstagramErrorRow extends ErrorRow {
  /**
   * The answer does not prove that nothing happened. After the irreversible call
   * (`media_publish`) such a row means `unknown` -> reconcile, never `rejected`.
   */
  ambiguousAfterSend?: boolean;
}

const RATE_LIMIT_RETRY_SECONDS = 15 * 60; // spec §6: Retry-After, else 15 min
/**
 * The publishing quota is a rolling 24 h window and Meta gives no reset instant. Re-check after an
 * hour (the engine moves the delivery to missed if that is past its lateness).
 */
const QUOTA_RECHECK_SECONDS = 60 * 60;

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

const MSG = {
  revoked: 'Instagram access expired or was revoked. Paste a new token.',
  permission: 'The Meta app is missing a permission (instagram_content_publish).',
  rateLimited: 'Instagram rate limit; retrying automatically.',
  quota: 'Daily Instagram publishing limit reached.',
  trouble: 'Instagram is having trouble; retrying.',
  download: "Instagram could not download the media. Check that Cloudy's media link is reachable from the internet (Settings → Media publishing).",
} as const;

export const errorTable: readonly InstagramErrorRow[] = [
  // --- auth
  { match: { code: 190 }, kind: 'auth_revoked', userMessage: MSG.revoked, retryable: false },
  { match: { status: 401, reason: 'OAuthException' }, kind: 'auth_revoked', userMessage: MSG.revoked, retryable: false },

  // --- policy (before the plain code-4 rate-limit row: 2207051 is code 4 too)
  { match: { code: 4, subcode: 2207051 }, kind: 'policy_blocked', userMessage: 'Instagram restricted this activity as suspected spam.', retryable: false },
  { match: { code: 25, subcode: 2207050 }, kind: 'policy_blocked', userMessage: 'This Instagram account is restricted and cannot publish right now.', retryable: false },

  // --- quota and rate limits
  { match: { code: 9 }, kind: 'quota_exhausted', userMessage: MSG.quota, retryable: true },
  { match: { subcode: 2207042 }, kind: 'quota_exhausted', userMessage: MSG.quota, retryable: true },
  { match: { code: [4, 17, 32, 613] }, kind: 'rate_limited', userMessage: MSG.rateLimited, retryable: true },
  { match: { status: 429 }, kind: 'rate_limited', userMessage: MSG.rateLimited, retryable: true },

  // --- permissions
  { match: { code: [10, ...range(200, 299)] }, kind: 'permission_missing', userMessage: MSG.permission, retryable: false },

  // --- container lifecycle (definite: nothing was published)
  { match: { code: 9007 }, kind: 'transient', userMessage: 'Instagram is still processing the media; retrying.', retryable: true },
  { match: { code: 24, subcode: 2207008 }, kind: 'transient', userMessage: 'The Instagram media container expired; it will be prepared again.', retryable: true },
  { match: { code: 24, subcode: 2207006 }, kind: 'validation', userMessage: 'Instagram could not find the prepared media (permission or token problem).', retryable: false },

  // --- media download (the public media URL)
  { match: { code: 9004 }, kind: 'media_rejected', rule: 'media.public_url', userMessage: MSG.download, retryable: false },
  { match: { subcode: 2207052 }, kind: 'media_rejected', rule: 'media.public_url', userMessage: MSG.download, retryable: false },
  { match: { code: -2, subcode: 2207003 }, kind: 'transient', userMessage: 'Instagram timed out downloading the media; retrying.', retryable: true },
  { match: { code: -2, subcode: 2207020 }, kind: 'transient', userMessage: 'The media link expired before Instagram fetched it; retrying.', retryable: true },
  { match: { code: [-1, -2] }, kind: 'transient', userMessage: MSG.trouble, retryable: true, ambiguousAfterSend: true },

  // --- media rules
  { match: { code: 352 }, kind: 'media_rejected', rule: 'video.format', userMessage: 'Instagram does not support this video format.', retryable: false },
  { match: { code: 36000 }, kind: 'media_rejected', rule: 'image.size', userMessage: 'The image is too large for Instagram (max 8 MB).', retryable: false },
  { match: { code: 36001 }, kind: 'media_rejected', rule: 'image.format', userMessage: 'Instagram does not support this image format (JPEG only).', retryable: false },
  { match: { code: 36003 }, kind: 'media_rejected', rule: 'image.aspect', userMessage: 'The image aspect ratio is outside what Instagram allows (4:5 to 1.91:1).', retryable: false },
  { match: { code: 36004 }, kind: 'validation', field: 'caption', userMessage: 'The caption is too long for Instagram.', retryable: false },
  { match: { code: 1, subcode: 2207057 }, kind: 'validation', field: 'thumbOffsetMs', userMessage: 'The cover frame offset is outside the video.', retryable: false },

  // --- code 100 (invalid parameter): specific sub-codes, then the media sub-codes, then the rest
  { match: { code: 100, subcode: 2207028 }, kind: 'validation', field: 'media', userMessage: 'Instagram refused the number of carousel items.', retryable: false },
  { match: { code: 100, subcode: 2207040 }, kind: 'validation', field: 'caption', userMessage: 'Too many @mentions for Instagram (at most 20).', retryable: false },
  { match: { code: 100, subcode: [2207035, 2207036, 2207037] }, kind: 'validation', userMessage: 'Instagram refused the product tags.', retryable: false },
  { match: { code: 100, subcode: 2207023 }, kind: 'media_rejected', rule: 'media.type', userMessage: 'Instagram does not recognise this media type.', retryable: false },
  { match: { code: 100, subcode: [2207001, 2207004, 2207005, 2207009, 2207010, 2207026, 2207032, 2207053] }, kind: 'media_rejected', rule: 'media', userMessage: 'Instagram rejected the media.', retryable: false },
  { match: { code: 100 }, kind: 'validation', userMessage: 'Instagram refused the request.', retryable: false },

  // --- temporary / unknown platform errors
  { match: { code: [1, 2] }, kind: 'transient', userMessage: MSG.trouble, retryable: true, ambiguousAfterSend: true },
  { match: { status: { min: 500, max: 599 } }, kind: 'transient', userMessage: MSG.trouble, retryable: true, ambiguousAfterSend: true },
  // No message-pattern rows: every documented case above has a structured code. The documented text
  // matches are isMissingObject() ("does not exist", spec §4 verify) and isNotProfessionalAccount()
  // (spec §2) below.
];

/** Graph error facts from a response (`parsed` is false when the body has no Graph error object). */
export function instagramErrorFacts(res: Pick<HttpResponse, 'status' | 'json'>): ErrorFacts & { parsed: boolean } {
  const err = graphError(res.json);
  if (!err) return { status: res.status, parsed: false };
  const facts: ErrorFacts & { parsed: boolean } = { status: res.status, parsed: true };
  if (typeof err.code === 'number' || typeof err.code === 'string') facts.code = err.code;
  if (typeof err.error_subcode === 'number' || typeof err.error_subcode === 'string') facts.subcode = err.error_subcode;
  if (typeof err.type === 'string') facts.reasons = [err.type];
  if (typeof err.message === 'string') facts.message = err.message;
  return facts;
}

function graphError(json: unknown): { code?: unknown; error_subcode?: unknown; type?: unknown; message?: unknown } | null {
  if (json === null || typeof json !== 'object') return null;
  const e = (json as { error?: unknown }).error;
  if (e === null || typeof e !== 'object') return null;
  return e as { code?: unknown; error_subcode?: unknown; type?: unknown; message?: unknown };
}

function findRow(facts: ErrorFacts): InstagramErrorRow | undefined {
  const hit = matchErrorTable(errorTable, facts);
  return hit === undefined ? undefined : errorTable.find((r) => r === hit);
}

export interface InstagramErrorClass {
  /** The row that matched; an unmapped 4xx gets the engine.md §9 validation row. */
  row: InstagramErrorRow;
  facts: ErrorFacts & { parsed: boolean };
  /** True when a table row matched (false: unmapped). */
  mapped: boolean;
  /** rate_limited: Retry-After or +15 min; quota_exhausted: next re-check. */
  retryAt?: Date;
  /** `code/subcode` for the ledger. */
  platformCode?: string;
}

/** Classifies a non-2xx Instagram response. */
export function classifyInstagramError(res: Pick<HttpResponse, 'status' | 'json' | 'retryAfter'>, now: Date): InstagramErrorClass {
  const facts = instagramErrorFacts(res);
  const row = findRow(facts);
  const out: InstagramErrorClass = { row: row ?? unmappedClientError(facts), facts, mapped: row !== undefined };
  if (out.row.kind === 'rate_limited') out.retryAt = res.retryAfter ?? new Date(now.getTime() + RATE_LIMIT_RETRY_SECONDS * 1000);
  if (out.row.kind === 'quota_exhausted') out.retryAt = new Date(now.getTime() + QUOTA_RECHECK_SECONDS * 1000);
  const code = [facts.code, facts.subcode].filter((v) => v !== undefined).join('/');
  if (code !== '') out.platformCode = code;
  return out;
}

/** User-facing message: the row's message, plus the platform text for validation/media errors. */
export function instagramUserMessage(c: InstagramErrorClass): string {
  if (!c.mapped) return c.row.userMessage;
  const platformText = c.facts.message;
  if ((c.row.kind === 'validation' || c.row.kind === 'media_rejected') && platformText) return `${c.row.userMessage} Instagram says: ${platformText}`;
  return c.row.userMessage;
}

/**
 * verify(): the media object no longer exists (platforms/instagram.md §4 "A 404 or 'does not
 * exist' means vanished"). Graph answers code 100 / sub-code 33 ("Unsupported get request. Object
 * with ID … does not exist …").
 */
export function isMissingObject(res: Pick<HttpResponse, 'status' | 'json'>): boolean {
  if (res.status === 404) return true;
  const f = instagramErrorFacts(res);
  if (!f.parsed) return false;
  if (String(f.code) === '100' && String(f.subcode) === '33') return true;
  return f.message !== undefined && /does not exist/i.test(f.message);
}

/**
 * connect(): Meta refuses a personal (non-professional) account with "(#10) Access is denied because
 * the instagram account type is not business or creator" (Unified login eligibility page; spec §2).
 * Code 10 alone means a missing permission, so only the documented text tells the two apart.
 */
export function isNotProfessionalAccount(res: Pick<HttpResponse, 'status' | 'json'>): boolean {
  const f = instagramErrorFacts(res);
  if (!f.parsed || String(f.code) !== '10' || f.message === undefined) return false;
  return /account type is not business or creator/i.test(f.message);
}

/**
 * Meta refused `location_id` (platforms/instagram.md §4a): "Attempting to create a container using a
 * Page that has no location data will fail with coded exception INSTAGRAM_PLATFORM_API__INVALID_LOCATION_ID."
 * Meta gives the exception name, not its number, so this is the documented text match.
 */
export function isInvalidLocation(res: Pick<HttpResponse, 'status' | 'json'>): boolean {
  if (res.status < 400) return false;
  return /INVALID_LOCATION_ID/.test(JSON.stringify(res.json ?? null));
}

/**
 * The container is gone (expired or never existed): Graph answers code 24 / 2207008, or code 100 /
 * sub-code 33 for an unknown id.
 */
export function isMissingContainer(res: Pick<HttpResponse, 'status' | 'json'>): boolean {
  const f = instagramErrorFacts(res);
  if (String(f.code) === '24' && String(f.subcode) === '2207008') return true;
  return isMissingObject(res);
}
