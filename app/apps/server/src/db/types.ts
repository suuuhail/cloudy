/**
 * Kysely database types, hand-written to match the MariaDB migrations (db/migrations-mariadb:
 * 0001 sign-in tables and the owner, 0002 core schema, 0003 engine bookkeeping and the connect
 * state, 0006 invites, disabled users, reset links and the install's platform apps, 0016 the
 * guest demo and the Sandbox's own storage). Keep in sync: a migration that adds or changes a
 * column updates this file in the same change (declaration merging is NOT used; add new tables
 * here). Table and column names are written in the exact case of the schema: they are
 * case-sensitive on Hostinger.
 *
 * Conventions (the driver settings behind them are in db/pool.ts):
 * - DATETIME(3), always UTC -> Date. **Writes take a Date only.** MariaDB refuses an ISO string
 *   with `T` and `Z`, so a string is not accepted by these types;
 * - BIGINT, COUNT(*) and DECIMAL -> number (values stay far below 2^53);
 * - TINYINT(1) -> boolean. A boolean computed in SQL (EXISTS, a comparison) is a number 0/1;
 * - BLOB / VARBINARY -> Buffer;
 * - JSON -> parsed value on select; insert/update take a JSON string (use `toJson()` from
 *   db/index.ts), because the driver would write an array as a comma list and an object as
 *   `[object Object]`. `COALESCE(json_col, '{}')` comes back as a string;
 * - a stored generated column is select-only (`GeneratedAlways`).
 */
import type { ColumnType, Generated, GeneratedAlways, Insertable, Selectable, Updateable } from 'kysely';
import type {
  AttemptOutcome,
  ChannelHealth,
  CredentialKind,
  ClipSubmissionState,
  CredentialOwnerKind,
  DeliveryState,
  ErrorKind,
  MemberRole,
  NotificationLevel,
  PartKind,
  PartState,
  PieceSource,
  RenditionStatus,
  AssetKind,
  AssetStatus,
  TransitionActor,
  VerificationState,
} from '@cloudclipp/shared';

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** JSON column: parsed on select, JSON text on insert/update. */
export type Jsonb<T = JsonValue> = ColumnType<T, string, string>;
/** JSON column with a database default. */
export type JsonbDefault<T = JsonValue> = ColumnType<T, string | undefined, string>;
/** DATETIME(3) with a database default, never changed afterwards. */
export type CreatedAt = ColumnType<Date, Date | undefined, never>;
/** DATETIME(3) with a database default (most tables also maintain it: ON UPDATE CURRENT_TIMESTAMP(3)). */
export type UpdatedAt = ColumnType<Date, Date | undefined, Date>;
/** DATETIME(3), required. */
export type Timestamp = ColumnType<Date, Date, Date>;
export type NullableTimestamp = ColumnType<Date | null, Date | null | undefined, Date | null>;
/** DATETIME(3) with a database default that may be set later. */
export type TimestampDefault = ColumnType<Date, Date | undefined, Date>;
/** Value with a database default. */
export type WithDefault<T> = ColumnType<T, T | undefined, T>;

// ------------------------------------------------------------------ sign-in tables (0001_auth.sql, Better Auth's layout)

export interface UserTable {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  createdAt: CreatedAt;
  updatedAt: UpdatedAt;
  /** A guest of the demo (0016, ADR 0023). Set by the sign-in library when the user is made, never changed. */
  isAnonymous: ColumnType<boolean, boolean | undefined, never>;
}

export interface SessionTable {
  id: string;
  expiresAt: Timestamp;
  token: string;
  createdAt: CreatedAt;
  updatedAt: Timestamp;
  ipAddress: string | null;
  userAgent: string | null;
  userId: string;
}

export interface AccountTable {
  id: string;
  accountId: string;
  providerId: string;
  userId: string;
  accessToken: string | null;
  refreshToken: string | null;
  idToken: string | null;
  accessTokenExpiresAt: NullableTimestamp;
  refreshTokenExpiresAt: NullableTimestamp;
  scope: string | null;
  password: string | null;
  createdAt: CreatedAt;
  updatedAt: Timestamp;
}

export interface VerificationTable {
  id: string;
  identifier: string;
  value: string;
  expiresAt: Timestamp;
  createdAt: CreatedAt;
  updatedAt: UpdatedAt;
}

/**
 * One row at most (slot 1): the install's owner, the first user (ADR 0009). Written only by the
 * trigger `user_insert_guard`; the app never inserts here.
 */
export interface InstallOwnerTable {
  slot: number;
  user_id: string;
  created_at: CreatedAt;
}

/**
 * One guest demo and when it ends (0016_guest_demo.sql, ADR 0023), by the made-up address of its
 * user. Written before the user (auth/guests.ts), so a row can exist without one. Belongs to the
 * install, like the sign-in tables.
 */
export interface GuestTable {
  email: string;
  created_at: CreatedAt;
  expires_at: Timestamp;
}

// ------------------------------------------------------------------ invited users (0006_invited_users.sql)

/** A one-time invite link (ADR 0009 §1). Belongs to the install, not to a workspace. */
export interface InviteTable {
  id: Generated<string>;
  /** sha256 (hex) of the code in the link; the code itself is never stored. */
  code_hash: string;
  note: string | null;
  created_by: string;
  created_at: CreatedAt;
  expires_at: Timestamp;
  /** Set by a sign-up for the email it is about to create; the trigger then accepts that user. */
  claimed_at: NullableTimestamp;
  claim_email: string | null;
  /** Set by the trigger `user_insert_guard` when the account is created. */
  used_at: NullableTimestamp;
  used_by: string | null;
  revoked_at: NullableTimestamp;
}

/** A user the owner has disabled cannot sign in (ADR 0009 §3). No row: enabled. */
export interface UserStatusTable {
  user_id: string;
  disabled_at: NullableTimestamp;
  /** Since when the owner lets this user use the Campaigns section (ADR 0012). NULL: not allowed. */
  campaign_tools_at: NullableTimestamp;
  updated_at: UpdatedAt;
}

/** A one-time password reset link the owner makes for a user (ADR 0009 §1.5). */
export interface PasswordResetLinkTable {
  id: Generated<string>;
  user_id: string;
  code_hash: string;
  created_by: string;
  created_at: CreatedAt;
  expires_at: Timestamp;
  used_at: NullableTimestamp;
}

/**
 * The owner's app for a platform (ADR 0009 §2): one row per platform, used by every workspace's
 * channels. The client secret is sealed by the vault with AAD `credential:<secret_id>`; the six
 * secret columns are all set or all NULL.
 */
export interface PlatformAppTable {
  id: Generated<string>;
  platform: string;
  client_id: string;
  label: string | null;
  secret_id: string | null;
  secret_ciphertext: Buffer | null;
  secret_nonce: Buffer | null;
  secret_wrapped_dek: Buffer | null;
  secret_dek_nonce: Buffer | null;
  secret_key_id: string | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

// ------------------------------------------------------------------ core (0002_core.sql)

export interface WorkspaceTable {
  id: Generated<string>;
  name: string;
  timezone: WithDefault<string>;
  max_lateness_minutes: WithDefault<number>;
  /** The most media (MB) the workspace may keep; NULL: no limit (the owner's). ADR 0009 §3. */
  storage_limit_mb: ColumnType<number | null, number | null | undefined, number | null>;
  /** Files are removed this many days after their last post finished (0: never). ADR 0019 §3. */
  media_keep_days: WithDefault<number>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface MemberTable {
  id: Generated<string>;
  workspace_id: string;
  user_id: string;
  role: WithDefault<MemberRole>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface CredentialTable {
  id: Generated<string>;
  workspace_id: string;
  owner_kind: CredentialOwnerKind;
  owner_id: string | null;
  kind: CredentialKind;
  ciphertext: Buffer;
  nonce: Buffer;
  wrapped_dek: Buffer;
  dek_nonce: Buffer;
  key_id: string;
  expires_at: NullableTimestamp;
  refresh_after: NullableTimestamp;
  version: WithDefault<number>;
  last_refresh_error: string | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface ChannelTable {
  id: Generated<string>;
  workspace_id: string;
  connector_id: string;
  connector_version: WithDefault<string>;
  external_id: string;
  display_name: string;
  handle: string | null;
  avatar_url: string | null;
  /** The install's platform app (`platform_app.id`) this channel connected through (ADR 0009 §2). */
  app_credential_id: string | null;
  credential_id: string | null;
  health: WithDefault<ChannelHealth>;
  health_reason: string | null;
  capabilities: JsonbDefault<JsonObject>;
  settings: JsonbDefault<JsonObject>;
  deleted_at: NullableTimestamp;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
  /** external_id while the channel is not removed (stored generated column). Never written. */
  live_external_id: GeneratedAlways<string | null>;
}

export interface PieceTable {
  id: Generated<string>;
  workspace_id: string;
  title: string | null;
  base_doc: JsonbDefault<JsonObject>;
  base_text: WithDefault<string>;
  content_version: WithDefault<number>;
  author_id: string | null;
  source: WithDefault<PieceSource>;
  /** A label only (docs/spec/campaigns.md). The engine never reads it. */
  campaign_id: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

/** Owner-managed labels for pieces (docs/spec/campaigns.md). */
export interface CampaignTable {
  id: Generated<string>;
  workspace_id: string;
  name: string;
  /** Lower-cased name: one campaign per name in a workspace. */
  name_key: string;
  /** The Active switch (ADR 0012): stops the PC's hand-offs and runs, never scheduled posts. */
  active: WithDefault<boolean>;
  active_changed_at: NullableTimestamp;
  /** The posting rules (shared `campaignDetailsSchema`), checked by the app. NULL until first saved. */
  details: ColumnType<JsonObject | null, string | null | undefined, string | null>;
  details_updated_at: NullableTimestamp;
  /** The next-batch reminder (campaign-stock.ts): set while more clips are left than the reminder level. */
  reminder_armed_at: NullableTimestamp;
  /** "Submit automatically" (ADR 0013): since when it is on; NULL: off. Only posts live at or after it are submitted. */
  auto_submit_from: NullableTimestamp;
  /** Dry run (ADR 0013): every step but the final press. */
  auto_submit_dry_run: WithDefault<boolean>;
  /** Set when the owner removes it from the selector; pieces keep the label. */
  archived_at: NullableTimestamp;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

/**
 * A key a user makes for a program on their PC (ADR 0011). Only a sha256 of the key is kept.
 * `scopes` is a comma-separated list of API_KEY_SCOPES.
 */
export interface ApiKeyTable {
  id: Generated<string>;
  workspace_id: string;
  user_id: string;
  name: string;
  /** sha256 (hex) of the key; the key itself is never stored. */
  key_hash: string;
  /** The first characters of the key, shown to tell keys apart. */
  prefix: string;
  scopes: string;
  created_at: CreatedAt;
  expires_at: NullableTimestamp;
  last_used_at: NullableTimestamp;
  revoked_at: NullableTimestamp;
}

/**
 * A program's own name for a post (`clientRef`, ADR 0011): one post per name in a workspace.
 * body_hash is a sha256 of the request that made the post. Outside the engine: it never reads it.
 */
export interface PieceClientRefTable {
  id: Generated<string>;
  workspace_id: string;
  client_ref: string;
  piece_id: string;
  body_hash: string;
  created_at: CreatedAt;
}

/**
 * One post's submission to its Content Rewards campaign (ADR 0013, docs/spec/clip-submissions.md).
 * One per delivery, ever. Outside the engine: it never reads it, and it never changes a delivery.
 */
export interface ClipSubmissionTable {
  id: Generated<string>;
  workspace_id: string;
  delivery_id: string;
  campaign_id: string;
  /** Facebook since migration 0013 (ADR 0017). */
  platform: 'instagram' | 'youtube' | 'facebook';
  post_url: string;
  campaign_url: string;
  state: WithDefault<ClipSubmissionState>;
  dry_run: WithDefault<boolean>;
  attempts: WithDefault<number>;
  message: string | null;
  /** File name of the last screenshot, in the data folder's `submissions/`. */
  screenshot: string | null;
  /** Content Rewards' own id for the submission ("Copy Submission ID"). */
  site_submission_id: string | null;
  live_at: Timestamp;
  deadline_at: Timestamp;
  next_try_at: TimestampDefault;
  claimed_until: NullableTimestamp;
  sent_at: NullableTimestamp;
  confirmed_at: NullableTimestamp;
  /** When the 15-minute "not submitted yet" alert was written. */
  alerted_at: NullableTimestamp;
  finished_at: NullableTimestamp;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

/**
 * The user's Content Rewards session (ADR 0013 §7): the site's cookies and stored data, sealed by
 * the vault like a credential (aad `marketplace-session:<id>`). Never a password; never returned.
 */
export interface MarketplaceSessionTable {
  id: Generated<string>;
  workspace_id: string;
  site: 'contentrewards.com';
  ciphertext: Buffer;
  nonce: Buffer;
  wrapped_dek: Buffer;
  dek_nonce: Buffer;
  key_id: string;
  /** When the site's session cookie ends; NULL: not known. */
  ends_at: NullableTimestamp;
  saved_at: Timestamp;
  last_used_at: NullableTimestamp;
  /** When a run found the site signed it out. */
  signed_out_at: NullableTimestamp;
  /** When the "ends soon" reminder was written. */
  reminded_at: NullableTimestamp;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface VariantTable {
  id: Generated<string>;
  workspace_id: string;
  piece_id: string;
  channel_id: string;
  overrides: JsonbDefault<JsonObject>;
  settings: JsonbDefault<JsonObject>;
  settings_schema_version: WithDefault<number>;
  /** ValidationResult[] (packages/shared). */
  validation: JsonbDefault<JsonValue[]>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface DeliveryTable {
  id: Generated<string>;
  workspace_id: string;
  piece_id: string;
  channel_id: string;
  occurrence_at: Timestamp;
  prepare_at: Timestamp;
  due_at: Timestamp;
  max_lateness_minutes: WithDefault<number>;
  state: WithDefault<DeliveryState>;
  state_reason: string | null;
  retry_at: NullableTimestamp;
  platform_scheduled: WithDefault<boolean>;
  verification: WithDefault<VerificationState>;
  content_version: WithDefault<number>;
  version: WithDefault<number>;
  published_at: NullableTimestamp;
  /** "cancel" during publishing (engine.md §13.2): stop after the current part. */
  stop_requested_at: NullableTimestamp;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface DeliveryStateChangeTable {
  id: Generated<string>;
  /** The exact order of a delivery's history (AUTO_INCREMENT). Sort by it, not by `at`. */
  seq: GeneratedAlways<number>;
  workspace_id: string;
  delivery_id: string;
  from_state: DeliveryState | null;
  to_state: DeliveryState;
  reason: string | null;
  actor: TransitionActor;
  at: CreatedAt;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface PartTable {
  id: Generated<string>;
  workspace_id: string;
  delivery_id: string;
  seq: number;
  kind: WithDefault<PartKind>;
  delay_after_prev_seconds: WithDefault<number>;
  prepared_ref: ColumnType<JsonValue | null, string | null | undefined, string | null>;
  prepared_expires_at: NullableTimestamp;
  platform_id: string | null;
  permalink: string | null;
  accepted_at: NullableTimestamp;
  state: WithDefault<PartState>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface AttemptTable {
  id: Generated<string>;
  workspace_id: string;
  part_id: string;
  attempt_no: number;
  idem_key: string;
  outcome: WithDefault<AttemptOutcome>;
  error_kind: ErrorKind | null;
  platform_code: string | null;
  message: string | null;
  response_excerpt: string | null;
  dispatched_at: CreatedAt;
  deadline_at: Timestamp;
  resolved_at: NullableTimestamp;
  platform_id: string | null;
  permalink: string | null;
  /** reconciled_absent decided by a lookup (fingerprint search), not an authoritative read. */
  absent_by_lookup: WithDefault<boolean>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
  /** part_id while the attempt is open (dispatching or unknown): the unique key behind I2. Never written. */
  open_part_id: GeneratedAlways<string | null>;
  /** part_id once the attempt succeeded (accepted or reconciled_found): the unique key behind I3. Never written. */
  won_part_id: GeneratedAlways<string | null>;
}

// ------------------------------------------------------------------ 0012_take_back.sql

export type TakeBackThenState = 'draft' | 'cancelled';
export type TakeBackOutcome = 'dispatching' | 'taken_back' | 'not_taken_back' | 'unknown';

/**
 * One try to take back a post the platform holds for its time (engine.md §13.3, ADR 0014). Written
 * and committed before the request leaves, like an attempt; at most one open try per part.
 */
export interface TakeBackTable {
  id: Generated<string>;
  workspace_id: string;
  delivery_id: string;
  part_id: string;
  platform_id: string;
  /** Where the delivery goes once the post is gone: draft (unschedule) or cancelled (cancel). */
  then_state: TakeBackThenState;
  outcome: WithDefault<TakeBackOutcome>;
  error_kind: ErrorKind | null;
  message: string | null;
  dispatched_at: CreatedAt;
  deadline_at: Timestamp;
  resolved_at: NullableTimestamp;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
  /** part_id while the try is open (dispatching): the unique key behind "one open try per part". Never written. */
  open_part_id: GeneratedAlways<string | null>;
}

export interface RateBucketTable {
  id: Generated<string>;
  scope_key: string;
  capacity: number;
  tokens: number;
  refill_per_second: WithDefault<number>;
  window_kind: 'bucket' | 'rolling' | 'calendar';
  window_seconds: number | null;
  window_start: NullableTimestamp;
  used: WithDefault<number>;
  blocked_until: NullableTimestamp;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface AssetTable {
  id: Generated<string>;
  workspace_id: string;
  storage_key: string;
  original_name: string | null;
  mime: string;
  bytes: number;
  sha256: string | null;
  kind: AssetKind;
  probe: ColumnType<JsonObject | null, string | null | undefined, string | null>;
  status: WithDefault<AssetStatus>;
  /** The bytes were removed (ADR 0018); the row stays as its posts' record. */
  freed_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  /** "Remove this campaign's files" (ADR 0019 §2): freed once every post that has it is finished. */
  free_requested_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  /** sha256 while the bytes are kept: the workspace's one-asset-per-file key (0014). Never written. */
  live_sha256: GeneratedAlways<string | null>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface RenditionTable {
  id: Generated<string>;
  workspace_id: string;
  asset_id: string;
  profile: string;
  storage_key: string | null;
  mime: string | null;
  bytes: number | null;
  probe: ColumnType<JsonObject | null, string | null | undefined, string | null>;
  status: WithDefault<RenditionStatus>;
  error: string | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface PieceAssetTable {
  id: Generated<string>;
  workspace_id: string;
  piece_id: string;
  asset_id: string;
  position: number;
  alt_text: string | null;
  cover_ms: number | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface PartAssetTable {
  id: Generated<string>;
  workspace_id: string;
  part_id: string;
  asset_id: string;
  rendition_id: string | null;
  position: number;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface EventTable {
  id: Generated<string>;
  seq: GeneratedAlways<number>;
  /** Required: there is no session workspace to fall back on (the Postgres column had a default). */
  workspace_id: string;
  type: string;
  subject_kind: string;
  subject_id: string | null;
  payload: JsonbDefault<JsonObject>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface NotificationTable {
  id: Generated<string>;
  workspace_id: string;
  event_id: string;
  user_id: string;
  title: string;
  body: WithDefault<string>;
  level: WithDefault<NotificationLevel>;
  read_at: NullableTimestamp;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

/** When each once-a-day job last finished (ADR 0019 §5). Install-wide: no workspace. */
export interface MaintenanceRunTable {
  name: string;
  last_run_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface OutboxCursorTable {
  name: string;
  last_seq: WithDefault<number>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

/** The migration ledger (db/migrate.ts creates and writes it; nothing else does). */
export interface SchemaMigrationsTable {
  version: string;
  name: string;
  checksum: string;
  statements_total: number;
  statements_done: WithDefault<number>;
  statement_started: WithDefault<number>;
  done_checksum: string;
  applied_at: CreatedAt;
  /** NULL while the file is half applied. */
  finished_at: NullableTimestamp;
}

// ------------------------------------------------------------------ 0003_engine_and_connect.sql

export type EngineTimerKind = 'reconcile' | 'verify' | 'precheck' | 'take_back';
export type EngineJobPhase = 'prepare' | 'commit';

export interface EngineTimerTable {
  id: Generated<string>;
  workspace_id: string;
  delivery_id: string;
  kind: EngineTimerKind;
  run_at: Timestamp;
  payload: JsonbDefault<JsonObject>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface EngineJobTable {
  delivery_id: string;
  workspace_id: string;
  channel_id: string;
  phase: EngineJobPhase;
  token: string;
  enqueued_at: Timestamp;
  stale_at: Timestamp;
  /** When the job may first be claimed. Claims sort by it through engine_job_phase_claim_idx (migration 0005). */
  run_at: TimestampDefault;
  /** Set while a worker holds the job; NULL when it is free to claim. */
  claimed_at: NullableTimestamp;
  claimed_by: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface RateUsageTable {
  id: Generated<number>;
  scope_key: string;
  at: Timestamp;
  created_at: CreatedAt;
}

// ------------------------------------------------------------------ 0004_job_queue.sql

/** The queues whose jobs are queue_job rows (prepare and commit jobs are engine_job rows). */
export type QueueJobQueue = 'cc.reconcile' | 'cc.verify' | 'cc.precheck' | 'cc.refresh' | 'cc.media' | 'cc.take_back';

/** A job waiting for a worker. Taking it deletes the row: it runs at most once (queue retries are off). */
export interface QueueJobTable {
  id: Generated<number>;
  workspace_id: string;
  queue: QueueJobQueue;
  /** One waiting row per (workspace, queue, key). */
  dedupe_key: string;
  /** Ids only, never a secret. */
  payload: Jsonb<JsonObject>;
  /** When the job may first be taken. Claims sort by it through queue_job_claim_idx. */
  run_at: Timestamp;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

/** One "look now" request for the dispatcher. Consumed (deleted) by the engine's poll. */
export interface EngineWakeTable {
  id: Generated<number>;
  created_at: CreatedAt;
}

// ------------------------------------------------------------------ connect state (0003_engine_and_connect.sql)

export interface OAuthStateTable {
  id: Generated<string>;
  workspace_id: string;
  connector_id: string;
  state_hash: string;
  session_id: string;
  user_id: string;
  /** `platform_app.id` (ADR 0009 §2). */
  app_credential_id: string;
  reconnect_channel_id: string | null;
  redirect_uri: string;
  ciphertext: Buffer;
  nonce: Buffer;
  wrapped_dek: Buffer;
  dek_nonce: Buffer;
  key_id: string;
  expires_at: Timestamp;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

// ------------------------------------------------------------------ the guest demo (0016_guest_demo.sql, ADR 0023)

/** A post the pretend platform holds (connectors/sandbox/db-store.ts). Not Cloudy's record of it: the engine never reads this. */
export interface SandboxPostTable {
  id: Generated<string>;
  workspace_id: string;
  channel_id: string;
  /** What the request may be repeated with: `key:<idempotency key>` or `rec:<record key>`. One post per channel and key. */
  request_key: string | null;
  /** The part it was sent for (`cc:<part id>`). */
  part_key: string;
  /** The delivery it was sent for, as the connector names it. */
  post_key: string | null;
  kind: WithDefault<'root' | 'reply' | 'comment'>;
  parent_id: string | null;
  body: string;
  media_count: WithDefault<number>;
  /** Native scheduling: when the platform shows it. */
  publish_at: NullableTimestamp;
  /** From when a lookup finds it (the read-after-write delay). */
  visible_at: NullableTimestamp;
  /** A prepared container is good until then. */
  expires_at: NullableTimestamp;
  /** NULL: a container that was prepared and not published yet. */
  published_at: NullableTimestamp;
  /** Taken back. */
  removed_at: NullableTimestamp;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

/** What Cloudy asked the pretend platform about one part of a delivery. */
export interface SandboxPartTable {
  id: Generated<string>;
  workspace_id: string;
  channel_id: string;
  part_key: string;
  post_key: string | null;
  /** Requests to publish it. */
  requests: WithDefault<number>;
  /** Checks of what became of a request whose reply was lost. */
  checks: WithDefault<number>;
  /** "Wait" answers (429). */
  waits: WithDefault<number>;
  /** How many of the post's own list of faults were used. */
  faults_used: WithDefault<number>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface DB {
  user: UserTable;
  session: SessionTable;
  account: AccountTable;
  verification: VerificationTable;
  install_owner: InstallOwnerTable;
  guest: GuestTable;
  invite: InviteTable;
  user_status: UserStatusTable;
  password_reset_link: PasswordResetLinkTable;
  platform_app: PlatformAppTable;
  workspace: WorkspaceTable;
  member: MemberTable;
  credential: CredentialTable;
  channel: ChannelTable;
  piece: PieceTable;
  campaign: CampaignTable;
  api_key: ApiKeyTable;
  piece_client_ref: PieceClientRefTable;
  clip_submission: ClipSubmissionTable;
  marketplace_session: MarketplaceSessionTable;
  variant: VariantTable;
  delivery: DeliveryTable;
  delivery_state_change: DeliveryStateChangeTable;
  part: PartTable;
  attempt: AttemptTable;
  take_back: TakeBackTable;
  rate_bucket: RateBucketTable;
  asset: AssetTable;
  rendition: RenditionTable;
  piece_asset: PieceAssetTable;
  part_asset: PartAssetTable;
  event: EventTable;
  notification: NotificationTable;
  outbox_cursor: OutboxCursorTable;
  maintenance_run: MaintenanceRunTable;
  schema_migrations: SchemaMigrationsTable;
  engine_timer: EngineTimerTable;
  engine_job: EngineJobTable;
  rate_usage: RateUsageTable;
  oauth_state: OAuthStateTable;
  queue_job: QueueJobTable;
  engine_wake: EngineWakeTable;
  sandbox_post: SandboxPostTable;
  sandbox_part: SandboxPartTable;
}

/**
 * Every table whose rows belong to one workspace (it has a `workspace_id` column). A query on
 * one of these names the workspace in its own condition: there is no row-level security. The
 * doctor checks the list against the database, and the tests' workspace-filter proof uses it.
 */
export const TENANT_TABLES = [
  'member',
  'credential',
  'channel',
  'campaign',
  'piece',
  'variant',
  'delivery',
  'delivery_state_change',
  'part',
  'attempt',
  'asset',
  'rendition',
  'piece_asset',
  'part_asset',
  'event',
  'notification',
  'engine_timer',
  'engine_job',
  'oauth_state',
  'queue_job',
  'api_key',
  'piece_client_ref',
  'clip_submission',
  'marketplace_session',
  'take_back',
  'sandbox_post',
  'sandbox_part',
] as const satisfies readonly (keyof DB)[];
export type TenantTable = (typeof TENANT_TABLES)[number];

type TablesWithWorkspaceId = { [K in keyof DB]: 'workspace_id' extends keyof DB[K] ? K : never }[keyof DB];
/** Fails to compile when a table with a workspace_id column is missing from TENANT_TABLES, or the other way round. */
export const TENANT_TABLES_MATCH_THE_TYPES: [TablesWithWorkspaceId] extends [TenantTable] ? ([TenantTable] extends [TablesWithWorkspaceId] ? true : never) : never = true;

/**
 * The unique key on each tenant table that the composite foreign keys point at: exactly
 * `(workspace_id, id)`, or `(workspace_id, delivery_id)` on engine_job, whose id is its delivery.
 * The doctor checks for this key by name and columns (another unique key that merely starts with
 * workspace_id is not it). A test compares the list with a freshly migrated database.
 */
export const TENANT_WORKSPACE_KEYS: Readonly<Record<TenantTable, { readonly name: string; readonly columns: string }>> = {
  member: { name: 'member_ws_id_uq', columns: 'workspace_id,id' },
  credential: { name: 'credential_ws_id_uq', columns: 'workspace_id,id' },
  channel: { name: 'channel_ws_id_uq', columns: 'workspace_id,id' },
  campaign: { name: 'campaign_ws_id_uq', columns: 'workspace_id,id' },
  piece: { name: 'piece_ws_id_uq', columns: 'workspace_id,id' },
  variant: { name: 'variant_ws_id_uq', columns: 'workspace_id,id' },
  delivery: { name: 'delivery_ws_id_uq', columns: 'workspace_id,id' },
  delivery_state_change: { name: 'delivery_state_change_ws_id_uq', columns: 'workspace_id,id' },
  part: { name: 'part_ws_id_uq', columns: 'workspace_id,id' },
  attempt: { name: 'attempt_ws_id_uq', columns: 'workspace_id,id' },
  asset: { name: 'asset_ws_id_uq', columns: 'workspace_id,id' },
  rendition: { name: 'rendition_ws_id_uq', columns: 'workspace_id,id' },
  piece_asset: { name: 'piece_asset_ws_id_uq', columns: 'workspace_id,id' },
  part_asset: { name: 'part_asset_ws_id_uq', columns: 'workspace_id,id' },
  event: { name: 'event_ws_id_uq', columns: 'workspace_id,id' },
  notification: { name: 'notification_ws_id_uq', columns: 'workspace_id,id' },
  engine_timer: { name: 'engine_timer_ws_id_uq', columns: 'workspace_id,id' },
  engine_job: { name: 'engine_job_ws_delivery_uq', columns: 'workspace_id,delivery_id' },
  oauth_state: { name: 'oauth_state_ws_id_uq', columns: 'workspace_id,id' },
  queue_job: { name: 'queue_job_ws_id_uq', columns: 'workspace_id,id' },
  api_key: { name: 'api_key_ws_id_uq', columns: 'workspace_id,id' },
  piece_client_ref: { name: 'piece_client_ref_ws_id_uq', columns: 'workspace_id,id' },
  clip_submission: { name: 'clip_submission_ws_id_uq', columns: 'workspace_id,id' },
  marketplace_session: { name: 'marketplace_session_ws_id_uq', columns: 'workspace_id,id' },
  take_back: { name: 'take_back_ws_id_uq', columns: 'workspace_id,id' },
  sandbox_post: { name: 'sandbox_post_ws_id_uq', columns: 'workspace_id,id' },
  sandbox_part: { name: 'sandbox_part_ws_id_uq', columns: 'workspace_id,id' },
};

/** One foreign key of the schema: its name, the child table and columns, the parent table and columns, and ON DELETE. */
export type SchemaForeignKey = readonly [name: string, table: string, columns: string, parent: string, parentColumns: string, onDelete: 'CASCADE' | 'RESTRICT' | 'SET NULL'];

/**
 * Every foreign key the migrations create, by name. With one database user nothing but these
 * keys stops a row from pointing into another workspace (a reference between two tenant tables
 * carries workspace_id first, on both sides), and nothing stops someone with the password from
 * dropping one. So the doctor checks that each is there and unchanged, and a test compares the
 * list with a freshly migrated database: a migration that adds or changes a foreign key must
 * change this list too.
 *
 * ON DELETE matters as well: `attempt_part_fk` is RESTRICT because a cascade would delete ledger
 * rows without firing the trigger that forbids it.
 */
export const SCHEMA_FOREIGN_KEYS: readonly SchemaForeignKey[] = [
  ['account_user_fk', 'account', 'userId', 'user', 'id', 'CASCADE'],
  ['api_key_user_fk', 'api_key', 'user_id', 'user', 'id', 'CASCADE'],
  ['api_key_workspace_fk', 'api_key', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['asset_workspace_fk', 'asset', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['attempt_part_fk', 'attempt', 'workspace_id,part_id', 'part', 'workspace_id,id', 'RESTRICT'],
  ['attempt_workspace_fk', 'attempt', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['campaign_workspace_fk', 'campaign', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['channel_credential_fk', 'channel', 'workspace_id,credential_id', 'credential', 'workspace_id,id', 'RESTRICT'],
  ['channel_platform_app_fk', 'channel', 'app_credential_id', 'platform_app', 'id', 'RESTRICT'],
  ['channel_workspace_fk', 'channel', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['clip_submission_campaign_fk', 'clip_submission', 'workspace_id,campaign_id', 'campaign', 'workspace_id,id', 'CASCADE'],
  ['clip_submission_delivery_fk', 'clip_submission', 'workspace_id,delivery_id', 'delivery', 'workspace_id,id', 'CASCADE'],
  ['clip_submission_workspace_fk', 'clip_submission', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['credential_workspace_fk', 'credential', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['delivery_channel_fk', 'delivery', 'workspace_id,channel_id', 'channel', 'workspace_id,id', 'RESTRICT'],
  ['delivery_piece_fk', 'delivery', 'workspace_id,piece_id', 'piece', 'workspace_id,id', 'RESTRICT'],
  ['delivery_workspace_fk', 'delivery', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['delivery_state_change_delivery_fk', 'delivery_state_change', 'workspace_id,delivery_id', 'delivery', 'workspace_id,id', 'CASCADE'],
  ['delivery_state_change_workspace_fk', 'delivery_state_change', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['engine_job_delivery_fk', 'engine_job', 'workspace_id,delivery_id', 'delivery', 'workspace_id,id', 'CASCADE'],
  ['engine_job_workspace_fk', 'engine_job', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['engine_timer_delivery_fk', 'engine_timer', 'workspace_id,delivery_id', 'delivery', 'workspace_id,id', 'CASCADE'],
  ['engine_timer_workspace_fk', 'engine_timer', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['event_workspace_fk', 'event', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['install_owner_user_fk', 'install_owner', 'user_id', 'user', 'id', 'CASCADE'],
  ['invite_created_by_fk', 'invite', 'created_by', 'user', 'id', 'CASCADE'],
  ['invite_used_by_fk', 'invite', 'used_by', 'user', 'id', 'SET NULL'],
  ['marketplace_session_workspace_fk', 'marketplace_session', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['member_user_fk', 'member', 'user_id', 'user', 'id', 'CASCADE'],
  ['member_workspace_fk', 'member', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['notification_event_fk', 'notification', 'workspace_id,event_id', 'event', 'workspace_id,id', 'CASCADE'],
  ['notification_user_fk', 'notification', 'user_id', 'user', 'id', 'CASCADE'],
  ['notification_workspace_fk', 'notification', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['oauth_state_channel_fk', 'oauth_state', 'workspace_id,reconnect_channel_id', 'channel', 'workspace_id,id', 'CASCADE'],
  ['oauth_state_platform_app_fk', 'oauth_state', 'app_credential_id', 'platform_app', 'id', 'CASCADE'],
  ['oauth_state_session_fk', 'oauth_state', 'session_id', 'session', 'id', 'CASCADE'],
  ['oauth_state_user_fk', 'oauth_state', 'user_id', 'user', 'id', 'CASCADE'],
  ['oauth_state_workspace_fk', 'oauth_state', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['part_delivery_fk', 'part', 'workspace_id,delivery_id', 'delivery', 'workspace_id,id', 'CASCADE'],
  ['part_workspace_fk', 'part', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['password_reset_link_created_by_fk', 'password_reset_link', 'created_by', 'user', 'id', 'CASCADE'],
  ['password_reset_link_user_fk', 'password_reset_link', 'user_id', 'user', 'id', 'CASCADE'],
  ['part_asset_asset_fk', 'part_asset', 'workspace_id,asset_id', 'asset', 'workspace_id,id', 'RESTRICT'],
  ['part_asset_part_fk', 'part_asset', 'workspace_id,part_id', 'part', 'workspace_id,id', 'CASCADE'],
  ['part_asset_rendition_fk', 'part_asset', 'workspace_id,rendition_id', 'rendition', 'workspace_id,id', 'RESTRICT'],
  ['part_asset_workspace_fk', 'part_asset', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['piece_author_fk', 'piece', 'author_id', 'user', 'id', 'SET NULL'],
  ['piece_campaign_fk', 'piece', 'workspace_id,campaign_id', 'campaign', 'workspace_id,id', 'RESTRICT'],
  ['piece_workspace_fk', 'piece', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['piece_asset_asset_fk', 'piece_asset', 'workspace_id,asset_id', 'asset', 'workspace_id,id', 'RESTRICT'],
  ['piece_asset_piece_fk', 'piece_asset', 'workspace_id,piece_id', 'piece', 'workspace_id,id', 'CASCADE'],
  ['piece_asset_workspace_fk', 'piece_asset', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['piece_client_ref_piece_fk', 'piece_client_ref', 'workspace_id,piece_id', 'piece', 'workspace_id,id', 'CASCADE'],
  ['piece_client_ref_workspace_fk', 'piece_client_ref', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['queue_job_workspace_fk', 'queue_job', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['rendition_asset_fk', 'rendition', 'workspace_id,asset_id', 'asset', 'workspace_id,id', 'CASCADE'],
  ['rendition_workspace_fk', 'rendition', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['sandbox_part_channel_fk', 'sandbox_part', 'workspace_id,channel_id', 'channel', 'workspace_id,id', 'CASCADE'],
  ['sandbox_part_workspace_fk', 'sandbox_part', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['sandbox_post_channel_fk', 'sandbox_post', 'workspace_id,channel_id', 'channel', 'workspace_id,id', 'CASCADE'],
  ['sandbox_post_parent_fk', 'sandbox_post', 'workspace_id,parent_id', 'sandbox_post', 'workspace_id,id', 'CASCADE'],
  ['sandbox_post_workspace_fk', 'sandbox_post', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['session_user_fk', 'session', 'userId', 'user', 'id', 'CASCADE'],
  ['take_back_delivery_fk', 'take_back', 'workspace_id,delivery_id', 'delivery', 'workspace_id,id', 'CASCADE'],
  ['take_back_part_fk', 'take_back', 'workspace_id,part_id', 'part', 'workspace_id,id', 'CASCADE'],
  ['take_back_workspace_fk', 'take_back', 'workspace_id', 'workspace', 'id', 'CASCADE'],
  ['user_status_user_fk', 'user_status', 'user_id', 'user', 'id', 'CASCADE'],
  ['variant_channel_fk', 'variant', 'workspace_id,channel_id', 'channel', 'workspace_id,id', 'RESTRICT'],
  ['variant_piece_fk', 'variant', 'workspace_id,piece_id', 'piece', 'workspace_id,id', 'CASCADE'],
  ['variant_workspace_fk', 'variant', 'workspace_id', 'workspace', 'id', 'CASCADE'],
];

/**
 * Columns that hold the id of another row but deliberately have no foreign key, each with the
 * reason. Nothing in the database stops such a column from naming a row of another workspace (or
 * no row at all): the code that reads it must look the row up with its own workspace condition.
 * A test compares this list with the schema, so a new keyless reference cannot appear unnoticed.
 */
export const KEYLESS_REFERENCES: Readonly<Record<string, string>> = {
  'engine_job.channel_id': 'the channel of the job’s delivery, repeated for the per-channel index; it had no key on Postgres either (adding one is a schema decision)',
  'credential.owner_id': 'names the channel the secret belongs to (app secrets moved to platform_app in 0006); it had no key before either',
  'event.subject_id': 'names a row of whichever table subject_kind says: one foreign key cannot cover them all',
};

export type WorkspaceRow = Selectable<WorkspaceTable>;
export type MemberRow = Selectable<MemberTable>;
export type CredentialRow = Selectable<CredentialTable>;
export type NewCredential = Insertable<CredentialTable>;
export type PlatformAppRow = Selectable<PlatformAppTable>;
export type InviteRow = Selectable<InviteTable>;
export type ChannelRow = Selectable<ChannelTable>;
export type NewChannel = Insertable<ChannelTable>;
export type ChannelUpdate = Updateable<ChannelTable>;
export type PieceRow = Selectable<PieceTable>;
export type CampaignRow = Selectable<CampaignTable>;
export type ClipSubmissionRow = Selectable<ClipSubmissionTable>;
export type MarketplaceSessionRow = Selectable<MarketplaceSessionTable>;
export type VariantRow = Selectable<VariantTable>;
export type DeliveryRow = Selectable<DeliveryTable>;
export type NewDelivery = Insertable<DeliveryTable>;
export type DeliveryUpdate = Updateable<DeliveryTable>;
export type DeliveryStateChangeRow = Selectable<DeliveryStateChangeTable>;
export type PartRow = Selectable<PartTable>;
export type AttemptRow = Selectable<AttemptTable>;
export type NewAttempt = Insertable<AttemptTable>;
export type TakeBackRow = Selectable<TakeBackTable>;
export type RateBucketRow = Selectable<RateBucketTable>;
export type AssetRow = Selectable<AssetTable>;
export type RenditionRow = Selectable<RenditionTable>;
export type PieceAssetRow = Selectable<PieceAssetTable>;
export type PartAssetRow = Selectable<PartAssetTable>;
export type EventRow = Selectable<EventTable>;
export type NotificationRow = Selectable<NotificationTable>;
