import { z } from 'zod';
import { IDEMPOTENCY_STRATEGIES } from '../ledger';
import { CONNECTOR_IDS } from '../platforms/types';
import { SANDBOX_PROFILES } from '../platforms/sandbox';
import { FACEBOOK_PAGE_ID_PATTERN } from '../platforms/facebook';
import { INSTAGRAM_LIMITS, INSTAGRAM_PROFESSIONAL_ACCOUNT_TYPES } from '../platforms/instagram';
import { channelHealthSchema, isoDateTimeSchema, jsonObjectSchema, nullableIsoDateTime, quotaSchema, uuidSchema } from './common';

const connectorId = z.enum(CONNECTOR_IDS);

// ---------------------------------------------------------------- app credentials (Settings → Platform apps)

/** Platforms that take an owner-supplied developer app. */
export const APP_CREDENTIAL_PLATFORMS = ['youtube', 'linkedin'] as const;
export type AppCredentialPlatform = (typeof APP_CREDENTIAL_PLATFORMS)[number];
export const appCredentialPlatformSchema = z.enum(APP_CREDENTIAL_PLATFORMS);

/** Never carries the secret: only `hasSecret`. */
export const appCredentialSchema = z.object({
  id: uuidSchema,
  platform: appCredentialPlatformSchema,
  mode: z.literal('byo'),
  clientId: z.string(),
  label: z.string().nullable(),
  hasSecret: z.boolean(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type AppCredential = z.infer<typeof appCredentialSchema>;

/** GET /api/app-credentials */
export const listAppCredentialsResponseSchema = z.object({
  items: z.array(appCredentialSchema),
  /** Redirect URIs the owner registers in their platform app (copy buttons in Settings). */
  redirectUris: z.record(z.string(), z.array(z.string())),
});
export type ListAppCredentialsResponse = z.infer<typeof listAppCredentialsResponseSchema>;

/** PUT /api/app-credentials/:platform. `clientSecret` may be omitted to keep the saved one. */
export const putAppCredentialBodySchema = z.object({
  clientId: z.string().trim().min(1).max(512),
  clientSecret: z.string().trim().min(1).max(512).optional(),
  label: z.string().trim().max(80).nullable().optional(),
});
export type PutAppCredentialBody = z.infer<typeof putAppCredentialBodySchema>;
export const putAppCredentialResponseSchema = z.object({ appCredential: appCredentialSchema });

// ---------------------------------------------------------------- connectors (GET /api/connectors)

export const SETUP_ISSUE_CODES = ['needs_app_credential', 'needs_media_public_url', 'disabled'] as const;

export const connectorInfoSchema = z.object({
  id: connectorId,
  name: z.string(),
  version: z.string(),
  connect: z.enum(['token_paste', 'oauth2_pkce', 'oauth2', 'none']),
  appCredential: z.enum(['none', 'required']),
  scopes: z.array(z.string()),
  postTypes: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      media: z.object({ min: z.number().int(), max: z.number().int(), kinds: z.array(z.enum(['image', 'video'])) }),
    }),
  ),
  capabilities: z.object({
    nativeSchedule: z.boolean(),
    readBack: z.boolean(),
    delete: z.boolean(),
    metrics: z.boolean(),
    altText: z.boolean(),
    firstComment: z.boolean(),
    threads: z.boolean(),
  }),
  text: z.object({
    maxChars: z.number(),
    counting: z.enum(['chars', 'graphemes', 'bytes']),
    fields: z.array(jsonObjectSchema),
  }),
  mediaRules: z.record(z.string(), jsonObjectSchema),
  /** JSON Schema of the post settings (zod → JSON Schema). */
  settingsJsonSchema: jsonObjectSchema,
  idempotency: z.enum(IDEMPOTENCY_STRATEGIES),
  apiVersion: z.object({ value: z.string(), sunset: z.string().optional() }),
  setup: z.object({
    ready: z.boolean(),
    issues: z.array(z.object({ code: z.enum(SETUP_ISSUE_CODES), message: z.string() })),
  }),
});
export type ConnectorInfo = z.infer<typeof connectorInfoSchema>;
export const listConnectorsResponseSchema = z.object({ items: z.array(connectorInfoSchema) });
export type ListConnectorsResponse = z.infer<typeof listConnectorsResponseSchema>;

// ---------------------------------------------------------------- channels

export const channelSchema = z.object({
  id: uuidSchema,
  connectorId,
  externalId: z.string(),
  displayName: z.string(),
  handle: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  health: channelHealthSchema,
  healthReason: z.string().nullable(),
  /** Access-token (or long-lived token) expiry, for the countdown on the card. */
  tokenExpiresAt: nullableIsoDateTime,
  quota: quotaSchema.nullable(),
  /** Non-secret connector settings (e.g. sandbox profile). */
  settings: jsonObjectSchema,
  capabilities: jsonObjectSchema,
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type Channel = z.infer<typeof channelSchema>;

/** GET /api/channels */
export const listChannelsResponseSchema = z.object({ items: z.array(channelSchema) });
export type ListChannelsResponse = z.infer<typeof listChannelsResponseSchema>;

/** POST /api/channels/:id/refresh */
export const channelResponseSchema = z.object({ channel: channelSchema });
export type ChannelResponse = z.infer<typeof channelResponseSchema>;

/** POST /api/channels/:id/check */
export const channelCheckResponseSchema = z.object({
  channel: channelSchema,
  probe: z.object({
    health: channelHealthSchema,
    reason: z.string().nullable(),
    quota: quotaSchema.nullable(),
  }),
});
export type ChannelCheckResponse = z.infer<typeof channelCheckResponseSchema>;

/**
 * GET /api/channels/:id/places?q=… (platforms/instagram.md §4a): places to tag a post with. With no
 * `q` (or an empty one): the presets and the places used on earlier posts, without a platform call.
 */
export const placeSearchQuerySchema = z.object({
  q: z
    .string()
    .trim()
    .max(300)
    .refine((v) => v === '' || v.length >= 2, 'Type at least 2 characters')
    .default(''),
});
export type PlaceSearchQuery = z.infer<typeof placeSearchQuerySchema>;

/** preset; recent: used on an earlier post; search: the platform's name search; link: a pasted link or ID. */
export const PLACE_SOURCES = ['preset', 'recent', 'search', 'link'] as const;
export type PlaceSource = (typeof PLACE_SOURCES)[number];

export const placeSchema = z.object({
  id: z.string(),
  /** Empty when Cloudy could not learn the name; the user names the place before using it. */
  name: z.string(),
  /** City and country (or street), when known. */
  address: z.string().nullable(),
  /** True when Cloudy or the platform confirmed this is a place the platform can use. */
  checked: z.boolean(),
  source: z.enum(PLACE_SOURCES),
  /** The name is Cloudy's guess (from the pasted link) or empty: the user confirms it or types one. */
  nameIsGuess: z.boolean(),
});
export type Place = z.infer<typeof placeSchema>;

export const placeSearchResponseSchema = z.object({
  items: z.array(placeSchema),
  /** Why the platform's name search added nothing, when it could not run (for example, Meta refused it). */
  note: z.string().nullable(),
});
export type PlaceSearchResponse = z.infer<typeof placeSearchResponseSchema>;

/**
 * GET /api/channels/:id/audio?type=…&q=… (platforms/instagram.md §4b): tracks a reel can use. With
 * no `q` (or an empty one): what the platform offers as trending for that type.
 */
export const AUDIO_TRACK_TYPES = ['music', 'original_sound'] as const;
export type AudioTrackType = (typeof AUDIO_TRACK_TYPES)[number];

export const audioSearchQuerySchema = z.object({
  type: z.enum(AUDIO_TRACK_TYPES).default('music'),
  q: z.string().trim().max(100).default(''),
});
export type AudioSearchQuery = z.infer<typeof audioSearchQuerySchema>;

export const audioTrackSchema = z.object({
  id: z.string(),
  type: z.enum(AUDIO_TRACK_TYPES),
  title: z.string(),
  /** Music: the artist. Original sounds: null (see `username`). */
  artist: z.string().nullable(),
  /** Original sounds: the account whose sound it is, without the @. */
  username: z.string().nullable(),
  durationMs: z.number().int().nullable(),
  /** An https picture (album cover, or the account's picture), straight from the platform. */
  coverUrl: z.string().nullable(),
  /** An https preview the browser may play; it expires (Meta: about 1.5 days). */
  previewUrl: z.string().nullable(),
});
export type AudioTrack = z.infer<typeof audioTrackSchema>;

export const audioSearchResponseSchema = z.object({
  items: z.array(audioTrackSchema),
  /** Why the platform's search gave nothing, when it could not run (for example, Meta refused it). */
  note: z.string().nullable(),
});
export type AudioSearchResponse = z.infer<typeof audioSearchResponseSchema>;

// ---------------------------------------------------------------- connect flows

/**
 * POST /api/connect/instagram/token. `tokenLifetimeDays` is the lifetime shown in the owner's Meta
 * login configuration (platforms/instagram.md §3); null means the token does not expire.
 */
export const connectInstagramTokenBodySchema = z.object({
  accessToken: z.string().trim().min(20, 'That does not look like an access token').max(4096),
  tokenLifetimeDays: z
    .number('Enter the number of days, or choose "Never expires"')
    .int('Enter whole days')
    .min(1, 'At least 1 day')
    .max(INSTAGRAM_LIMITS.tokenLifetimeMaxDays, `At most ${INSTAGRAM_LIMITS.tokenLifetimeMaxDays} days`)
    .nullable(),
});
export type ConnectInstagramTokenBody = z.infer<typeof connectInstagramTokenBodySchema>;

export const connectInstagramTokenResponseSchema = z.object({
  channel: channelSchema,
  /** True when an existing channel (same external id) got the new token. */
  reconnected: z.boolean(),
  account: z.object({
    username: z.string(),
    /** Business or Creator when Meta reports it; null when it does not (Unified login). */
    accountType: z.enum(INSTAGRAM_PROFESSIONAL_ACCOUNT_TYPES).nullable(),
    /** Token expiry from the lifetime the owner entered; null when it does not expire. */
    expiresAt: isoDateTimeSchema.nullable(),
  }),
});
export type ConnectInstagramTokenResponse = z.infer<typeof connectInstagramTokenResponseSchema>;

/**
 * POST /api/connect/facebook/token (platforms/facebook.md §2). The token is a long-lived user token
 * (or a Page token). Without `pageId`, a token that covers several Pages answers `choose_page`, and
 * the person sends the same token again with the Page they picked. Only the Page's token is stored.
 */
export const connectFacebookTokenBodySchema = z.object({
  accessToken: z.string().trim().min(20, 'That does not look like an access token').max(4096),
  pageId: z.string().regex(FACEBOOK_PAGE_ID_PATTERN, 'Not a Facebook Page ID').optional(),
});
export type ConnectFacebookTokenBody = z.infer<typeof connectFacebookTokenBodySchema>;

export const facebookPageChoiceSchema = z.object({ id: z.string(), name: z.string() });
export type FacebookPageChoice = z.infer<typeof facebookPageChoiceSchema>;

export const connectFacebookTokenResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('connected'),
    channel: channelSchema,
    /** True when an existing channel (same Page) got the new token. */
    reconnected: z.boolean(),
    page: z.object({
      name: z.string(),
      /** When Meta says the token runs out; null when it does not, or when Meta did not say (`expiryKnown`). */
      expiresAt: isoDateTimeSchema.nullable(),
      expiryKnown: z.boolean(),
    }),
  }),
  z.object({
    status: z.literal('choose_page'),
    /** The Pages this token can post to (names and ids only; never a token). */
    pages: z.array(facebookPageChoiceSchema).min(2),
  }),
]);
export type ConnectFacebookTokenResponse = z.infer<typeof connectFacebookTokenResponseSchema>;

/** GET /api/connect/youtube/start: 302 to Google. Optional channel to reconnect. */
export const youtubeStartQuerySchema = z.object({
  reconnectChannelId: uuidSchema.optional(),
});

/** GET /api/connect/youtube/callback: Google's redirect back. Ends in a 302 to APP_URL/channels?connected=… */
export const youtubeCallbackQuerySchema = z.object({
  code: z.string().optional(),
  state: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
  scope: z.string().optional(),
});

/** GET /api/connect/:connector/start for any OAuth connector (YouTube, LinkedIn). */
export const oauthStartQuerySchema = youtubeStartQuerySchema;
/** GET /api/connect/:connector/callback for any OAuth connector: the provider's redirect back. */
export const oauthCallbackQuerySchema = youtubeCallbackQuerySchema;

/** Query values the callback appends to APP_URL/channels. */
export const connectResultQuerySchema = z.object({
  connected: z.string().optional(), // channel id
  error: z.string().optional(), // short code
  message: z.string().optional(),
});

/** POST /api/connect/sandbox */
export const connectSandboxBodySchema = z.object({
  displayName: z.string().trim().min(1).max(60).optional(),
  profile: z.enum(SANDBOX_PROFILES).default('reliable'),
  idempotency: z.enum(IDEMPOTENCY_STRATEGIES).default('native_key'),
});
export type ConnectSandboxBody = z.input<typeof connectSandboxBodySchema>;
export const connectSandboxResponseSchema = z.object({ channel: channelSchema });
