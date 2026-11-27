/**
 * Delivery states and the one transition table (engine.md §3 and §4).
 *
 * The table below is the only definition of allowed transitions. The engine's guard
 * (`canTransition`) and the UI's action list (`allowedActions`) both read it. Any transition
 * not listed is a bug. Property tests cover it (engine.md §14.1).
 */

export const DELIVERY_STATES = [
  'draft',
  'awaiting_approval',
  'changes_requested',
  'scheduled',
  'preparing',
  'ready',
  'blocked',
  'publishing',
  'retry_wait',
  'paused',
  'needs_review',
  'partially_published',
  'published',
  'failed',
  'missed',
  'cancelled',
] as const;

export type DeliveryState = (typeof DELIVERY_STATES)[number];

/** engine.md §3 "Kind" column. */
export type DeliveryStateKind = 'editable' | 'locked' | 'resting' | 'terminal';

export const DELIVERY_STATE_KIND: Readonly<Record<DeliveryState, DeliveryStateKind>> = {
  draft: 'editable',
  awaiting_approval: 'editable',
  changes_requested: 'editable',
  scheduled: 'editable',
  preparing: 'locked', // "locked briefly"
  ready: 'editable',
  blocked: 'editable',
  publishing: 'locked',
  retry_wait: 'editable', // "editable unless a part is already live"
  paused: 'editable',
  needs_review: 'resting',
  partially_published: 'resting',
  published: 'terminal',
  failed: 'terminal',
  missed: 'terminal', // the user may still "publish now"
  cancelled: 'terminal',
};

export const TERMINAL_STATES: readonly DeliveryState[] = ['published', 'failed', 'missed', 'cancelled'];
export const RESTING_STATES: readonly DeliveryState[] = ['needs_review', 'partially_published'];

export function isTerminalState(s: DeliveryState): boolean {
  return DELIVERY_STATE_KIND[s] === 'terminal';
}

/** Terminal or resting: where every delivery must end up (engine.md §14.3 assertions). */
export function isSettledState(s: DeliveryState): boolean {
  const k = DELIVERY_STATE_KIND[s];
  return k === 'terminal' || k === 'resting';
}

/** States in which content, target and due time may be edited (engine.md §13.1), subject to "no part live" and I7. */
export const EDITABLE_STATES: readonly DeliveryState[] = [
  'draft',
  'awaiting_approval',
  'changes_requested',
  'scheduled',
  'ready',
  'blocked',
  'retry_wait',
  'paused',
];

/** Who performs a transition; stored in `delivery_state_change.actor`. */
export const TRANSITION_ACTORS = ['user', 'engine', 'sweeper'] as const;
export type TransitionActor = (typeof TRANSITION_ACTORS)[number];

/** Extra condition a row needs (engine.md §4 "no part is live" / "an earlier part is live"). */
export type TransitionCondition = 'no_live_part' | 'some_live_part';

/** Named triggers from the engine.md §4 "Trigger" column. */
export const TRANSITION_TRIGGERS = [
  'submit_for_approval',
  'schedule',
  'approve',
  'request_changes',
  'resubmit',
  'unschedule',
  'claim_prepare',
  'prepare_succeeded',
  'prepare_transient_failure',
  'check_failed',
  'check_passed',
  'claim_commit',
  'content_edited',
  'all_parts_live',
  'retryable_failure',
  'auth_failure',
  'outcome_undeterminable',
  'later_part_failed',
  'first_part_failed',
  'retry_due',
  'channel_reconnected',
  'lateness_exceeded',
  'resolve_live',
  'resolve_not_posted',
  'cancel',
  'resume',
  'skip_remaining',
  'publish_now',
] as const;
export type TransitionTrigger = (typeof TRANSITION_TRIGGERS)[number];

export interface TransitionRow {
  readonly from: readonly DeliveryState[];
  readonly to: readonly DeliveryState[];
  readonly trigger: TransitionTrigger;
  readonly actors: readonly TransitionActor[];
  readonly condition?: TransitionCondition;
  /** The engine.md §4 trigger text, for humans. */
  readonly note: string;
}

const NON_TERMINAL_EXCEPT_PUBLISHING: readonly DeliveryState[] = DELIVERY_STATES.filter(
  (s) => DELIVERY_STATE_KIND[s] !== 'terminal' && s !== 'publishing',
);

/** engine.md §4, row by row. */
export const TRANSITIONS: readonly TransitionRow[] = [
  { from: ['draft'], to: ['awaiting_approval'], trigger: 'submit_for_approval', actors: ['user'], note: 'submitted, approval required' },
  { from: ['draft'], to: ['scheduled'], trigger: 'schedule', actors: ['user'], note: 'scheduled, no approval required' },
  { from: ['awaiting_approval'], to: ['scheduled'], trigger: 'approve', actors: ['user'], note: 'approver decision on the current content version' },
  { from: ['awaiting_approval'], to: ['changes_requested'], trigger: 'request_changes', actors: ['user'], note: 'approver decision on the current content version' },
  { from: ['changes_requested'], to: ['awaiting_approval'], trigger: 'resubmit', actors: ['user'], note: 'resubmitted' },
  // engine.md §4 lists no condition here. The safest reading (§13.1 "as long as no part is live",
  // G3) adds one: a delivery with a live part (a natively scheduled post the platform holds, or part 1
  // of a thread) can never be parked in draft, where nothing tracks it any more.
  { from: ['scheduled', 'ready', 'blocked', 'awaiting_approval'], to: ['draft'], trigger: 'unschedule', actors: ['user'], condition: 'no_live_part', note: 'user unschedules (no part is live)' },
  { from: ['scheduled'], to: ['preparing'], trigger: 'claim_prepare', actors: ['engine'], note: 'dispatcher claims at prepare time' },
  { from: ['preparing'], to: ['ready'], trigger: 'prepare_succeeded', actors: ['engine'], note: 'prepare succeeded' },
  { from: ['preparing'], to: ['scheduled'], trigger: 'prepare_transient_failure', actors: ['engine'], note: 'transient prepare failure (retry before due time)' },
  { from: ['preparing', 'ready'], to: ['blocked'], trigger: 'check_failed', actors: ['engine'], note: 'pre-due check or prepare failed with a fixable problem' },
  { from: ['blocked'], to: ['scheduled'], trigger: 'check_passed', actors: ['engine'], note: 'problem fixed (re-check passes)' },
  { from: ['ready'], to: ['publishing'], trigger: 'claim_commit', actors: ['engine'], note: 'dispatcher claims at due time' },
  { from: ['ready', 'scheduled'], to: ['scheduled'], trigger: 'content_edited', actors: ['user'], note: 'content edited (needs re-prepare)' },
  { from: ['publishing'], to: ['published'], trigger: 'all_parts_live', actors: ['engine'], note: 'last part accepted or found' },
  { from: ['publishing'], to: ['retry_wait'], trigger: 'retryable_failure', actors: ['engine'], note: 'definite retryable failure or rate limit' },
  { from: ['publishing'], to: ['paused'], trigger: 'auth_failure', actors: ['engine'], note: 'auth failure that refresh cannot fix' },
  { from: ['publishing'], to: ['needs_review'], trigger: 'outcome_undeterminable', actors: ['engine'], note: 'reconcile is impossible or inconclusive' },
  { from: ['publishing'], to: ['partially_published'], trigger: 'later_part_failed', actors: ['engine'], condition: 'some_live_part', note: 'part k > 1 failed permanently' },
  { from: ['publishing'], to: ['failed'], trigger: 'first_part_failed', actors: ['engine'], condition: 'no_live_part', note: 'part 1 failed permanently' },
  { from: ['retry_wait'], to: ['publishing'], trigger: 'retry_due', actors: ['engine'], note: 'retry time reached and still within lateness' },
  { from: ['paused'], to: ['ready', 'scheduled'], trigger: 'channel_reconnected', actors: ['engine', 'user'], note: 'channel reconnected within lateness (scheduled if prepared refs expired)' },
  { from: ['scheduled', 'ready', 'blocked', 'retry_wait', 'paused'], to: ['missed'], trigger: 'lateness_exceeded', actors: ['engine', 'sweeper'], condition: 'no_live_part', note: 'lateness exceeded and no part is live' },
  { from: ['retry_wait', 'paused'], to: ['partially_published'], trigger: 'lateness_exceeded', actors: ['engine', 'sweeper'], condition: 'some_live_part', note: 'lateness exceeded and an earlier part is live' },
  { from: ['needs_review'], to: ['published'], trigger: 'resolve_live', actors: ['user'], note: 'user confirms live' },
  { from: ['needs_review'], to: ['publishing'], trigger: 'resolve_not_posted', actors: ['user'], note: 'user says not posted (publish now)' },
  { from: ['needs_review'], to: ['cancelled'], trigger: 'cancel', actors: ['user'], condition: 'no_live_part', note: 'user cancels' },
  { from: ['partially_published'], to: ['publishing'], trigger: 'resume', actors: ['user'], note: 'user resumes' },
  { from: ['partially_published'], to: ['published'], trigger: 'skip_remaining', actors: ['user'], note: 'user marks remaining parts skipped' },
  { from: ['missed'], to: ['publishing'], trigger: 'publish_now', actors: ['user'], note: 'user chooses "publish now"' },
  { from: NON_TERMINAL_EXCEPT_PUBLISHING, to: ['cancelled'], trigger: 'cancel', actors: ['user'], condition: 'no_live_part', note: 'any non-terminal state with no live part, except publishing: user cancels' },
];

export interface TransitionContext {
  /** Whether any part of the delivery is live (accepted or reconciled_found). Required: the guard never guesses. */
  anyPartLive: boolean;
  /** When given, the row must allow this actor (e.g. the engine can never "resolve_live"). */
  actor?: TransitionActor;
  /** When given, the row must carry this trigger. */
  trigger?: TransitionTrigger;
}

function conditionHolds(condition: TransitionCondition | undefined, anyPartLive: boolean): boolean {
  if (condition === 'no_live_part') return !anyPartLive;
  if (condition === 'some_live_part') return anyPartLive;
  return true;
}

/** All rows listing the pair `from → to` (ignoring conditions). */
export function transitionRows(from: DeliveryState, to: DeliveryState): TransitionRow[] {
  return TRANSITIONS.filter((r) => r.from.includes(from) && r.to.includes(to));
}

/** True when `from → to` appears in the table at all (conditions not evaluated). */
export function isListedTransition(from: DeliveryState, to: DeliveryState): boolean {
  return transitionRows(from, to).length > 0;
}

/**
 * The transition guard. True only when a row lists `from → to`, its condition holds for
 * `ctx.anyPartLive`, and (if given) the actor and trigger match the row.
 */
export function canTransition(from: DeliveryState, to: DeliveryState, ctx: TransitionContext): boolean {
  return transitionRows(from, to).some(
    (r) =>
      conditionHolds(r.condition, ctx.anyPartLive) &&
      (ctx.actor === undefined || r.actors.includes(ctx.actor)) &&
      (ctx.trigger === undefined || r.trigger === ctx.trigger),
  );
}

export class TransitionError extends Error {
  readonly from: DeliveryState;
  readonly to: DeliveryState;
  constructor(from: DeliveryState, to: DeliveryState, ctx: TransitionContext) {
    super(
      `transition ${from} -> ${to} is not allowed (anyPartLive=${ctx.anyPartLive}${ctx.actor ? `, actor=${ctx.actor}` : ''}${
        ctx.trigger ? `, trigger=${ctx.trigger}` : ''
      })`,
    );
    this.name = 'TransitionError';
    this.from = from;
    this.to = to;
  }
}

/** Throws TransitionError unless `canTransition` allows it. */
export function assertTransition(from: DeliveryState, to: DeliveryState, ctx: TransitionContext): void {
  if (!canTransition(from, to, ctx)) throw new TransitionError(from, to, ctx);
}

/** Every state reachable from `from` in one step under `ctx`. */
export function nextStates(from: DeliveryState, ctx: TransitionContext): DeliveryState[] {
  return DELIVERY_STATES.filter((to) => canTransition(from, to, ctx));
}

// ---------------------------------------------------------------------------------------------
// User actions (POST /api/deliveries/:id/actions) and what the UI may offer.
// ---------------------------------------------------------------------------------------------

export const DELIVERY_ACTIONS = [
  'publish_now',
  'reschedule',
  'cancel',
  'unschedule',
  'resolve_live',
  'resolve_not_posted',
  'resume',
  'skip_remaining',
] as const;
export type DeliveryAction = (typeof DELIVERY_ACTIONS)[number];

export interface ActionContext {
  /** Any part accepted or reconciled_found. */
  anyPartLive: boolean;
  /** A part is being committed or has an `unknown` attempt (I7: edits are refused). */
  inFlight?: boolean;
  /**
   * The platform holds this post for its time (native scheduling) and it can be taken back now
   * (engine.md §13.3): a `ready` delivery with `platform_scheduled`, on a connector with `takeBack`,
   * due at least TAKE_BACK_REQUEST_CUTOFF_MS from now, with no take-back already waiting. Only the
   * server knows all of this; the web uses the server's `allowedActions`.
   */
  takeBack?: boolean;
}

/**
 * Taking back a post the platform holds (engine.md §13.3, §16, ADR 0014): a person may ask until
 * this long before the due time; the engine's job gives up TAKE_BACK_JOB_CUTOFF_MS before it.
 */
export const TAKE_BACK_REQUEST_CUTOFF_MS = 5 * 60_000;
export const TAKE_BACK_JOB_CUTOFF_MS = 2 * 60_000;

/**
 * Actions the UI may offer for a delivery in `state` (ui.md §3.5). Every action is still checked by
 * the server's transition guard; this list only decides which buttons to show.
 *
 * - publish_now: draft/scheduled/ready/blocked/retry_wait move the due time to now (draft → scheduled);
 *   missed → publishing (engine.md §4).
 * - reschedule: an edit of the due time (engine.md §13.1): editable states, no part live, not in flight.
 * - cancel: the cancel rows of the table (no live part, never during publishing).
 * - unschedule: scheduled/ready/blocked/awaiting_approval → draft, only while no part is live (a
 *   natively scheduled post already sits on the platform).
 * - cancel and unschedule are also offered for a natively scheduled `ready` post when `ctx.takeBack`
 *   says it can be taken back: the engine removes it from the platform first, then the rows above
 *   apply with no live part (engine.md §4 note, §13.3).
 * - resolve_live / resolve_not_posted: needs_review only.
 * - resume / skip_remaining: partially_published only.
 */
export function allowedActions(state: DeliveryState, ctx: ActionContext): DeliveryAction[] {
  const live = ctx.anyPartLive;
  const inFlight = ctx.inFlight === true;
  const out: DeliveryAction[] = [];
  const tctx: TransitionContext = { anyPartLive: live, actor: 'user' };

  const publishNowFrom: readonly DeliveryState[] = ['draft', 'scheduled', 'ready', 'blocked', 'retry_wait'];
  if (!inFlight && ((publishNowFrom.includes(state) && !live) || canTransition(state, 'publishing', { ...tctx, trigger: 'publish_now' }))) {
    out.push('publish_now');
  }
  if (!inFlight && !live && EDITABLE_STATES.includes(state)) out.push('reschedule');
  // A post the platform holds can be cancelled or unscheduled once it is taken back: the take-back
  // replaces the live part, so the same rows then apply with no live part.
  const takeBack = !inFlight && live && state === 'ready' && ctx.takeBack === true;
  const afterTakeBack: TransitionContext = takeBack ? { ...tctx, anyPartLive: false } : tctx;
  if (!inFlight && canTransition(state, 'cancelled', { ...afterTakeBack, trigger: 'cancel' })) out.push('cancel');
  if (!inFlight && canTransition(state, 'draft', { ...afterTakeBack, trigger: 'unschedule' })) out.push('unschedule');
  if (canTransition(state, 'published', { ...tctx, trigger: 'resolve_live' })) out.push('resolve_live');
  if (canTransition(state, 'publishing', { ...tctx, trigger: 'resolve_not_posted' })) out.push('resolve_not_posted');
  if (canTransition(state, 'publishing', { ...tctx, trigger: 'resume' })) out.push('resume');
  if (canTransition(state, 'published', { ...tctx, trigger: 'skip_remaining' })) out.push('skip_remaining');
  return out;
}

/** Whether the calendar may drag this delivery (ui.md §3.4: not for in-flight or terminal states). */
export function canDragReschedule(state: DeliveryState, ctx: ActionContext): boolean {
  return allowedActions(state, ctx).includes('reschedule');
}
