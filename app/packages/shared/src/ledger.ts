/**
 * Attempt outcomes, error kinds and other closed value sets (engine.md §9, first-run.md §6).
 * The SQL check constraints in migration 0003 use exactly these values.
 */

/** engine.md §9 attempt outcomes (closed set). */
export const ATTEMPT_OUTCOMES = [
  'dispatching',
  'not_sent',
  'rejected',
  'accepted',
  'unknown',
  'reconciled_found',
  'reconciled_absent',
] as const;
export type AttemptOutcome = (typeof ATTEMPT_OUTCOMES)[number];

/** I2: at most one of these per part (partial unique index). */
export const OPEN_ATTEMPT_OUTCOMES: readonly AttemptOutcome[] = ['dispatching', 'unknown'];
/** I3: at most one of these per part (partial unique index). A part with one is live. */
export const SUCCESS_ATTEMPT_OUTCOMES: readonly AttemptOutcome[] = ['accepted', 'reconciled_found'];
/** Outcomes after which a new attempt (attempt_no + 1) may be made. */
export const RETRYABLE_ATTEMPT_OUTCOMES: readonly AttemptOutcome[] = ['not_sent', 'rejected', 'reconciled_absent'];

export function isOpenOutcome(o: AttemptOutcome): boolean {
  return OPEN_ATTEMPT_OUTCOMES.includes(o);
}
export function isSuccessOutcome(o: AttemptOutcome): boolean {
  return SUCCESS_ATTEMPT_OUTCOMES.includes(o);
}

/** engine.md §9 error kinds (closed set). Parameters (retry_at, reset_at, field, rule) travel beside the kind. */
export const ERROR_KINDS = [
  'auth_expired',
  'auth_revoked',
  'permission_missing',
  'rate_limited',
  'quota_exhausted',
  'validation',
  'media_rejected',
  'policy_blocked',
  'transient',
  'platform_down',
  'outcome_unknown',
] as const;
export type ErrorKind = (typeof ERROR_KINDS)[number];

/** Kinds that are permanent for the part (engine.md §9: failed / partially_published). */
export const PERMANENT_ERROR_KINDS: readonly ErrorKind[] = ['validation', 'media_rejected', 'policy_blocked'];
/** Kinds retried with the transient budget (engine.md §11.1). */
export const BACKOFF_ERROR_KINDS: readonly ErrorKind[] = ['transient', 'platform_down'];

/** engine.md §11.1: transient retry backoff in seconds (±20% jitter), at most 5 attempts per part. */
export const TRANSIENT_BACKOFF_SECONDS: readonly number[] = [30, 120, 300, 600, 1200];
export const MAX_TRANSIENT_ATTEMPTS = 5;

/** Part kinds and states (first-run.md §6). */
export const PART_KINDS = ['root', 'reply', 'comment'] as const;
export type PartKind = (typeof PART_KINDS)[number];
/**
 * `replaced` (an addition to first-run.md §6): a natively scheduled part the platform never
 * published. When the person chooses "It's not there, publish now" (engine.md §10: "a new
 * attempt"), a new part takes its place, because the old part's accepted attempt can never be
 * committed again (I3, I4) and its idempotency key would replay the old result. The replaced part
 * keeps its ledger rows for history and never counts as live or pending again.
 */
export const PART_STATES = ['pending', 'live', 'failed', 'skipped', 'replaced'] as const;
export type PartState = (typeof PART_STATES)[number];

/** Post-publish verification (engine.md §12). */
export const VERIFICATION_STATES = ['pending', 'verified', 'vanished', 'unverifiable'] as const;
export type VerificationState = (typeof VERIFICATION_STATES)[number];

/** Channel health (first-run.md §6). */
export const CHANNEL_HEALTH = ['healthy', 'expiring', 'degraded', 'needs_reconnect', 'revoked'] as const;
export type ChannelHealth = (typeof CHANNEL_HEALTH)[number];

/** Reconcile strategies (engine.md §10). */
export const IDEMPOTENCY_STRATEGIES = ['native_key', 'record_key', 'container', 'lookup', 'none'] as const;
export type IdempotencyStrategy = (typeof IDEMPOTENCY_STRATEGIES)[number];

/** Idempotency key for a part (engine.md §8): stable for every attempt on the part. */
export function idempotencyKeyForPart(partId: string): string {
  return `cc:${partId}`;
}

export const NOTIFICATION_LEVELS = ['info', 'warning', 'error', 'success'] as const;
export type NotificationLevel = (typeof NOTIFICATION_LEVELS)[number];

export const ASSET_KINDS = ['image', 'video'] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];
export const ASSET_STATUSES = ['uploading', 'ready', 'failed'] as const;
export type AssetStatus = (typeof ASSET_STATUSES)[number];
export const RENDITION_STATUSES = ['pending', 'processing', 'ready', 'failed'] as const;
export type RenditionStatus = (typeof RENDITION_STATUSES)[number];

export const PIECE_SOURCES = ['web', 'api', 'sandbox_test'] as const;
export type PieceSource = (typeof PIECE_SOURCES)[number];

export const MEMBER_ROLES = ['owner'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

export const CREDENTIAL_OWNER_KINDS = ['channel', 'app'] as const;
export type CredentialOwnerKind = (typeof CREDENTIAL_OWNER_KINDS)[number];
export const CREDENTIAL_KINDS = ['oauth', 'token', 'client_secret'] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

/** Events (engine.md §15). Payloads carry ids, states, reasons, platform ids/URLs and timestamps, never secrets. */
export const EVENT_TYPES = [
  'delivery.scheduled',
  'delivery.blocked',
  'delivery.publishing',
  'delivery.published',
  'delivery.partially_published',
  'delivery.failed',
  'delivery.missed',
  'delivery.needs_review',
  'delivery.verified',
  'delivery.vanished',
  'delivery.possible_duplicate',
  'delivery.taken_back',
  'delivery.take_back_failed',
  'channel.unhealthy',
  'channel.recovered',
  'approval.requested',
  'approval.approved',
  'approval.changes_requested',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const EVENT_SUBJECT_KINDS = ['delivery', 'channel', 'piece', 'part', 'attempt', 'asset', 'workspace', 'campaign'] as const;
export type EventSubjectKind = (typeof EVENT_SUBJECT_KINDS)[number];

/** Field names that are always secret (first-run.md §12): redacted in logs, refused in event payloads. */
export const SECRET_FIELD_NAMES = ['authorization', 'access_token', 'refresh_token', 'client_secret', 'code', 'token'] as const;
