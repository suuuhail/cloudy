/**
 * Kysely database types, hand-written to match the migrations (0001-0003 foundation, 0100 engine,
 * 0200 OAuth state, 0400 campaigns). Keep in sync: a migration that adds or changes a column updates this file in
 * the same change (declaration merging is NOT used; add new tables here).
 *
 * Conventions:
 * - timestamptz -> Date (pg default parser);
 * - int8/bigint and numeric -> number (parsers set in db/pool.ts);
 * - bytea -> Buffer;
 * - jsonb -> parsed value on select; insert/update take a JSON string (use `toJson()` from db/index.ts),
 *   because node-postgres turns JS arrays into Postgres arrays, not JSON.
 */
import type { ColumnType, Generated, Insertable, Selectable, Updateable } from 'kysely';
import type {
  AttemptOutcome,
  ChannelHealth,
  CredentialKind,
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

/** jsonb column: parsed on select, JSON text on insert/update. */
export type Jsonb<T = JsonValue> = ColumnType<T, string, string>;
/** jsonb column with a database default. */
export type JsonbDefault<T = JsonValue> = ColumnType<T, string | undefined, string>;
/** timestamptz with a database default. */
export type CreatedAt = ColumnType<Date, Date | string | undefined, never>;
export type UpdatedAt = ColumnType<Date, Date | string | undefined, Date | string>;
export type Timestamp = ColumnType<Date, Date | string, Date | string>;
export type NullableTimestamp = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
/** Value with a database default. */
export type WithDefault<T> = ColumnType<T, T | undefined, T>;

// ------------------------------------------------------------------ Better Auth (0002)

export interface UserTable {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  createdAt: CreatedAt;
  updatedAt: UpdatedAt;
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

// ------------------------------------------------------------------ core (0003)

export interface WorkspaceTable {
  id: Generated<string>;
  name: string;
  timezone: WithDefault<string>;
  max_lateness_minutes: WithDefault<number>;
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

export interface AppCredentialTable {
  id: Generated<string>;
  workspace_id: string;
  platform: string;
  mode: WithDefault<'byo'>;
  client_id: string;
  secret_credential_id: string | null;
  label: string | null;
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
  app_credential_id: string | null;
  credential_id: string | null;
  health: WithDefault<ChannelHealth>;
  health_reason: string | null;
  capabilities: JsonbDefault<JsonObject>;
  settings: JsonbDefault<JsonObject>;
  deleted_at: NullableTimestamp;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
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
  /** A label only (0400_campaign.sql). The engine never reads it. */
  campaign_id: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

/** 0400_campaign.sql: owner-managed labels for pieces (docs/spec/campaigns.md). */
export interface CampaignTable {
  id: Generated<string>;
  workspace_id: string;
  name: string;
  /** Lower-cased name: one campaign per name in a workspace. */
  name_key: string;
  /** Set when the owner removes it from the selector; pieces keep the label. */
  archived_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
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
  /** 0101: "cancel" during publishing (engine.md §13.2): stop after the current part. */
  stop_requested_at: NullableTimestamp;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface DeliveryStateChangeTable {
  id: Generated<string>;
  workspace_id: string;
  delivery_id: string;
  from_state: DeliveryState | null;
  to_state: DeliveryState;
  reason: string | null;
  actor: TransitionActor;
  at: ColumnType<Date, Date | string | undefined, never>;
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
  dispatched_at: ColumnType<Date, Date | string | undefined, never>;
  deadline_at: Timestamp;
  resolved_at: NullableTimestamp;
  platform_id: string | null;
  permalink: string | null;
  /** 0101: reconciled_absent decided by a lookup (fingerprint search), not an authoritative read. */
  absent_by_lookup: WithDefault<boolean>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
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
  seq: ColumnType<number, never, never>;
  /** Defaults to the current workspace (app.workspace_id) when omitted. */
  workspace_id: WithDefault<string>;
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

export interface OutboxCursorTable {
  name: string;
  last_seq: WithDefault<number>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface SchemaMigrationsTable {
  version: string;
  name: string;
  checksum: string;
  applied_at: CreatedAt;
}

// ------------------------------------------------------------------ 0100_engine.sql

export type EngineTimerKind = 'reconcile' | 'verify' | 'precheck';
export type EngineJobPhase = 'prepare' | 'commit';

export interface EngineTimerTable {
  id: Generated<string>;
  workspace_id: string;
  delivery_id: string;
  kind: EngineTimerKind;
  run_at: ColumnType<Date, Date | string, Date | string>;
  payload: ColumnType<JsonObject, string | undefined, string>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface EngineJobTable {
  delivery_id: string;
  workspace_id: string;
  channel_id: string;
  phase: EngineJobPhase;
  token: string;
  enqueued_at: ColumnType<Date, Date | string, Date | string>;
  stale_at: ColumnType<Date, Date | string, Date | string>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface RateUsageTable {
  id: Generated<number>;
  scope_key: string;
  at: ColumnType<Date, Date | string, Date | string>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

// ------------------------------------------------------------------ 0200_oauth_state.sql

export interface OAuthStateTable {
  id: Generated<string>;
  workspace_id: string;
  connector_id: string;
  state_hash: string;
  session_id: string;
  user_id: string;
  app_credential_id: string;
  reconnect_channel_id: string | null;
  redirect_uri: string;
  ciphertext: Buffer;
  nonce: Buffer;
  wrapped_dek: Buffer;
  dek_nonce: Buffer;
  key_id: string;
  expires_at: ColumnType<Date, Date | string, Date | string>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface DB {
  user: UserTable;
  session: SessionTable;
  account: AccountTable;
  verification: VerificationTable;
  workspace: WorkspaceTable;
  member: MemberTable;
  credential: CredentialTable;
  app_credential: AppCredentialTable;
  channel: ChannelTable;
  piece: PieceTable;
  campaign: CampaignTable;
  variant: VariantTable;
  delivery: DeliveryTable;
  delivery_state_change: DeliveryStateChangeTable;
  part: PartTable;
  attempt: AttemptTable;
  rate_bucket: RateBucketTable;
  asset: AssetTable;
  rendition: RenditionTable;
  piece_asset: PieceAssetTable;
  part_asset: PartAssetTable;
  event: EventTable;
  notification: NotificationTable;
  outbox_cursor: OutboxCursorTable;
  schema_migrations: SchemaMigrationsTable;
  engine_timer: EngineTimerTable;
  engine_job: EngineJobTable;
  rate_usage: RateUsageTable;
  oauth_state: OAuthStateTable;
}

export type WorkspaceRow = Selectable<WorkspaceTable>;
export type MemberRow = Selectable<MemberTable>;
export type CredentialRow = Selectable<CredentialTable>;
export type NewCredential = Insertable<CredentialTable>;
export type AppCredentialRow = Selectable<AppCredentialTable>;
export type ChannelRow = Selectable<ChannelTable>;
export type NewChannel = Insertable<ChannelTable>;
export type ChannelUpdate = Updateable<ChannelTable>;
export type PieceRow = Selectable<PieceTable>;
export type CampaignRow = Selectable<CampaignTable>;
export type VariantRow = Selectable<VariantTable>;
export type DeliveryRow = Selectable<DeliveryTable>;
export type NewDelivery = Insertable<DeliveryTable>;
export type DeliveryUpdate = Updateable<DeliveryTable>;
export type DeliveryStateChangeRow = Selectable<DeliveryStateChangeTable>;
export type PartRow = Selectable<PartTable>;
export type AttemptRow = Selectable<AttemptTable>;
export type NewAttempt = Insertable<AttemptTable>;
export type RateBucketRow = Selectable<RateBucketTable>;
export type AssetRow = Selectable<AssetTable>;
export type RenditionRow = Selectable<RenditionTable>;
export type PieceAssetRow = Selectable<PieceAssetTable>;
export type PartAssetRow = Selectable<PartAssetTable>;
export type EventRow = Selectable<EventTable>;
export type NotificationRow = Selectable<NotificationTable>;
