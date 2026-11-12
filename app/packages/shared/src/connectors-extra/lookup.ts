/**
 * Reconcile-by-lookup helpers (engine.md §10 strategy `lookup`).
 *
 * "Search the account's recent posts created after dispatched_at − 2 min. Match on a fingerprint.
 * Requires two absent reads, at +60 s and +5 min after dispatch, before concluding absent."
 *
 * Connectors have no memory between reconcile calls, so the rule is applied from the clock:
 * - before +60 s nothing is read yet (read-after-write delay): ask to be called again at +60 s;
 * - a read before +5 min can only find; when it finds nothing, ask to be called again at +5 min;
 * - only a read at or after +5 min may conclude `absent`.
 * A connector signals "call me again at T" by throwing `ConnectorError('transient', …, { retryAt: T })`.
 */

/** Matching window start: posts created at or after dispatched_at − 2 min. */
export const LOOKUP_WINDOW_BEFORE_DISPATCH_SECONDS = 120;
/** First lookup read (+60 s after dispatch). */
export const LOOKUP_FIRST_READ_SECONDS = 60;
/** Decisive lookup read (+5 min after dispatch). */
export const LOOKUP_DECISIVE_READ_SECONDS = 300;

export type LookupPlan =
  /** Too early to read: call again at `retryAt`. */
  | { action: 'wait'; retryAt: Date }
  /** Read now. `decisive`: an empty result may conclude absent; otherwise retry at `retryAt`. */
  | { action: 'read'; decisive: true }
  | { action: 'read'; decisive: false; retryAt: Date };

export function lookupPlan(dispatchedAt: Date, now: Date): LookupPlan {
  const first = new Date(dispatchedAt.getTime() + LOOKUP_FIRST_READ_SECONDS * 1000);
  const decisive = new Date(dispatchedAt.getTime() + LOOKUP_DECISIVE_READ_SECONDS * 1000);
  if (now.getTime() < first.getTime()) return { action: 'wait', retryAt: first };
  if (now.getTime() < decisive.getTime()) return { action: 'read', decisive: false, retryAt: decisive };
  return { action: 'read', decisive: true };
}

/** Earliest creation time a lookup match may have. */
export function lookupWindowStart(dispatchedAt: Date): Date {
  return new Date(dispatchedAt.getTime() - LOOKUP_WINDOW_BEFORE_DISPATCH_SECONDS * 1000);
}

/**
 * Normalised text for fingerprint comparison: Unicode NFC, all whitespace runs collapsed to one
 * space, trimmed. Platforms may trim or re-wrap whitespace but keep the words.
 */
export function normaliseForFingerprint(text: string | null | undefined): string {
  return (text ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();
}

/**
 * Parses platform timestamps: ISO 8601 with `Z`, `+00:00` or Meta's `+0000` offset form.
 * Returns null when unparsable.
 */
export function parsePlatformTime(value: unknown): Date | null {
  if (typeof value !== 'string' || value === '') return null;
  const fixed = value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const t = Date.parse(fixed);
  return Number.isNaN(t) ? null : new Date(t);
}
