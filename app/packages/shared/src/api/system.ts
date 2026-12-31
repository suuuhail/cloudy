import { z } from 'zod';
import { EVENT_SUBJECT_KINDS, NOTIFICATION_LEVELS } from '../ledger';
import { isoDateTimeSchema, nullableIsoDateTime, uuidSchema } from './common';

// ---------------------------------------------------------------- notifications

export const notificationSchema = z.object({
  id: uuidSchema,
  eventId: uuidSchema,
  title: z.string(),
  body: z.string(),
  level: z.enum(NOTIFICATION_LEVELS),
  readAt: nullableIsoDateTime,
  createdAt: isoDateTimeSchema,
  /** What the notification is about, for "jump to" links. */
  subject: z.object({ kind: z.enum(EVENT_SUBJECT_KINDS), id: uuidSchema }).nullable(),
});
export type Notification = z.infer<typeof notificationSchema>;

/** GET /api/notifications?unread&limit */
export const listNotificationsQuerySchema = z.object({
  unread: z.stringbool().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export const listNotificationsResponseSchema = z.object({
  items: z.array(notificationSchema),
  unreadCount: z.number().int(),
});
export type ListNotificationsResponse = z.infer<typeof listNotificationsResponseSchema>;

/** POST /api/notifications/read: either ids or all. */
export const markNotificationsReadBodySchema = z
  .object({
    ids: z.array(uuidSchema).min(1).max(500).optional(),
    all: z.literal(true).optional(),
  })
  .refine((v) => (v.ids ? !v.all : v.all === true), 'Send either ids or all: true');
export type MarkNotificationsReadBody = z.infer<typeof markNotificationsReadBodySchema>;
export const markNotificationsReadResponseSchema = z.object({ updated: z.number().int() });

// ---------------------------------------------------------------- health, doctor, install

/** GET /api/health (liveness) */
export const healthResponseSchema = z.object({ status: z.literal('ok'), time: isoDateTimeSchema });

export const healthCheckSchema = z.object({ ok: z.boolean(), detail: z.string().optional() });
/** GET /api/healthz (deep health, engine.md §13.6). 503 when status is `fail`. */
export const healthzResponseSchema = z.object({
  status: z.enum(['ok', 'fail']),
  checks: z.object({
    database: healthCheckSchema,
    dispatcher: healthCheckSchema,
    unclaimed: healthCheckSchema,
    media: healthCheckSchema,
  }),
  dispatcherLastTickAt: nullableIsoDateTime,
});
export type HealthzResponse = z.infer<typeof healthzResponseSchema>;

export const DOCTOR_STATUSES = ['pass', 'warn', 'fail'] as const;
export type DoctorStatus = (typeof DOCTOR_STATUSES)[number];
export const doctorCheckSchema = z.object({
  id: z.string(),
  label: z.string(),
  status: z.enum(DOCTOR_STATUSES),
  detail: z.string(),
});
export type DoctorCheck = z.infer<typeof doctorCheckSchema>;

/** GET /api/doctor (same checks as `npm run doctor`, first-run.md §12) */
export const doctorResponseSchema = z.object({
  checks: z.array(doctorCheckSchema),
  summary: z.object({ pass: z.number().int(), warn: z.number().int(), fail: z.number().int() }),
});
export type DoctorResponse = z.infer<typeof doctorResponseSchema>;

/**
 * GET /api/install (public): lets the auth screen decide between sign-up and sign-in
 * (ui.md §3.1: signup appears only when the install has no owner).
 */
export const installStatusResponseSchema = z.object({
  hasOwner: z.boolean(),
  sandboxEnabled: z.boolean(),
  /** True while there is no owner and this install asks for its setup key on the sign-up screen. */
  setupKeyRequired: z.boolean(),
  /** The sign-in screen offers "Try it as a guest" (ADR 0023). */
  guestLogin: z.boolean(),
});

/** Carries the setup key with the sign-up request (never stored by the browser). */
export const SETUP_KEY_HEADER = 'x-cloudy-setup-key';
export type InstallStatusResponse = z.infer<typeof installStatusResponseSchema>;

// ---------------------------------------------------------------- sandbox feed (with ENABLE_SANDBOX)

export const sandboxPostSchema = z.object({
  id: z.string(),
  channelId: uuidSchema,
  /** The idempotency key / part key the post was created for. */
  partKey: z.string(),
  kind: z.enum(['root', 'reply', 'comment']),
  parentId: z.string().nullable(),
  text: z.string(),
  mediaCount: z.number().int(),
  permalink: z.string(),
  createdAt: isoDateTimeSchema,
  /** When the post becomes visible to lookups (read-after-write delay). */
  visibleAt: isoDateTimeSchema,
  /** Requests to publish this part. */
  requestCount: z.number().int(),
  /** Times Cloudy asked what became of a request whose reply was lost. */
  checkCount: z.number().int(),
  /** Times the platform answered "wait" (429). */
  waitCount: z.number().int(),
  /** Posts the platform holds for this part key: 1, or something went out twice. */
  postsForPartKey: z.number().int(),
});
export type SandboxPost = z.infer<typeof sandboxPostSchema>;

/** GET /api/sandbox/feed?channelId */
export const sandboxFeedQuerySchema = z.object({ channelId: uuidSchema.optional() });
export const sandboxFeedResponseSchema = z.object({
  posts: z.array(sandboxPostSchema),
  counters: z.object({
    /** Parts with more than one post, among the posts above. */
    duplicatePartKeys: z.number().int(),
  }),
});
export type SandboxFeedResponse = z.infer<typeof sandboxFeedResponseSchema>;
