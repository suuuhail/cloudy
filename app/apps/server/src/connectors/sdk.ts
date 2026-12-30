/**
 * Connector contract (docs/spec/connectors.md). The engine, API and UI are platform-agnostic: they
 * read a connector's Manifest and call its operations. No `if (platform === …)` outside
 * `connectors/<id>/`.
 *
 * Operations never touch the database. They return data; the engine persists it.
 */
import type { Readable } from 'node:stream';
import { z } from 'zod';
import {
  CHANNEL_HEALTH,
  ERROR_KINDS,
  IDEMPOTENCY_STRATEGIES,
  type AssetKind,
  type AttemptOutcome,
  type ChannelHealth,
  type ConnectorId,
  type CredentialKind,
  type ErrorKind,
  type IdempotencyStrategy,
  type MediaProbe,
  type PartKind,
  type PlatformData,
  type ValidationResult,
} from '@cloudclipp/shared';
import type { Logger } from '../log';
import type { HttpClient } from './http';

export { ERROR_KINDS, type ErrorKind } from '@cloudclipp/shared';

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

// =================================================================================================
// Manifest (connectors.md §2): data only. The platform data lives in packages/shared so the web
// composer validates with the same numbers; the manifest is that data.
// =================================================================================================

export type Manifest = PlatformData;

const bucketSchema = z.object({
  scope: z.enum(['channel', 'app', 'ip']),
  op: z.string().min(1),
  kind: z.enum(['bucket', 'rolling', 'calendar']),
  capacity: z.number().int().min(0),
  windowSeconds: z.number().int().positive().optional(),
  resetTz: z.string().optional(),
});

/** Structural validation of a manifest (contract test #1). */
export const manifestSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9_]*$/),
    name: z.string().min(1),
    version: z.string().min(1),
    connect: z.enum(['token_paste', 'oauth2_pkce', 'oauth2', 'none']),
    appCredential: z.enum(['none', 'required']),
    scopes: z.array(z.string()),
    postTypes: z
      .array(
        z.object({
          id: z.string().min(1),
          label: z.string().min(1),
          media: z
            .object({ min: z.number().int().min(0), max: z.number().int().min(0), kinds: z.array(z.enum(['image', 'video'])) })
            .refine((m) => m.min <= m.max, 'media.min must be <= media.max'),
        }),
      )
      .min(1),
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
      maxChars: z.number().int().positive(),
      counting: z.enum(['chars', 'graphemes', 'bytes']),
      fields: z.array(z.object({ id: z.string(), max: z.number().int().positive() }).loose()),
    }),
    mediaRules: z.record(z.string(), z.object({ image: z.object({}).loose().optional(), video: z.object({}).loose().optional() })),
    settingsSchema: z.custom<z.ZodType>((v) => v instanceof z.ZodType, 'settingsSchema must be a zod schema'),
    idempotency: z.enum(IDEMPOTENCY_STRATEGIES),
    secondaryIdempotency: z.enum(IDEMPOTENCY_STRATEGIES).optional(),
    prepareLeadSeconds: z.custom<Manifest['prepareLeadSeconds']>((v) => typeof v === 'function', 'prepareLeadSeconds must be a function'),
    rate: z.array(bucketSchema),
    token: z.object({
      lifetimeSeconds: z.number().int().positive().optional(),
      refresh: z.enum(['oauth_refresh', 'exchange', 'none']),
      refreshAfterSeconds: z.number().int().positive().optional(),
      skewSeconds: z.number().int().min(0),
    }).loose(),
    verifyDelays: z.array(z.number().int().positive()),
    apiVersion: z.object({ value: z.string().min(1), sunset: z.string().optional() }),
    permalink: z.enum(['required', 'deferred', 'none']),
  })
  .loose()
  .superRefine((m, ctx) => {
    for (const t of m.postTypes) {
      if (!m.mediaRules[t.id]) ctx.addIssue({ code: 'custom', message: `mediaRules missing for post type ${t.id}`, path: ['mediaRules', t.id] });
    }
    if (m.capabilities.readBack && m.verifyDelays.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'readBack connectors need verifyDelays', path: ['verifyDelays'] });
    }
  });

export function validateManifest(m: Manifest): { ok: true } | { ok: false; issues: string[] } {
  const r = manifestSchema.safeParse(m);
  return r.success ? { ok: true } : { ok: false, issues: r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) };
}

// =================================================================================================
// Context (connectors.md §3)
// =================================================================================================

/** The channel an operation acts for. Settings are non-secret connector settings (channel.settings). */
export interface ChannelRef {
  id: string;
  workspaceId: string;
  connectorId: ConnectorId;
  externalId: string;
  settings: JsonObject;
  appCredentialId: string | null;
}

/** An asset, or one of its renditions. */
export interface MediaRef {
  assetId: string;
  renditionId?: string | null;
}

/** Media helpers bound to the channel's workspace (implemented by the media module). */
export interface MediaHelpers {
  /** Read stream of the asset (or rendition) bytes; `range` is inclusive like HTTP Range. */
  openStream(ref: MediaRef, range?: { start: number; end?: number }): Promise<Readable>;
  /** Size in bytes. */
  size(ref: MediaRef): Promise<number>;
  /** Signed public https URL on MEDIA_PUBLIC_URL (`/m/:token`), default TTL 24 h. Throws when MEDIA_PUBLIC_URL is unset. */
  publicUrl(ref: MediaRef, ttlSeconds?: number): string;
}

/** The owner's own platform app (e.g. Google client), when the manifest requires one. */
export interface AppCredentialAccess {
  id: string;
  clientId: string;
  /** Decrypted on demand; never log it. */
  getClientSecret(): Promise<string>;
}

/** Non-secret runtime settings connectors may need. */
export interface ConnectorRuntimeConfig {
  appUrl: string;
  mediaPublicUrl: string | undefined;
  instagramGraphVersion: string;
  /** `Linkedin-Version` header value, YYYYMM (LINKEDIN_API_VERSION). */
  linkedinApiVersion: string;
  /** Base URL of the Sandbox platform, which the HTTP client answers inside the program (sandbox/api.ts). */
  sandboxBaseUrl: string;
}

export interface BaseCtx {
  http: HttpClient;
  log: Logger;
  now(): Date;
  /** Abort signal for the operation deadline. */
  signal: AbortSignal;
  config: ConnectorRuntimeConfig;
}

/** Context of operations on an existing channel. */
export interface Ctx extends BaseCtx {
  channel: ChannelRef;
  /** A fresh access token via the engine's single-flight refresh. Never log it. */
  getAccessToken(): Promise<string>;
  media: MediaHelpers;
  app?: AppCredentialAccess;
  /**
   * Set by the engine for `commit` and `nativeSchedule` only: persists `part.prepared_ref` in its
   * own committed transaction and resolves after the commit. Connectors call it before sending
   * anything irreversible when a resumable session must survive a crash (platforms/youtube.md §3:
   * store the session URI before any bytes are sent). If it throws, send nothing (not_sent).
   */
  checkpoint?(ref: PreparedRef): Promise<void>;
}

/** Context of `connect()` (no channel yet). */
export interface ConnectCtx extends BaseCtx {
  workspaceId: string;
  app?: AppCredentialAccess;
}

/** Context of `refresh()`. */
export interface RefreshCtx extends BaseCtx {
  channel: ChannelRef;
  app?: AppCredentialAccess;
}

// =================================================================================================
// Inputs
// =================================================================================================

export type ConnectInput =
  /**
   * `expiresAt`: the token's expiry as the owner stated it (null: it does not expire). Present when
   * the platform cannot report it (platforms/instagram.md §3). `accountId`: which of the token's
   * accounts to connect, when it covers several (platforms/facebook.md §2: a Page).
   */
  | { kind: 'token'; accessToken: string; expiresAt?: Date | null; accountId?: string }
  /** `codeVerifier` is present only for platforms whose sign-in uses PKCE. */
  | { kind: 'oauth_code'; code: string; redirectUri: string; codeVerifier?: string }
  | { kind: 'none'; options: JsonObject };

/** Decrypted credential secret passed to `refresh()` (shape: vault/credentials.ts tokenSecretSchema). */
export interface CredentialSecret {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  scope?: string;
  [extra: string]: JsonValue | undefined;
}

export interface CredentialData {
  kind: CredentialKind;
  secret: CredentialSecret;
  expiresAt: Date | null;
  refreshAfter: Date | null;
}

export interface PartMedia {
  assetId: string;
  /** Rendition chosen for this channel (a fix), or null for the original. */
  renditionId: string | null;
  kind: AssetKind;
  mime: string;
  bytes: number;
  probe: MediaProbe;
  altText: string | null;
  coverMs: number | null;
}

/** One part as the engine hands it to a connector. */
export interface PartInput {
  id: string;
  deliveryId: string;
  seq: number;
  kind: PartKind;
  /** Effective text for this part (override or piece text, or the reply text). */
  text: string;
  postTypeId: string;
  media: readonly PartMedia[];
  /** Platform id of the previous part (replies/comments). */
  parentPlatformId: string | null;
  dueAt: Date;
}

/** Probe data for `validate()` (pure; the composer pre-flight uses the same function). */
export interface AssetProbeInput {
  assetId: string;
  kind: AssetKind;
  mime: string;
  bytes: number;
  probe: MediaProbe;
}

/** What prepare stored for a part (`part.prepared_ref`): container ids, upload-session URLs… */
export type PreparedRef = JsonObject;

export interface AttemptInput {
  id: string;
  attemptNo: number;
  idemKey: string;
  outcome: AttemptOutcome;
  dispatchedAt: Date;
  deadlineAt: Date;
  platformId: string | null;
  /**
   * Platform post ids already recorded for OTHER parts of this channel (recent ones). A lookup
   * (fingerprint search) must never return one of these: identical text posted by another delivery
   * is not this part's post (one platform post never belongs to two deliveries). The engine also
   * refuses such a `found` on its own, so this is how a lookup can keep searching instead.
   */
  claimedPlatformIds?: readonly string[];
}

// =================================================================================================
// Results
// =================================================================================================

export interface ConnectResult {
  externalId: string;
  displayName: string;
  handle: string | null;
  avatarUrl: string | null;
  /** Null for connectors without auth (sandbox). */
  credential: CredentialData | null;
  capabilities: JsonObject;
  /** Initial channel.settings (non-secret). */
  settings: JsonObject;
  /** Extra facts for the connect response (e.g. account type). Never secrets. */
  info?: JsonObject;
}

export interface RefreshResult {
  credential: CredentialData;
}

export interface ProbeResult {
  health: ChannelHealth;
  reason?: string;
  quota?: { used: number; total: number; resetAt: Date | null };
}

export type PrepareOutcome =
  | { status: 'prepared'; preparedRef: PreparedRef; expiresAt?: Date }
  | { status: 'failed'; kind: Exclude<ErrorKind, 'outcome_unknown'>; message: string; platformCode?: string; retryAt?: Date; rule?: string };

/** Evidence shown in needs_review (redacted; no secrets). */
export type Evidence = JsonObject;

declare const platformIdBrand: unique symbol;
/** A non-empty platform post id. Only `platformId()` creates one, so `accepted` always carries proof (I6). */
export type PlatformId = string & { readonly [platformIdBrand]: true };

export class ConnectorContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectorContractError';
  }
}

export function platformId(raw: unknown): PlatformId {
  const s = typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : raw;
  if (typeof s !== 'string' || s.trim() === '') throw new ConnectorContractError('accepted requires a non-empty platform post id');
  return s as PlatformId;
}

/** connectors.md §3: closed union; `accepted` cannot be built without a PlatformId. */
export type Outcome =
  | { outcome: 'accepted'; platformId: PlatformId; permalink?: string }
  | {
      outcome: 'rejected';
      kind: Exclude<ErrorKind, 'outcome_unknown'>;
      platformCode?: string;
      message: string;
      /** rate_limited: when to retry; quota_exhausted: when the quota resets. */
      retryAt?: Date;
      /** validation(field) */
      field?: string;
      /** media_rejected(rule) */
      rule?: string;
      /** Redacted response excerpt for the ledger (≤ 2 KB). */
      excerpt?: string;
    }
  | { outcome: 'not_sent'; kind: Exclude<ErrorKind, 'outcome_unknown'>; message: string; retryAt?: Date }
  | { outcome: 'unknown'; message: string; evidence?: Evidence; excerpt?: string };

export const outcomes = {
  accepted(id: unknown, permalink?: string): Outcome {
    return permalink ? { outcome: 'accepted', platformId: platformId(id), permalink } : { outcome: 'accepted', platformId: platformId(id) };
  },
  rejected(kind: Exclude<ErrorKind, 'outcome_unknown'>, message: string, extra: Omit<Extract<Outcome, { outcome: 'rejected' }>, 'outcome' | 'kind' | 'message'> = {}): Outcome {
    return { outcome: 'rejected', kind, message, ...extra };
  },
  notSent(kind: Exclude<ErrorKind, 'outcome_unknown'>, message: string, retryAt?: Date): Outcome {
    return retryAt ? { outcome: 'not_sent', kind, message, retryAt } : { outcome: 'not_sent', kind, message };
  },
  unknown(message: string, evidence?: Evidence, excerpt?: string): Outcome {
    return { outcome: 'unknown', message, ...(evidence ? { evidence } : {}), ...(excerpt ? { excerpt } : {}) };
  },
} as const;

export type ReconcileResult =
  | { found: { platformId: PlatformId; permalink?: string } }
  | { absent: true; /** prepared objects expired: re-prepare before the next attempt */ reprepare?: boolean; evidence?: Evidence }
  | { unknowable: true; evidence: Evidence }
  /** The platform reports a definite failure (e.g. an Instagram container in ERROR). */
  | { rejected: { kind: Exclude<ErrorKind, 'outcome_unknown'>; message: string; platformCode?: string } };

export interface VerifyResult {
  status: 'live' | 'missing' | 'processing';
  permalink?: string;
  reason?: string;
  /**
   * Whether the post is publicly visible, when the platform says. `false`: it exists but only its
   * owner (or people with the link) can see it, e.g. a YouTube video that is still `private` or is
   * `unlisted`. A post published with the person's own non-public choice is still `live`; a natively
   * scheduled *public* post that is not public at due + delay is not (engine.md §5,
   * platforms/youtube.md §3 step 4). Undefined: the platform does not tell (treated as public).
   */
  public?: boolean;
}

/**
 * The answer of `takeBack` (connectors.md §3, engine.md §13.3, ADR 0014). Closed union.
 * - `taken_back`: the platform will not publish it (`deleted`, or it no longer had it: `not_found`);
 * - `already_public`: the platform already shows it; nothing was deleted;
 * - `not_taken_back`: it is still there and will publish (a refusal, auth, permission or quota
 *   error, or a read after a failed delete that still finds it);
 * - `unknown`: the delete and the read after it both failed.
 */
export type TakeBackResult =
  | { status: 'taken_back'; how: 'deleted' | 'not_found' }
  | { status: 'already_public'; reason: string }
  | { status: 'not_taken_back'; kind: Exclude<ErrorKind, 'outcome_unknown'>; reason: string; platformCode?: string }
  | { status: 'unknown'; reason: string };

// =================================================================================================
// Errors
// =================================================================================================

/** Thrown by connect/refresh/probe (and anywhere an Outcome is not the return type). */
export class ConnectorError extends Error {
  readonly kind: ErrorKind;
  readonly userMessage: string;
  readonly platformCode?: string;
  readonly retryAt?: Date;
  readonly field?: string;
  readonly rule?: string;
  readonly status?: number;

  constructor(
    kind: ErrorKind,
    userMessage: string,
    opts: { platformCode?: string; retryAt?: Date; field?: string; rule?: string; status?: number; cause?: unknown } = {},
  ) {
    super(userMessage, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'ConnectorError';
    this.kind = kind;
    this.userMessage = userMessage;
    if (opts.platformCode !== undefined) this.platformCode = opts.platformCode;
    if (opts.retryAt !== undefined) this.retryAt = opts.retryAt;
    if (opts.field !== undefined) this.field = opts.field;
    if (opts.rule !== undefined) this.rule = opts.rule;
    if (opts.status !== undefined) this.status = opts.status;
  }
}

/**
 * Thrown by `connect` when the token covers several accounts and none was chosen
 * (platforms/facebook.md §2). Carries names and ids only, never a token; the route answers with the
 * list and the person connects again with `accountId`.
 */
export class AccountChoiceNeeded extends Error {
  readonly accounts: readonly { id: string; name: string }[];

  constructor(accounts: readonly { id: string; name: string }[]) {
    super('choose an account');
    this.name = 'AccountChoiceNeeded';
    this.accounts = accounts;
  }
}

export function isErrorKind(v: unknown): v is ErrorKind {
  return typeof v === 'string' && (ERROR_KINDS as readonly string[]).includes(v);
}

export function isChannelHealth(v: unknown): v is ChannelHealth {
  return typeof v === 'string' && (CHANNEL_HEALTH as readonly string[]).includes(v);
}

/** For stubs: `throw notImplemented('instagram.prepare')`. */
export class NotImplementedError extends Error {
  constructor(what: string) {
    super(`${what} is not implemented yet`);
    this.name = 'NotImplementedError';
  }
}
export function notImplemented(what: string): never {
  throw new NotImplementedError(what);
}

// =================================================================================================
// Connector (connectors.md §3). Methods use method syntax so a Connector<SpecificSettings> is
// assignable to Connector<unknown> in the registry; the engine parses settings with
// `manifest.settingsSchema` before calling.
// =================================================================================================

export interface Connector<S = unknown> {
  readonly manifest: Manifest;

  connect(ctx: ConnectCtx, input: ConnectInput): Promise<ConnectResult>;
  refresh(ctx: RefreshCtx, credential: CredentialData): Promise<RefreshResult>;
  /** Cheap health and quota read. */
  probe(ctx: Ctx): Promise<ProbeResult>;
  /** Pure: no I/O. Also used by the composer pre-flight. */
  validate(part: PartInput, settings: S, assets: readonly AssetProbeInput[]): ValidationResult[];
  /** Safe to repeat: reuses `prev` when still valid (engine.md §7). */
  prepare(ctx: Ctx, part: PartInput, settings: S, prev: PreparedRef | null): Promise<PrepareOutcome>;
  /** The single irreversible call. Never retried by the HTTP client. */
  commit(ctx: Ctx, part: PartInput, settings: S, preparedRef: PreparedRef | null, idemKey: string): Promise<Outcome>;
  reconcile(ctx: Ctx, attempt: AttemptInput, part: PartInput, preparedRef: PreparedRef | null): Promise<ReconcileResult>;
  /** Only when manifest.capabilities.readBack. */
  verify?(ctx: Ctx, platformId: string): Promise<VerifyResult>;
  /** Commit with platform scheduling (manifest.capabilities.nativeSchedule). */
  nativeSchedule?(ctx: Ctx, part: PartInput, settings: S, preparedRef: PreparedRef | null, dueAt: Date, idemKey: string): Promise<Outcome>;
  /**
   * Removes a post the platform holds for its time (engine.md §13.3): reads it first and deletes it
   * only while it is not public, so calling it twice is safe. Never deletes a published post. Only
   * for connectors with `nativeSchedule`. Returns a `TakeBackResult`; it does not throw for platform
   * answers (a thrown error is treated as `unknown`).
   */
  takeBack?(ctx: Ctx, platformId: string): Promise<TakeBackResult>;
  /** Per-channel strategy override (sandbox); defaults to manifest.idempotency. */
  idempotencyFor?(channel: ChannelRef): IdempotencyStrategy;
  /**
   * Per-post decision whether to commit during prepare with the platform's own schedule (engine.md
   * §5). Only read when `manifest.capabilities.nativeSchedule` is true and `nativeSchedule` exists.
   * Default (absent): commit at due time, which is always safe.
   */
  nativeScheduleApplies?(part: PartInput, settings: S, when: { dueAt: Date; now: Date }): boolean;
  /**
   * The platform downloads media from MEDIA_PUBLIC_URL (first-run.md §10), so pre-due checks HEAD
   * the signed public URL and block while it is unreachable. Default: false.
   */
  needsPublicMediaUrl?: boolean | ((postTypeId: string) => boolean);
  /**
   * Places to tag a post with (platforms/instagram.md §4a). An empty query gives the presets and the
   * `known` places, with no platform call. Text matches those by name and adds the platform's name
   * search; a pasted page link or id gives that place. A platform refusal of the name search is a
   * `note`, not an error. Only for connectors whose settings have a `location` (`{ id, name,
   * address? }`). Called from a request; never touches the database and never logs the query.
   */
  searchPlaces?(ctx: Ctx, input: PlaceSearchInput): Promise<PlaceSearchResult>;
  /**
   * Tracks from the platform's own audio library (platforms/instagram.md §4b). An empty query gives
   * what the platform calls trending. A platform refusal is a `note`, not an error. Only for
   * connectors whose settings have an `audio` (`{ id, type, title, artist?, … }`). Called from a
   * request; never touches the database and never logs the query.
   */
  searchAudio?(ctx: Ctx, input: AudioSearchInput): Promise<AudioSearchResult>;
}

export interface AudioSearchInput {
  type: 'music' | 'original_sound';
  /** What the user typed (trimmed); empty for trending. */
  query: string;
}

/** A track a post can use (shared `AudioTrack`). Picture and preview are https links or null. */
export interface AudioTrackResult {
  id: string;
  type: 'music' | 'original_sound';
  title: string;
  artist: string | null;
  username: string | null;
  durationMs: number | null;
  coverUrl: string | null;
  previewUrl: string | null;
}

export interface AudioSearchResult {
  items: AudioTrackResult[];
  /** Why the search gave nothing, when the platform could not run it. */
  note: string | null;
}

/** A place already used in the workspace (the `location` setting of an earlier post). */
export interface KnownPlace {
  id: string;
  name: string;
  address: string | null;
}

export interface PlaceSearchInput {
  /** What the user typed or pasted (trimmed); empty for the suggestions alone. */
  query: string;
  /** Places used on the workspace's earlier posts on this platform, newest first. */
  known: readonly KnownPlace[];
}

/** A place a post can be tagged with (shared `Place`). `checked` is false when nobody could confirm it. */
export interface PlaceResult {
  id: string;
  /** Empty when the name is unknown (the user names the place). */
  name: string;
  address: string | null;
  checked: boolean;
  source: 'preset' | 'recent' | 'search' | 'link';
  nameIsGuess: boolean;
}

export interface PlaceSearchResult {
  items: PlaceResult[];
  /** Why the platform's name search added nothing, when it could not run. */
  note: string | null;
}

/** The strategy the engine uses for a channel. */
export function idempotencyStrategyFor(connector: Connector, channel: ChannelRef): IdempotencyStrategy {
  return connector.idempotencyFor?.(channel) ?? connector.manifest.idempotency;
}
