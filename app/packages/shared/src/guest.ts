/**
 * The guest demo (ADR 0023): its limits and its words. The server holds the limits; the web app
 * shows them before the server has to. Both use the same sentences. Which endpoints a guest may use
 * is in the endpoint table (api/endpoints.ts, `guest: true`).
 */
import type { DeliveryAction } from './states';

/** How long a demo lasts, from its start. */
export const GUEST_DEMO_HOURS = 24;
/** Demos that may exist at once: running, or ended and not deleted yet. */
export const GUEST_DEMOS_MAX = 50;
/** Demos that may start in one minute, all visitors together. */
export const GUEST_STARTS_PER_MINUTE = 10;
/** Posts a guest may have (the two examples they start with do not count). */
export const GUEST_POSTS_MAX = 20;
/** Characters in a guest's post. */
export const GUEST_TEXT_MAX = 2000;
/** Changes a guest may make in one minute: the guard API keys have, against a script in a loop. */
export const GUEST_WRITES_PER_MINUTE = 60;

/** What a guest may do with a post's delivery. The other actions settle what the engine leaves to its owner. */
export const GUEST_DELIVERY_ACTIONS = ['publish_now', 'reschedule', 'cancel'] as const satisfies readonly DeliveryAction[];

export const GUEST_MESSAGES = {
  full: 'The guest demo is full right now. Please try again in an hour.',
  ended: 'Your guest demo has ended and its posts were deleted. You can start a new one.',
  /** The same, where no new demo can start: the owner has switched guest login off. */
  endedForGood: 'Your guest demo has ended and its posts were deleted.',
  postLimit: `Guests can make ${GUEST_POSTS_MAX} posts. Delete one to add another.`,
  timeLimit: 'Pick a time before your demo ends.',
  textLimit: `A guest’s post can have up to ${GUEST_TEXT_MAX.toLocaleString('en-US')} characters.`,
  textBroken: 'The text has a broken character. Please type it again.',
  textOnly: 'The guest demo is for text posts only.',
  notAllowed: 'This is not part of the guest demo.',
  tooManyChanges: 'That was a lot of changes at once. Please wait a moment.',
  busy: 'Many guest demos are starting right now. Please try again in a minute.',
  unavailable: 'The guest demo is not available right now. Please try again later.',
  signedIn: 'You are signed in already. Sign out first to try Cloudy as a guest.',
} as const;
