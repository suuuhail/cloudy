/**
 * Content Rewards submissions (ADR 0013, docs/spec/clip-submissions.md): Cloudy submits each live
 * post of a campaign with "Submit automatically" on to its Content Rewards page, from its own cron
 * job, and checks it shows on the site's Submissions page.
 *
 * Users with Campaign tools only (404 otherwise). The user's Content Rewards session is sent once
 * (`PUT /api/marketplace-session`) and is never returned by any endpoint: only its dates are.
 */
import { z } from 'zod';
import { isoDateTimeSchema, nullableIsoDateTime, uuidSchema } from './common';

/** waiting → working → sent → done; or rehearsed (dry run), needs_you, failed, missed. */
export const CLIP_SUBMISSION_STATES = ['waiting', 'working', 'sent', 'done', 'rehearsed', 'needs_you', 'failed', 'missed'] as const;
export type ClipSubmissionState = (typeof CLIP_SUBMISSION_STATES)[number];
/** States a submission never leaves. */
export const CLIP_SUBMISSION_FINAL_STATES: readonly ClipSubmissionState[] = ['done', 'rehearsed', 'missed'];
/** States "Try again" accepts (before the deadline). */
export const CLIP_SUBMISSION_RETRY_STATES: readonly ClipSubmissionState[] = ['needs_you', 'failed'];

/** The only marketplace for now. */
export const MARKETPLACE_SITES = ['contentrewards.com'] as const;
export type MarketplaceSite = (typeof MARKETPLACE_SITES)[number];

/** The marketplace name in a campaign's details that turns submissions on (case is ignored). */
export const CONTENT_REWARDS_MARKETPLACE = 'Content Rewards';
/** The site's own limit when a campaign's details give no deadline. */
export const DEFAULT_SUBMIT_WITHIN_MINUTES = 30;
/** The bell's "not submitted yet" alert, this long after going live. */
export const SUBMISSION_ALERT_AFTER_MINUTES = 15;

/** The platforms whose live posts Cloudy submits (Facebook Pages since ADR 0017). */
export const SUBMITTED_PLATFORMS = ['instagram', 'youtube', 'facebook'] as const;
export type SubmittedPlatform = (typeof SUBMITTED_PLATFORMS)[number];
/** Each one's name as a person reads it. */
export const SUBMITTED_PLATFORM_NAME: Readonly<Record<SubmittedPlatform, string>> = { instagram: 'Instagram', youtube: 'YouTube', facebook: 'Facebook' };

/** True for a channel's platform whose posts may be submitted. */
export function isSubmittedPlatform(p: string): p is SubmittedPlatform {
  return (SUBMITTED_PLATFORMS as readonly string[]).includes(p);
}

export const clipSubmissionSchema = z.object({
  id: uuidSchema,
  deliveryId: uuidSchema,
  campaign: z.object({ id: uuidSchema, name: z.string() }),
  platform: z.enum(SUBMITTED_PLATFORMS),
  postUrl: z.string(),
  campaignUrl: z.string(),
  state: z.enum(CLIP_SUBMISSION_STATES),
  dryRun: z.boolean(),
  attempts: z.number().int().min(0),
  /** Why it stopped, in the site's words where it gave some. */
  message: z.string().nullable(),
  /** Content Rewards' own id for the submission ("Copy Submission ID"), once seen. */
  siteSubmissionId: z.string().nullable(),
  hasScreenshot: z.boolean(),
  liveAt: isoDateTimeSchema,
  deadlineAt: isoDateTimeSchema,
  sentAt: nullableIsoDateTime,
  confirmedAt: nullableIsoDateTime,
  finishedAt: nullableIsoDateTime,
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type ClipSubmission = z.infer<typeof clipSubmissionSchema>;

/** The saved Content Rewards session, by its dates only. */
export const marketplaceSessionViewSchema = z.object({
  site: z.enum(MARKETPLACE_SITES),
  savedAt: isoDateTimeSchema,
  /** When the site's session ends; null: not known. */
  endsAt: nullableIsoDateTime,
  lastUsedAt: nullableIsoDateTime,
  /** Set when a run found the site had signed it out. */
  signedOutAt: nullableIsoDateTime,
});
export type MarketplaceSessionView = z.infer<typeof marketplaceSessionViewSchema>;

/** GET /api/clip-submissions */
export const listClipSubmissionsResponseSchema = z.object({
  items: z.array(clipSubmissionSchema),
  session: marketplaceSessionViewSchema.nullable(),
  /** When the submit job last reached Content Rewards for this workspace. */
  lastRunAt: nullableIsoDateTime,
});
export type ListClipSubmissionsResponse = z.infer<typeof listClipSubmissionsResponseSchema>;

/** POST /api/clip-submissions ("Submit now" on a post's page). */
export const createClipSubmissionBodySchema = z.object({ deliveryId: uuidSchema }).strict();
/** POST /api/clip-submissions, POST /api/clip-submissions/:id/retry */
export const clipSubmissionResponseSchema = z.object({ submission: clipSubmissionSchema });
export type ClipSubmissionResponse = z.infer<typeof clipSubmissionResponseSchema>;

/** PUT /api/campaign-details/:id/auto-submit */
export const setAutoSubmitBodySchema = z.object({ on: z.boolean(), dryRun: z.boolean() }).strict();
export type SetAutoSubmitBody = z.infer<typeof setAutoSubmitBodySchema>;

const LIMIT = { cookies: 300, origins: 50, items: 500, text: 16_384 } as const;

/** One cookie of a browser session, as Playwright's storageState gives it. */
export const sessionCookieSchema = z.object({
  name: z.string().min(1).max(256),
  value: z.string().max(LIMIT.text),
  domain: z.string().min(1).max(256),
  path: z.string().max(1024),
  expires: z.number(),
  httpOnly: z.boolean(),
  secure: z.boolean(),
  sameSite: z.enum(['Strict', 'Lax', 'None']),
  partitionKey: z.string().max(256).optional(),
});

/** A browser session for one site: its cookies and its pages' stored data. */
export const sessionStateSchema = z.object({
  cookies: z.array(sessionCookieSchema).max(LIMIT.cookies),
  origins: z
    .array(
      z.object({
        origin: z.string().url().max(256),
        localStorage: z.array(z.object({ name: z.string().max(1024), value: z.string().max(LIMIT.text * 4) })).max(LIMIT.items),
      }),
    )
    .max(LIMIT.origins),
});
export type SessionState = z.infer<typeof sessionStateSchema>;

/** PUT /api/marketplace-session (from `cloudy-push cr-session`; key scope `submissions`). */
export const putMarketplaceSessionBodySchema = z
  .object({
    site: z.enum(MARKETPLACE_SITES),
    state: sessionStateSchema,
  })
  .strict();
export type PutMarketplaceSessionBody = z.infer<typeof putMarketplaceSessionBodySchema>;

/** PUT /api/marketplace-session: the saved session's dates, never its cookies. */
export const marketplaceSessionResponseSchema = z.object({ session: marketplaceSessionViewSchema });

/** On a delivery: its submission, in short. */
export const deliverySubmissionSchema = z.object({
  id: uuidSchema,
  state: z.enum(CLIP_SUBMISSION_STATES),
  siteSubmissionId: z.string().nullable(),
  message: z.string().nullable(),
});
export type DeliverySubmission = z.infer<typeof deliverySubmissionSchema>;

/** A campaign's "Submit automatically" switch, on its detail view. */
export const autoSubmitViewSchema = z.object({
  on: z.boolean(),
  /** When it was switched on; null when off. */
  since: nullableIsoDateTime,
  dryRun: z.boolean(),
  /** Whether the campaign's details allow it: Content Rewards, a campaign link, "link submitted after posting". */
  possible: z.boolean(),
});
export type AutoSubmitView = z.infer<typeof autoSubmitViewSchema>;
