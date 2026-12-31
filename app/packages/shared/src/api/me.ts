import { z } from 'zod';
import { MEMBER_ROLES } from '../ledger';
import { isoDateTimeSchema, timeZoneSchema, uuidSchema } from './common';

export const MAX_LATENESS_MINUTES_LIMIT = 24 * 60;

export const workspaceSchema = z.object({
  id: uuidSchema,
  name: z.string(),
  timezone: z.string(),
  maxLatenessMinutes: z.number().int(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type Workspace = z.infer<typeof workspaceSchema>;

/** Better Auth user (its ids are strings, not uuids). */
export const userSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  image: z.string().nullable(),
});
export type User = z.infer<typeof userSchema>;

/** GET /api/me */
export const meResponseSchema = z.object({
  user: userSchema,
  workspace: workspaceSchema,
  role: z.enum(MEMBER_ROLES),
  /** The install's owner (ADR 0009): sees the Users page and Settings → Platform apps. */
  isOwner: z.boolean(),
  /** The Campaigns section (ADR 0012): the owner always, an invited user once the owner switches it on. */
  campaignTools: z.boolean(),
  /** Media kept in Cloudy against the workspace's cap (null: no cap). */
  storage: z.object({ usedBytes: z.number(), limitMb: z.number().int().nullable() }),
  /** A guest of the demo (ADR 0023): text posts to the Sandbox, until `guestEndsAt`. */
  isGuest: z.boolean(),
  guestEndsAt: isoDateTimeSchema.nullable(),
});
export type MeResponse = z.infer<typeof meResponseSchema>;

/** PATCH /api/workspace */
export const workspacePatchSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    timezone: timeZoneSchema.optional(),
    maxLatenessMinutes: z.number().int().min(1).max(MAX_LATENESS_MINUTES_LIMIT).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type WorkspacePatch = z.infer<typeof workspacePatchSchema>;
export const workspacePatchResponseSchema = z.object({ workspace: workspaceSchema });

/**
 * Better Auth bodies used by the sign-up / sign-in screen (POST /api/auth/sign-up/email and
 * /api/auth/sign-in/email). `timezone` (browser IANA zone) seeds the first workspace.
 */
export const signUpBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
  email: z.email(),
  password: z.string().min(8).max(128),
  timezone: timeZoneSchema.optional(),
});
export type SignUpBody = z.infer<typeof signUpBodySchema>;

export const signInBodySchema = z.object({
  email: z.email(),
  password: z.string().min(1).max(128),
  rememberMe: z.boolean().optional(),
});
export type SignInBody = z.infer<typeof signInBodySchema>;

/** Header carrying the browser time zone at sign-up (alternative to the body field). */
export const TIMEZONE_HEADER = 'x-cloudclipp-timezone';
