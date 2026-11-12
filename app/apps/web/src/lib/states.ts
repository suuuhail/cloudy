/**
 * Visual mapping of delivery states (ui.md §1 state table). The same tone is used everywhere: chips,
 * calendar dots and the timeline. Restyle by changing the --cc-tone-* tokens in styles.css.
 */
import { isTerminalState, type AttemptOutcome, type ChannelHealth, type DeliveryAction, type DeliveryState, type VerificationState } from '@cloudclipp/shared';

export type Tone = 'slate' | 'indigo' | 'cyan' | 'emerald' | 'amber' | 'orange' | 'rose' | 'gray' | 'violet';

export interface StateLook {
  label: string;
  tone: Tone;
  /** preparing / publishing: animated shimmer. */
  shimmer?: boolean;
  /** needs_review: pulsing dot. */
  pulse?: boolean;
}

export const STATE_LOOK: Readonly<Record<DeliveryState, StateLook>> = {
  draft: { label: 'Draft', tone: 'slate' },
  awaiting_approval: { label: 'Awaiting approval', tone: 'slate' },
  changes_requested: { label: 'Changes requested', tone: 'slate' },
  scheduled: { label: 'Scheduled', tone: 'indigo' },
  ready: { label: 'Ready', tone: 'indigo' },
  preparing: { label: 'Preparing', tone: 'cyan', shimmer: true },
  publishing: { label: 'Publishing', tone: 'cyan', shimmer: true },
  published: { label: 'Published', tone: 'emerald' },
  partially_published: { label: 'Partially published', tone: 'amber' },
  retry_wait: { label: 'Retrying soon', tone: 'amber' },
  paused: { label: 'Paused', tone: 'amber' },
  blocked: { label: 'Blocked', tone: 'amber' },
  needs_review: { label: 'Needs review', tone: 'orange', pulse: true },
  failed: { label: 'Failed', tone: 'rose' },
  missed: { label: 'Missed', tone: 'rose' },
  cancelled: { label: 'Cancelled', tone: 'gray' },
};

/** CSS colour (token) for a tone. */
export function toneColor(tone: Tone): string {
  return `var(--cc-tone-${tone})`;
}

export function stateColor(state: DeliveryState): string {
  return toneColor(STATE_LOOK[state].tone);
}

/** States that need the owner (dashboard "Needs you"). */
export const NEEDS_YOU_STATES: readonly DeliveryState[] = ['blocked', 'needs_review', 'missed', 'partially_published'];

/** States shown in the launch queue (upcoming, not settled). */
export const UPCOMING_STATES: readonly DeliveryState[] = ['scheduled', 'preparing', 'ready', 'blocked', 'publishing', 'retry_wait', 'paused'];

/** Polling stops once a delivery is terminal (ui.md §3.5). */
export function shouldPoll(state: DeliveryState | undefined): boolean {
  return state !== undefined && !isTerminalState(state);
}

export const ACTION_LABEL: Readonly<Record<DeliveryAction, string>> = {
  publish_now: 'Publish now',
  reschedule: 'Reschedule',
  cancel: 'Cancel',
  unschedule: 'Unschedule',
  resolve_live: "It's live",
  resolve_not_posted: 'Not posted: publish now',
  resume: 'Resume',
  skip_remaining: 'Skip remaining',
};

export const OUTCOME_LOOK: Readonly<Record<AttemptOutcome, { label: string; tone: Tone }>> = {
  dispatching: { label: 'Sending', tone: 'cyan' },
  not_sent: { label: 'Not sent', tone: 'amber' },
  rejected: { label: 'Rejected', tone: 'rose' },
  accepted: { label: 'Accepted', tone: 'emerald' },
  unknown: { label: 'Outcome unknown', tone: 'orange' },
  reconciled_found: { label: 'Found on platform', tone: 'emerald' },
  reconciled_absent: { label: 'Not on platform', tone: 'amber' },
};

export const HEALTH_LOOK: Readonly<Record<ChannelHealth, { label: string; tone: Tone; score: number }>> = {
  healthy: { label: 'Healthy', tone: 'emerald', score: 1 },
  expiring: { label: 'Token expiring', tone: 'amber', score: 0.7 },
  degraded: { label: 'Degraded', tone: 'amber', score: 0.5 },
  needs_reconnect: { label: 'Needs reconnect', tone: 'rose', score: 0.15 },
  revoked: { label: 'Revoked', tone: 'rose', score: 0.05 },
};

export const VERIFICATION_LOOK: Readonly<Record<VerificationState, { label: string; tone: Tone }>> = {
  pending: { label: 'Verification pending', tone: 'slate' },
  verified: { label: 'Verified live', tone: 'emerald' },
  vanished: { label: 'Vanished from platform', tone: 'rose' },
  unverifiable: { label: 'Cannot be verified', tone: 'gray' },
};

/** Health tones that call for a reconnect. */
export function healthNeedsReconnect(h: ChannelHealth): boolean {
  return h === 'needs_reconnect' || h === 'revoked';
}

/** Readable state name from a raw value (timeline reasons may carry engine states). */
export function humanize(value: string): string {
  const s = value.replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}
