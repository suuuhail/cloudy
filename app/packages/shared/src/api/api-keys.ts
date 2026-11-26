/**
 * API keys (ADR 0011): a program on the user's PC (their uploader, their AI) calls Cloudy's API
 * with a key instead of a signed-in browser.
 *
 * - A user makes keys on Settings → API keys. A key is shown once; Cloudy keeps only a hash.
 * - A key reaches only its user's own workspace, and only the endpoints its scopes allow (the
 *   `keyScope` of each entry in endpoints.ts). Every other endpoint refuses a key.
 * - A key is sent as `Authorization: Bearer <key>`, never together with a session cookie.
 * - Managing keys needs the signed-in browser: a key cannot make, list or revoke keys.
 */
import { z } from 'zod';
import { isoDateTimeSchema, uuidSchema } from './common';

/** Every key starts with this, so a key pasted in the wrong place is easy to recognise. */
export const API_KEY_PREFIX = 'cloudy_ak_';

/**
 * What a key may do. Each is separate: a key with `drafts` but not `schedule` can prepare posts
 * that only the user (or a key with `schedule`) gives a time.
 */
export const API_KEY_SCOPES = ['read', 'media', 'drafts', 'schedule', 'campaigns', 'submissions'] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];
export const apiKeyScopeSchema = z.enum(API_KEY_SCOPES);

/** What each scope allows, in the words the settings page shows. */
export const API_KEY_SCOPE_TEXT: Readonly<Record<ApiKeyScope, string>> = {
  read: 'Read channels, campaigns, posts and their state, live links and notifications',
  media: 'Upload and delete media',
  drafts: 'Create and edit draft posts, set campaign labels, create campaigns',
  schedule: 'Give posts a time, move them, publish now and cancel',
  campaigns: "Save campaigns' details and switch them on or off (needs Campaign tools)",
  submissions: 'Send your Content Rewards sign-in, list submissions and try them again (needs Campaign tools)',
};

/** The most open keys one user may hold. */
export const API_KEY_MAX_PER_USER = 10;
/** Expiry choices offered by the settings page, in days (null: no expiry). */
export const API_KEY_EXPIRY_DAYS = [30, 90, 365] as const;
/** Writes (POST, PUT, PATCH, DELETE) one key may make per minute. */
export const API_KEY_WRITES_PER_MINUTE = 60;

/** A key as listed: never the key itself. */
export const apiKeySchema = z.object({
  id: uuidSchema,
  name: z.string(),
  /** The first characters of the key, to tell keys apart. */
  prefix: z.string(),
  scopes: z.array(apiKeyScopeSchema),
  createdAt: isoDateTimeSchema,
  /** null: the key does not expire. */
  expiresAt: isoDateTimeSchema.nullable(),
  /** Updated at most once a minute. */
  lastUsedAt: isoDateTimeSchema.nullable(),
});
export type ApiKey = z.infer<typeof apiKeySchema>;

/** GET /api/api-keys: the signed-in user's open keys (not revoked, not expired). */
export const listApiKeysResponseSchema = z.object({ keys: z.array(apiKeySchema) });
export type ListApiKeysResponse = z.infer<typeof listApiKeysResponseSchema>;

/** POST /api/api-keys */
export const createApiKeyBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
  scopes: z
    .array(apiKeyScopeSchema)
    .min(1, 'Choose at least one thing the key may do')
    .refine((s) => new Set(s).size === s.length, 'Each scope once'),
  /** Days until the key stops working; omitted or null: never. */
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
});
export type CreateApiKeyBody = z.input<typeof createApiKeyBodySchema>;

export const createApiKeyResponseSchema = z.object({
  key: apiKeySchema,
  /** Shown once. Cloudy keeps only its hash, so it cannot be shown again. */
  secret: z.string(),
});
export type CreateApiKeyResponse = z.infer<typeof createApiKeyResponseSchema>;
