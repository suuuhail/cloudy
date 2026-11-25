/**
 * Invited users (ADR 0009): the owner's Users page, invite links, and password reset links.
 *
 * Only the owner reaches /api/users and /api/invites; for anyone else they do not exist (404).
 * POST /api/password-reset is public: the one-time code in the link is the proof.
 */
import { z } from 'zod';
import { isoDateTimeSchema, uuidSchema } from './common';

/** Carries the invite code with the sign-up request. The code lives after `#` in the link, so it never reaches a server log. */
export const INVITE_HEADER = 'x-cloudy-invite';

/** An invite is good for one account and this many days. */
export const INVITE_TTL_DAYS = 7;
/** A password reset link is good for this many minutes. */
export const PASSWORD_RESET_TTL_MINUTES = 60;

/** Path of the page an invite link opens (the code follows after `#`). */
export const JOIN_PATH = '/join';
/** Path of the page a password reset link opens (the code follows after `#`). */
export const RESET_PASSWORD_PATH = '/reset-password';

/** Better Auth user ids are strings, not uuids. */
const userIdSchema = z.string().min(1).max(36);

export const userSummarySchema = z.object({
  id: userIdSchema,
  name: z.string(),
  email: z.string(),
  /** The install's owner (the first account). */
  isOwner: z.boolean(),
  disabled: z.boolean(),
  joinedAt: isoDateTimeSchema,
  /** The newest session's start; null when the user has never signed in since. */
  lastSignedInAt: isoDateTimeSchema.nullable(),
  /** Connected channels (not removed). */
  channels: z.number().int(),
  /** Media kept in Cloudy: uploads and their fixed copies. */
  storageUsedBytes: z.number(),
  /** null: no limit (the owner). */
  storageLimitMb: z.number().int().nullable(),
  /** May use the Campaigns section (ADR 0012). Always true for the owner. */
  campaignTools: z.boolean(),
});
export type UserSummary = z.infer<typeof userSummarySchema>;

/** An open invite: not used, not revoked, not expired. The link itself is shown only once, when it is made. */
export const inviteSchema = z.object({
  id: uuidSchema,
  note: z.string().nullable(),
  createdAt: isoDateTimeSchema,
  expiresAt: isoDateTimeSchema,
});
export type Invite = z.infer<typeof inviteSchema>;

/** GET /api/users */
export const listUsersResponseSchema = z.object({
  users: z.array(userSummarySchema),
  invites: z.array(inviteSchema),
  /** The storage cap a new invited user gets (USER_STORAGE_LIMIT_MB). */
  defaultStorageLimitMb: z.number().int(),
});
export type ListUsersResponse = z.infer<typeof listUsersResponseSchema>;

/** POST /api/invites */
export const createInviteBodySchema = z.object({
  /** Who the invite is for, as a reminder to the owner. Never shown to the person invited. */
  note: z.string().trim().max(120).optional(),
});
export type CreateInviteBody = z.infer<typeof createInviteBodySchema>;
export const createInviteResponseSchema = z.object({
  invite: inviteSchema,
  /** Shown once; Cloudy keeps only a hash of the code in it. */
  link: z.string().url(),
});
export type CreateInviteResponse = z.infer<typeof createInviteResponseSchema>;

/** PUT /api/users/:id/storage-limit */
export const userStorageLimitBodySchema = z.object({
  limitMb: z.number().int().min(0).max(10_000_000),
});
export type UserStorageLimitBody = z.infer<typeof userStorageLimitBodySchema>;

/** PUT /api/users/:id/campaign-tools (ADR 0012) */
export const userCampaignToolsBodySchema = z.object({ on: z.boolean() });
export type UserCampaignToolsBody = z.infer<typeof userCampaignToolsBodySchema>;

/** POST /api/users/:id/reset-link */
export const resetLinkResponseSchema = z.object({
  /** Shown once; Cloudy keeps only a hash of the code in it. */
  link: z.string().url(),
  expiresAt: isoDateTimeSchema,
});
export type ResetLinkResponse = z.infer<typeof resetLinkResponseSchema>;

/** POST /api/password-reset (public) */
export const passwordResetBodySchema = z.object({
  code: z.string().min(20).max(200),
  newPassword: z.string().min(8).max(128),
});
export type PasswordResetBody = z.infer<typeof passwordResetBodySchema>;
