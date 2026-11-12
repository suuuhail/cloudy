/**
 * Error-mapping tables (connectors.md §4, engine.md §9). Each connector's `errors.ts` exports a
 * table of rows, not a chain of `if`s. Matching order:
 *   1. HTTP status, 2. the platform's structured code / sub-code / reason, 3. last resort, a documented
 *   message pattern (rows with `messagePattern` are only tried after every structured row).
 * Unmapped: a 4xx becomes a permanent `validation` error showing the raw code; anything after
 * sending that is not understood becomes `unknown` (decided by the caller, which knows whether the
 * request was sent).
 */
import type { ErrorKind } from '@cloudclipp/shared';

type OneOrMany<T> = T | readonly T[];

export interface ErrorMatch {
  status?: OneOrMany<number> | { min: number; max: number };
  code?: OneOrMany<string | number>;
  subcode?: OneOrMany<string | number>;
  /** e.g. Google `errors[].reason` */
  reason?: OneOrMany<string>;
  /** Last resort only: a documented message pattern. */
  messagePattern?: RegExp;
}

export interface ErrorRow {
  match: ErrorMatch;
  kind: Exclude<ErrorKind, 'outcome_unknown'>;
  userMessage: string;
  retryable: boolean;
  /** validation(field) */
  field?: string;
  /** media_rejected(rule) */
  rule?: string;
}

export type ErrorTable = readonly ErrorRow[];

/** Facts extracted from a platform error response. */
export interface ErrorFacts {
  status?: number;
  code?: string | number;
  subcode?: string | number;
  reasons?: readonly string[];
  message?: string;
}

function inList<T>(want: OneOrMany<T>, have: T | undefined): boolean {
  if (have === undefined) return false;
  return Array.isArray(want) ? (want as readonly T[]).includes(have) : want === have;
}

function sameScalar(want: OneOrMany<string | number>, have: string | number | undefined): boolean {
  if (have === undefined) return false;
  const list = (Array.isArray(want) ? want : [want]) as readonly (string | number)[];
  return list.some((w) => String(w) === String(have));
}

function rowMatches(row: ErrorRow, facts: ErrorFacts): boolean {
  const m = row.match;
  if (m.status !== undefined) {
    if (facts.status === undefined) return false;
    if (typeof m.status === 'object' && !Array.isArray(m.status) && 'min' in m.status) {
      if (facts.status < m.status.min || facts.status > m.status.max) return false;
    } else if (!inList(m.status as OneOrMany<number>, facts.status)) return false;
  }
  if (m.code !== undefined && !sameScalar(m.code, facts.code)) return false;
  if (m.subcode !== undefined && !sameScalar(m.subcode, facts.subcode)) return false;
  if (m.reason !== undefined) {
    const wanted = (Array.isArray(m.reason) ? m.reason : [m.reason]) as readonly string[];
    if (!facts.reasons?.some((r) => wanted.includes(r))) return false;
  }
  if (m.messagePattern !== undefined && !(facts.message !== undefined && m.messagePattern.test(facts.message))) return false;
  return true;
}

/** First matching row: structured rows first, message-pattern rows last. */
export function matchErrorTable(table: ErrorTable, facts: ErrorFacts): ErrorRow | undefined {
  return table.find((r) => r.match.messagePattern === undefined && rowMatches(r, facts)) ?? table.find((r) => r.match.messagePattern !== undefined && rowMatches(r, facts));
}

/** engine.md §9: an unmapped 4xx is a permanent validation error that shows the raw code. */
export function unmappedClientError(facts: ErrorFacts): ErrorRow {
  const raw = [facts.status, facts.code, facts.subcode].filter((v) => v !== undefined).join('/');
  return {
    match: {},
    kind: 'validation',
    userMessage: facts.message ? `The platform refused the request (${raw}): ${facts.message}` : `The platform refused the request (${raw}).`,
    retryable: false,
  };
}
