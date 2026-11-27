/**
 * Transition-table property tests (engine.md §14.1):
 * random sequences of events never produce a transition outside §4; terminal states absorb;
 * the guard rejects every unlisted pair.
 *
 * The ORACLE below is an independent, hand-expanded copy of engine.md §4 (one line per pair), so a
 * mistake in TRANSITIONS shows up as a disagreement.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  DELIVERY_STATES,
  TAKE_BACK_JOB_CUTOFF_MS,
  TAKE_BACK_REQUEST_CUTOFF_MS,
  TERMINAL_STATES,
  TRANSITION_ACTORS,
  TRANSITIONS,
  allowedActions,
  assertTransition,
  canTransition,
  isListedTransition,
  isTerminalState,
  type DeliveryState,
  type TransitionActor,
} from '../src/index';

type Cond = 'none' | 'no_live' | 'live';
type OracleRow = [from: DeliveryState, to: DeliveryState, cond: Cond, actors: TransitionActor[]];

const U: TransitionActor[] = ['user'];
const E: TransitionActor[] = ['engine'];
const ES: TransitionActor[] = ['engine', 'sweeper'];
const EU: TransitionActor[] = ['engine', 'user'];

const ORACLE: OracleRow[] = [
  ['draft', 'awaiting_approval', 'none', U],
  ['draft', 'scheduled', 'none', U],
  ['awaiting_approval', 'scheduled', 'none', U],
  ['awaiting_approval', 'changes_requested', 'none', U],
  ['changes_requested', 'awaiting_approval', 'none', U],
  // "user unschedules": engine.md §4 gives no condition; the table adds "no part is live" (§13.1,
  // G3: a natively scheduled post or a live thread root must never be parked in draft).
  ['scheduled', 'draft', 'no_live', U],
  ['ready', 'draft', 'no_live', U],
  ['blocked', 'draft', 'no_live', U],
  ['awaiting_approval', 'draft', 'no_live', U],
  ['scheduled', 'preparing', 'none', E],
  ['preparing', 'ready', 'none', E],
  ['preparing', 'scheduled', 'none', E],
  ['preparing', 'blocked', 'none', E],
  ['ready', 'blocked', 'none', E],
  ['blocked', 'scheduled', 'none', E],
  ['ready', 'publishing', 'none', E],
  ['ready', 'scheduled', 'none', U],
  ['scheduled', 'scheduled', 'none', U],
  ['publishing', 'published', 'none', E],
  ['publishing', 'retry_wait', 'none', E],
  ['publishing', 'paused', 'none', E],
  ['publishing', 'needs_review', 'none', E],
  ['publishing', 'partially_published', 'live', E],
  ['publishing', 'failed', 'no_live', E],
  ['retry_wait', 'publishing', 'none', E],
  ['paused', 'ready', 'none', EU],
  ['paused', 'scheduled', 'none', EU],
  ['scheduled', 'missed', 'no_live', ES],
  ['ready', 'missed', 'no_live', ES],
  ['blocked', 'missed', 'no_live', ES],
  ['retry_wait', 'missed', 'no_live', ES],
  ['paused', 'missed', 'no_live', ES],
  ['retry_wait', 'partially_published', 'live', ES],
  ['paused', 'partially_published', 'live', ES],
  ['needs_review', 'published', 'none', U],
  ['needs_review', 'publishing', 'none', U],
  ['needs_review', 'cancelled', 'no_live', U],
  ['partially_published', 'publishing', 'none', U],
  ['partially_published', 'published', 'none', U],
  ['missed', 'publishing', 'none', U],
  // "any non-terminal state with no live part, except publishing → cancelled"
  ...(
    [
      'draft',
      'awaiting_approval',
      'changes_requested',
      'scheduled',
      'preparing',
      'ready',
      'blocked',
      'retry_wait',
      'paused',
      'needs_review',
      'partially_published',
    ] as DeliveryState[]
  ).map((s): OracleRow => [s, 'cancelled', 'no_live', U]),
];

function oracleAllows(from: DeliveryState, to: DeliveryState, live: boolean, actor?: TransitionActor): boolean {
  return ORACLE.some(
    ([f, t, cond, actors]) =>
      f === from &&
      t === to &&
      (cond === 'none' || (cond === 'live' ? live : !live)) &&
      (actor === undefined || actors.includes(actor)),
  );
}

const stateArb = fc.constantFrom(...DELIVERY_STATES);
const actorArb = fc.option(fc.constantFrom(...TRANSITION_ACTORS), { nil: undefined });

describe('transition table', () => {
  it('agrees with the engine.md §4 oracle for every pair, liveness and actor', () => {
    for (const from of DELIVERY_STATES) {
      for (const to of DELIVERY_STATES) {
        for (const live of [false, true]) {
          for (const actor of [undefined, ...TRANSITION_ACTORS]) {
            expect(canTransition(from, to, { anyPartLive: live, actor }), `${from} -> ${to} live=${live} actor=${actor}`).toBe(
              oracleAllows(from, to, live, actor),
            );
          }
        }
      }
    }
  });

  it('rejects every unlisted pair whatever the context (property)', () => {
    fc.assert(
      fc.property(stateArb, stateArb, fc.boolean(), actorArb, (from, to, live, actor) => {
        if (!ORACLE.some(([f, t]) => f === from && t === to)) {
          expect(isListedTransition(from, to)).toBe(false);
          expect(canTransition(from, to, { anyPartLive: live, actor })).toBe(false);
          expect(() => assertTransition(from, to, { anyPartLive: live, actor })).toThrow();
        }
      }),
      { numRuns: 2000 },
    );
  });

  it('random event sequences only ever take listed transitions (property)', () => {
    const event = fc.record({ to: stateArb, actor: fc.constantFrom(...TRANSITION_ACTORS), goLive: fc.boolean() });
    fc.assert(
      fc.property(fc.array(event, { minLength: 1, maxLength: 200 }), (events) => {
        let state: DeliveryState = 'draft';
        let live = false;
        for (const e of events) {
          // A part may go live only while publishing (the engine's commit step).
          if (state === 'publishing' && e.goLive) live = true;
          if (canTransition(state, e.to, { anyPartLive: live, actor: e.actor })) {
            expect(oracleAllows(state, e.to, live, e.actor)).toBe(true);
            // Liveness is never lost: a live part stays recorded (I10).
            if (live) expect(['missed', 'failed', 'cancelled']).not.toContain(e.to);
            state = e.to;
          }
        }
      }),
      { numRuns: 1000 },
    );
  });

  it('terminal states absorb engine and sweeper events (property)', () => {
    fc.assert(
      fc.property(fc.constantFrom(...TERMINAL_STATES), stateArb, fc.boolean(), fc.constantFrom<TransitionActor>('engine', 'sweeper'), (from, to, live, actor) => {
        expect(canTransition(from, to, { anyPartLive: live, actor })).toBe(false);
      }),
    );
  });

  it('only "publish now" by the user leaves a terminal state (missed -> publishing)', () => {
    for (const from of TERMINAL_STATES) {
      for (const to of DELIVERY_STATES) {
        for (const live of [false, true]) {
          const allowed = canTransition(from, to, { anyPartLive: live });
          expect(allowed).toBe(from === 'missed' && to === 'publishing');
        }
      }
    }
    expect(canTransition('missed', 'publishing', { anyPartLive: false, trigger: 'publish_now' })).toBe(true);
    expect(canTransition('missed', 'publishing', { anyPartLive: false, actor: 'engine' })).toBe(false);
  });

  it('never cancels while publishing and never marks missed when a part is live (I11 / §13.2)', () => {
    for (const live of [false, true]) {
      for (const actor of TRANSITION_ACTORS) {
        expect(canTransition('publishing', 'cancelled', { anyPartLive: live, actor })).toBe(false);
        for (const s of DELIVERY_STATES) expect(canTransition(s, 'missed', { anyPartLive: true, actor })).toBe(false);
      }
    }
  });

  it('every row is well formed', () => {
    for (const r of TRANSITIONS) {
      expect(r.from.length).toBeGreaterThan(0);
      expect(r.to.length).toBeGreaterThan(0);
      expect(r.actors.length).toBeGreaterThan(0);
      if (r.trigger !== 'publish_now') expect(r.from.some((f) => isTerminalState(f))).toBe(false);
    }
  });
});

describe('allowedActions', () => {
  it('only offers actions the guard accepts', () => {
    fc.assert(
      fc.property(stateArb, fc.boolean(), fc.boolean(), fc.boolean(), (state, live, inFlight, takeBack) => {
        const actions = allowedActions(state, { anyPartLive: live, inFlight, takeBack });
        // A take-back (engine.md §13.3) replaces the live part before the transition: the guard then
        // sees no live part, and only for a `ready` post with a live part.
        const tookBack = takeBack && live && state === 'ready' && !inFlight;
        const ctx = { anyPartLive: tookBack ? false : live, actor: 'user' as const };
        if (actions.includes('cancel')) expect(canTransition(state, 'cancelled', ctx)).toBe(true);
        if (actions.includes('unschedule')) expect(canTransition(state, 'draft', ctx)).toBe(true);
        if (live && !tookBack) {
          expect(actions).not.toContain('cancel');
          expect(actions).not.toContain('unschedule');
        }
        if (actions.includes('resolve_live')) expect(state).toBe('needs_review');
        if (actions.includes('resolve_not_posted')) expect(state).toBe('needs_review');
        if (actions.includes('resume') || actions.includes('skip_remaining')) expect(state).toBe('partially_published');
        if (inFlight) {
          expect(actions).not.toContain('reschedule');
          expect(actions).not.toContain('cancel');
        }
        if (isTerminalState(state) && state !== 'missed') expect(actions).toEqual([]);
        if (state === 'publishing') expect(actions).toEqual([]);
      }),
    );
  });

  it('matches the delivery detail buttons for common states', () => {
    expect(allowedActions('scheduled', { anyPartLive: false })).toEqual(['publish_now', 'reschedule', 'cancel', 'unschedule']);
    expect(allowedActions('needs_review', { anyPartLive: false })).toEqual(['cancel', 'resolve_live', 'resolve_not_posted']);
    expect(allowedActions('partially_published', { anyPartLive: true })).toEqual(['resume', 'skip_remaining']);
    expect(allowedActions('missed', { anyPartLive: false })).toEqual(['publish_now']);
    expect(allowedActions('published', { anyPartLive: true })).toEqual([]);
  });

  it('never offers unschedule (or any edit) for a delivery with a live part: a natively scheduled post or a live thread root', () => {
    for (const state of ['scheduled', 'ready', 'blocked', 'awaiting_approval'] as DeliveryState[]) {
      const actions = allowedActions(state, { anyPartLive: true });
      expect(actions, state).not.toContain('unschedule');
      expect(actions, state).not.toContain('reschedule');
      expect(actions, state).not.toContain('cancel');
      expect(canTransition(state, 'draft', { anyPartLive: true, actor: 'user', trigger: 'unschedule' }), state).toBe(false);
    }
  });

  it('offers cancel and unschedule for a post the platform holds only when the server says it can be taken back (engine.md §13.3)', () => {
    expect(allowedActions('ready', { anyPartLive: true, takeBack: true })).toEqual(['cancel', 'unschedule']);
    expect(allowedActions('ready', { anyPartLive: true, takeBack: false })).toEqual([]);
    expect(allowedActions('ready', { anyPartLive: true, inFlight: true, takeBack: true })).toEqual([]);
    // Never an edit: the content and time on the platform cannot change.
    expect(allowedActions('ready', { anyPartLive: true, takeBack: true })).not.toContain('reschedule');
    // Only `ready` (native scheduling); a live thread root in another state stays as it was.
    for (const state of ['scheduled', 'blocked', 'awaiting_approval', 'retry_wait', 'paused'] as DeliveryState[]) {
      expect(allowedActions(state, { anyPartLive: true, takeBack: true }), state).toEqual(allowedActions(state, { anyPartLive: true }));
    }
    expect(TAKE_BACK_JOB_CUTOFF_MS).toBeLessThan(TAKE_BACK_REQUEST_CUTOFF_MS);
  });
});
