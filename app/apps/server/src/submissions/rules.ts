/**
 * Content Rewards submissions (ADR 0013, docs/spec/clip-submissions.md): the rules, with no
 * database and no browser. Outside `engine/`: the engine never reads any of this.
 */
import {
  CONTENT_REWARDS_MARKETPLACE,
  DEFAULT_SUBMIT_WITHIN_MINUTES,
  SUBMISSION_ALERT_AFTER_MINUTES,
  type CampaignDetails,
  type ClipSubmissionState,
} from '@cloudclipp/shared';
import { campaignIdFromUrl, campaignUrl, postFromLink } from './content-rewards/site';

const MINUTE = 60_000;

/** A run holds a submission this long (spec, "States"). */
export const CLAIM_MS = 5 * MINUTE;
/** A pressed submission is checked for this long before a person is asked; it is never pressed again. */
export const SENT_CHECK_MS = 10 * MINUTE;
/** Tries before a submission waits for a person. */
export const MAX_ATTEMPTS = 4;
/** A run stops taking submissions after this long (ADR 0013 §6). */
export const RUN_BUDGET_MS = 4 * MINUTE;
/** Screenshots are kept this long. */
export const SCREENSHOT_KEEP_MS = 14 * 24 * 60 * MINUTE;
/** The "your sign-in ends soon" reminder comes this long before the end. */
export const SESSION_REMINDER_MS = 3 * 24 * 60 * MINUTE;
/** Where a submission waits after a temporary problem, or after a page Cloudy did not recognise (ADR 0016). */
export const RETRY_AFTER_MS = 2 * MINUTE;
/** After the agreement box is ticked, a greyed-out send button is given this long to become pressable (ADR 0016). */
export const SEND_WAIT_MS = 10_000;

export const MESSAGE_MAX = 1000;

/** What a campaign's details say about submitting its posts; null when they are not submitted. */
export interface SubmitTarget {
  /** The campaign's page on Content Rewards, in its one canonical form. */
  campaignUrl: string;
  /** The platforms Cloudy posts for it ("Cloudy posts it"), Instagram and YouTube only. */
  platforms: ReadonlySet<'instagram' | 'youtube'>;
  /** Minutes after going live that the site still takes a post. */
  minutes: number;
}

/**
 * A campaign's posts are submitted when its marketplace is Content Rewards, its campaign link is a
 * Content Rewards campaign page, its gate is "link submitted after posting", and Cloudy posts at
 * least one of its platforms (rules 2 and 3 of the spec).
 */
export function submitTarget(details: CampaignDetails): SubmitTarget | null {
  if ((details.marketplace ?? '').trim().toLowerCase() !== CONTENT_REWARDS_MARKETPLACE.toLowerCase()) return null;
  if (details.gate !== 'submit-after-post') return null;
  const id = details.submitUrl ? campaignIdFromUrl(details.submitUrl) : null;
  if (id === null) return null;
  const platforms = new Set<'instagram' | 'youtube'>();
  if (details.platforms.instagram === 'cloudy') platforms.add('instagram');
  if (details.platforms.youtube === 'cloudy') platforms.add('youtube');
  if (platforms.size === 0) return null;
  return { campaignUrl: campaignUrl(id), platforms, minutes: details.submitWithinMinutes ?? DEFAULT_SUBMIT_WITHIN_MINUTES };
}

/** The moment the site stops taking a post. */
export function deadlineFor(liveAt: Date, minutes: number): Date {
  return new Date(liveAt.getTime() + minutes * MINUTE);
}

/** True when the 15-minute "not submitted yet" alert is due. */
export function alertDue(liveAt: Date, now: Date): boolean {
  return now.getTime() - liveAt.getTime() >= SUBMISSION_ALERT_AFTER_MINUTES * MINUTE;
}

/** The post's own id on its platform, for finding it on the Submissions page; null for a link that names no post. */
export function postIdOf(postUrl: string): string | null {
  return postFromLink(postUrl)?.id ?? null;
}

/** A message as it is kept: one line per sentence, at most MESSAGE_MAX characters. */
export function cleanMessage(message: string): string {
  const one = message.replace(/\s+/g, ' ').trim();
  return one.length > MESSAGE_MAX ? `${one.slice(0, MESSAGE_MAX - 1)}…` : one;
}

/** Moves a run may make (spec, "States"). Anything else is a mistake in the code. */
const MOVES: Readonly<Record<ClipSubmissionState, readonly ClipSubmissionState[]>> = {
  waiting: ['working', 'missed'],
  working: ['sent', 'done', 'rehearsed', 'needs_you', 'failed', 'missed', 'waiting'],
  sent: ['sent', 'done', 'needs_you', 'waiting'],
  done: [],
  rehearsed: [],
  needs_you: ['waiting'],
  failed: ['waiting'],
  missed: [],
};

export function canMove(from: ClipSubmissionState, to: ClipSubmissionState): boolean {
  return MOVES[from].includes(to);
}
