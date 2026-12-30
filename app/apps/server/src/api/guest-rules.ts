/**
 * What a guest of the demo may put in a post and do with it (ADR 0023 §5). Which endpoints a guest
 * reaches at all is decided before this, in ./middleware.ts.
 *
 * A post is text: no files, no campaign, no platform settings (the Sandbox's settings can hold more
 * text and make its behaviour worse). Its text has a limit, and its time is before the demo ends.
 */
import { GUEST_DELIVERY_ACTIONS, GUEST_MESSAGES, GUEST_TEXT_MAX, type DeliveryActionBody, type ProblemFieldError, type Schedule } from '@cloudclipp/shared';
import { ProblemError, problems } from './problem';

interface GuestDemo {
  endsAt: Date;
}

/** The parts of a new or edited post these rules look at; the document is not taken from a guest at all (routes/pieces.ts). */
interface GuestPost {
  text?: string | undefined;
  assets?: readonly unknown[] | undefined;
  targets?: readonly { overrides: { text?: string | undefined }; settings: Record<string, unknown> }[] | undefined;
  schedule?: Schedule | undefined;
  campaignId?: string | null | undefined;
}

export const guestDemoEnded = (): ProblemError => new ProblemError(401, 'Guest demo ended', { detail: GUEST_MESSAGES.ended, code: 'guest_demo_ended' });
export const guestPostLimit = (): ProblemError => problems.conflict(GUEST_MESSAGES.postLimit, { code: 'guest_post_limit' });
export const tooManyAtOnce = (): ProblemError => new ProblemError(429, 'Too many requests', { detail: GUEST_MESSAGES.tooManyChanges, code: 'rate_limited' });

function refuse(message: string, code: string, paths: readonly string[]): void {
  const errors: ProblemFieldError[] = paths.map((path) => ({ path, message }));
  if (errors.length > 0) throw problems.unprocessable(message, { code, errors });
}

function checkTime(guest: GuestDemo, at: string | undefined, path: string): void {
  if (at !== undefined && new Date(at).getTime() >= guest.endsAt.getTime()) refuse(GUEST_MESSAGES.timeLimit, 'guest_time_limit', [path]);
}

export function checkGuestPost(guest: GuestDemo, post: GuestPost): void {
  const targets = post.targets ?? [];
  refuse(GUEST_MESSAGES.textOnly, 'guest_text_only', [
    ...(post.assets?.length ? ['assets'] : []),
    ...(post.campaignId ? ['campaignId'] : []),
    ...targets.flatMap((t, i) => (Object.keys(t.settings).length > 0 ? [`targets.${i}.settings`] : [])),
  ]);
  const tooLong = (text: string | undefined): boolean => (text?.length ?? 0) > GUEST_TEXT_MAX;
  refuse(GUEST_MESSAGES.textLimit, 'guest_text_limit', [
    ...(tooLong(post.text) ? ['text'] : []),
    ...targets.flatMap((t, i) => (tooLong(t.overrides.text) ? [`targets.${i}.overrides.text`] : [])),
  ]);
  // Half of an emoji: only a program sends one, and the database refuses it (an error 500 otherwise).
  const broken = (text: string | undefined): boolean => text !== undefined && !text.isWellFormed();
  refuse(GUEST_MESSAGES.textBroken, 'guest_text_invalid', [
    ...(broken(post.text) ? ['text'] : []),
    ...targets.flatMap((t, i) => (broken(t.overrides.text) ? [`targets.${i}.overrides.text`] : [])),
  ]);
  const { schedule } = post;
  if (schedule && 'at' in schedule) checkTime(guest, schedule.at, 'schedule.at');
}

export function checkGuestAction(guest: GuestDemo, body: DeliveryActionBody): void {
  if (!(GUEST_DELIVERY_ACTIONS as readonly string[]).includes(body.action)) throw problems.forbidden(GUEST_MESSAGES.notAllowed, { code: 'guest_not_allowed' });
  if (body.action === 'reschedule') checkTime(guest, body.at, 'at');
}
