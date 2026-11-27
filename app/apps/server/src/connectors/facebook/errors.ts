/**
 * Facebook error-mapping table (connectors.md §4, platforms/facebook.md §6, engine.md §9).
 *
 * Error body (Meta's error-handling guide): `{ "error": { "message", "type", "code", "error_subcode",
 * "error_user_msg", "fbtrace_id" } }`. Rows match on HTTP status, then the structured `code` /
 * `error_subcode` (the error `type`, e.g. `OAuthException`, as a `reason`). The first matching
 * structured row wins, so sub-code rows come before their code rows.
 *
 * Codes and meanings follow Meta's error-handling guide (190 with 458/459/460/463/464/467/492, 368,
 * 506, 4/17/32/613, 80001, 10, 200-299, 1, 2) and the Reels publishing guide (1363040, 1363127,
 * 1363128, 1363129, 6000), read 2026-11-27. Meta documents the four reel errors with no sub-code, so
 * they are matched as codes and as sub-codes (VERIFY with real answers).
 *
 * This is the only file of the connector that may look inside error text.
 */
import { matchErrorTable, unmappedClientError, type ErrorFacts, type ErrorRow } from '../error-table';
import type { HttpResponse } from '../http';

export interface FacebookErrorRow extends ErrorRow {
  /**
   * The answer does not prove that nothing happened. After the irreversible call such a row means
   * `unknown` -> reconcile, never `rejected`.
   */
  ambiguousAfterSend?: boolean;
}

const RATE_LIMIT_RETRY_SECONDS = 15 * 60; // spec §6: Retry-After, else 15 min

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

const MSG = {
  revoked: 'Facebook access expired or was revoked. Paste a new token.',
  noRole: 'Your Facebook account no longer has a role on this Page. Reconnect with an account that manages it.',
  permission: 'The Meta app is missing a Page permission (pages_manage_posts).',
  rateLimited: 'Facebook rate limit; retrying automatically.',
  trouble: 'Facebook is having trouble; retrying.',
} as const;

/** The reel rules Meta checks (Reels publishing guide), each as a code and as a sub-code. */
const REEL_RULES: readonly { code: number; rule: string; message: string }[] = [
  { code: 1363040, rule: 'video.aspect.range', message: 'Facebook reels must be between 9:16 and 16:9.' },
  { code: 1363127, rule: 'video.resolution.min', message: 'Facebook reels need at least 540 × 960 pixels.' },
  { code: 1363128, rule: 'video.duration', message: 'Facebook reels must be 3 to 90 seconds long.' },
  { code: 1363129, rule: 'video.fps', message: 'Facebook reels need 24 to 60 frames per second.' },
];

export const errorTable: readonly FacebookErrorRow[] = [
  // --- auth (the Page-role sub-code before the plain 190 row)
  { match: { code: 190, subcode: 492 }, kind: 'auth_revoked', userMessage: MSG.noRole, retryable: false },
  { match: { code: 190 }, kind: 'auth_revoked', userMessage: MSG.revoked, retryable: false },
  { match: { status: 401, reason: 'OAuthException' }, kind: 'auth_revoked', userMessage: MSG.revoked, retryable: false },

  // --- policy and duplicates
  { match: { code: 368 }, kind: 'policy_blocked', userMessage: 'Facebook has temporarily blocked this Page from posting for a policy reason.', retryable: false },
  { match: { code: 506 }, kind: 'validation', field: 'text', userMessage: 'Facebook refused a duplicate post. Change the text and try again.', retryable: false },

  // --- rate limits
  { match: { code: [4, 17, 32, 613, 80001] }, kind: 'rate_limited', userMessage: MSG.rateLimited, retryable: true },
  { match: { status: 429 }, kind: 'rate_limited', userMessage: MSG.rateLimited, retryable: true },

  // --- permissions
  { match: { code: [10, ...range(200, 299)] }, kind: 'permission_missing', userMessage: MSG.permission, retryable: false },

  // --- reels (codes, then the same numbers as sub-codes)
  ...REEL_RULES.map((r): FacebookErrorRow => ({ match: { code: r.code }, kind: 'media_rejected', rule: r.rule, userMessage: r.message, retryable: false })),
  ...REEL_RULES.map((r): FacebookErrorRow => ({ match: { subcode: r.code }, kind: 'media_rejected', rule: r.rule, userMessage: r.message, retryable: false })),
  { match: { code: 6000 }, kind: 'media_rejected', rule: 'video.upload', userMessage: 'Facebook could not process the video file.', retryable: false },

  // --- invalid parameter
  { match: { code: 100 }, kind: 'validation', userMessage: 'Facebook refused the request.', retryable: false },

  // --- temporary / unknown platform errors
  { match: { code: [1, 2] }, kind: 'transient', userMessage: MSG.trouble, retryable: true, ambiguousAfterSend: true },
  { match: { status: { min: 500, max: 599 } }, kind: 'transient', userMessage: MSG.trouble, retryable: true, ambiguousAfterSend: true },
];

interface GraphError {
  code?: unknown;
  error_subcode?: unknown;
  type?: unknown;
  message?: unknown;
  error_user_msg?: unknown;
}

function graphError(json: unknown): GraphError | null {
  if (json === null || typeof json !== 'object') return null;
  const e = (json as { error?: unknown }).error;
  if (e === null || typeof e !== 'object') return null;
  return e as GraphError;
}

/** Graph error facts from a response (`parsed` is false when the body has no Graph error object). */
export function facebookErrorFacts(res: Pick<HttpResponse, 'status' | 'json'>): ErrorFacts & { parsed: boolean; userText?: string } {
  const err = graphError(res.json);
  if (!err) return { status: res.status, parsed: false };
  const facts: ErrorFacts & { parsed: boolean; userText?: string } = { status: res.status, parsed: true };
  if (typeof err.code === 'number' || typeof err.code === 'string') facts.code = err.code;
  if (typeof err.error_subcode === 'number' || typeof err.error_subcode === 'string') facts.subcode = err.error_subcode;
  if (typeof err.type === 'string') facts.reasons = [err.type];
  if (typeof err.message === 'string') facts.message = err.message;
  if (typeof err.error_user_msg === 'string' && err.error_user_msg.trim() !== '') facts.userText = err.error_user_msg;
  return facts;
}

function findRow(facts: ErrorFacts): FacebookErrorRow | undefined {
  const hit = matchErrorTable(errorTable, facts);
  return hit === undefined ? undefined : errorTable.find((r) => r === hit);
}

export interface FacebookErrorClass {
  /** The row that matched; an unmapped 4xx gets the engine.md §9 validation row. */
  row: FacebookErrorRow;
  facts: ErrorFacts & { parsed: boolean; userText?: string };
  /** True when a table row matched (false: unmapped). */
  mapped: boolean;
  /** rate_limited: Retry-After or +15 min. */
  retryAt?: Date;
  /** `code/subcode` for the ledger. */
  platformCode?: string;
}

/** Classifies a non-2xx Facebook response. */
export function classifyFacebookError(res: Pick<HttpResponse, 'status' | 'json' | 'retryAfter'>, now: Date): FacebookErrorClass {
  const facts = facebookErrorFacts(res);
  const row = findRow(facts);
  const out: FacebookErrorClass = { row: row ?? unmappedClientError(facts), facts, mapped: row !== undefined };
  if (out.row.kind === 'rate_limited') out.retryAt = res.retryAfter ?? new Date(now.getTime() + RATE_LIMIT_RETRY_SECONDS * 1000);
  const code = [facts.code, facts.subcode].filter((v) => v !== undefined).join('/');
  if (code !== '') out.platformCode = code;
  return out;
}

/** User-facing message: the row's message, plus Meta's own text for validation and media errors. */
export function facebookUserMessage(c: FacebookErrorClass): string {
  if (!c.mapped) return c.row.userMessage;
  const platformText = c.facts.userText ?? c.facts.message;
  if ((c.row.kind === 'validation' || c.row.kind === 'media_rejected') && platformText) return `${c.row.userMessage} Facebook says: ${platformText}`;
  return c.row.userMessage;
}

/** The object no longer exists: a 404, or Graph's code 100 / sub-code 33 ("… does not exist …"). */
export function isMissingObject(res: Pick<HttpResponse, 'status' | 'json'>): boolean {
  if (res.status === 404) return true;
  const f = facebookErrorFacts(res);
  if (!f.parsed) return false;
  if (String(f.code) === '100' && String(f.subcode) === '33') return true;
  return f.message !== undefined && /does not exist/i.test(f.message);
}

/**
 * Graph's code 100 (invalid parameter, or a field or edge the object does not have). connect(): a
 * Page has no `accounts` edge, so `/me/accounts` with a Page token answers this, and the caller then
 * reads `/me` to see whether the token is a Page's (spec §2). verify(): a photo has no `status` field.
 */
export function isInvalidParameter(res: Pick<HttpResponse, 'status' | 'json'>): boolean {
  const f = facebookErrorFacts(res);
  return f.parsed && String(f.code) === '100' && !isMissingObject(res);
}
