-- 0002 (MariaDB): the core schema (first-run.md §6, engine.md §8 invariants). See 0001 for the
-- conventions. Where Postgres used a partial unique index ("unique among rows where …"), MariaDB
-- uses a stored generated column that holds the value only for those rows, with a UNIQUE key on
-- it. MariaDB allows any number of NULLs in a unique key, so the rule is the same.

-- ------------------------------------------------------------------------------------------------
-- Workspace and membership
-- ------------------------------------------------------------------------------------------------

CREATE TABLE workspace (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  name VARCHAR(80) NOT NULL,
  timezone VARCHAR(64) NOT NULL DEFAULT 'UTC',
  max_lateness_minutes INT NOT NULL DEFAULT 60,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  CONSTRAINT workspace_name_ck CHECK (CHAR_LENGTH(name) BETWEEN 1 AND 80),
  CONSTRAINT workspace_lateness_ck CHECK (max_lateness_minutes BETWEEN 1 AND 1440)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE member (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  role VARCHAR(16) NOT NULL DEFAULT 'owner',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY member_ws_id_uq (workspace_id, id),
  UNIQUE KEY member_ws_user_uq (workspace_id, user_id),
  KEY member_user_idx (user_id),
  CONSTRAINT member_role_ck CHECK (role IN ('owner')),
  CONSTRAINT member_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT member_user_fk FOREIGN KEY (user_id) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement

-- ------------------------------------------------------------------------------------------------
-- Credentials (vault records), owner apps and channels
-- ------------------------------------------------------------------------------------------------

-- ciphertext and wrapped_dek each end with their 16-byte AES-GCM tag (see src/vault).
CREATE TABLE credential (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  owner_kind VARCHAR(16) NOT NULL,
  owner_id VARCHAR(36) NULL,
  kind VARCHAR(16) NOT NULL,
  ciphertext BLOB NOT NULL,
  nonce VARBINARY(12) NOT NULL,
  wrapped_dek VARBINARY(255) NOT NULL,
  dek_nonce VARBINARY(12) NOT NULL,
  key_id VARCHAR(64) NOT NULL,
  expires_at DATETIME(3) NULL,
  refresh_after DATETIME(3) NULL,
  version INT NOT NULL DEFAULT 1,
  last_refresh_error TEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY credential_ws_id_uq (workspace_id, id),
  KEY credential_refresh_after_idx (refresh_after),
  KEY credential_owner_idx (workspace_id, owner_kind, owner_id),
  CONSTRAINT credential_owner_kind_ck CHECK (owner_kind IN ('channel', 'app')),
  CONSTRAINT credential_kind_ck CHECK (kind IN ('oauth', 'token', 'client_secret')),
  CONSTRAINT credential_nonce_ck CHECK (OCTET_LENGTH(nonce) = 12),
  CONSTRAINT credential_dek_nonce_ck CHECK (OCTET_LENGTH(dek_nonce) = 12),
  CONSTRAINT credential_version_ck CHECK (version >= 1),
  CONSTRAINT credential_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE app_credential (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  platform VARCHAR(64) NOT NULL,
  mode VARCHAR(16) NOT NULL DEFAULT 'byo',
  client_id VARCHAR(512) NOT NULL,
  secret_credential_id VARCHAR(36) NULL,
  label VARCHAR(255) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY app_credential_ws_id_uq (workspace_id, id),
  UNIQUE KEY app_credential_ws_platform_uq (workspace_id, platform),
  CONSTRAINT app_credential_platform_ck CHECK (platform REGEXP '^[a-z][a-z0-9_]*$'),
  CONSTRAINT app_credential_mode_ck CHECK (mode IN ('byo')),
  CONSTRAINT app_credential_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT app_credential_secret_fk FOREIGN KEY (workspace_id, secret_credential_id) REFERENCES credential (workspace_id, id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE channel (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  connector_id VARCHAR(64) NOT NULL,
  connector_version VARCHAR(16) NOT NULL DEFAULT '1',
  external_id VARCHAR(255) NOT NULL,
  display_name VARCHAR(255) NOT NULL,
  handle VARCHAR(255) NULL,
  avatar_url TEXT NULL,
  app_credential_id VARCHAR(36) NULL,
  credential_id VARCHAR(36) NULL,
  health VARCHAR(20) NOT NULL DEFAULT 'healthy',
  health_reason TEXT NULL,
  capabilities JSON NOT NULL DEFAULT '{}',
  settings JSON NOT NULL DEFAULT '{}',
  deleted_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  -- the external id while the channel is not removed: one live channel per platform account
  live_external_id VARCHAR(255) AS (CASE WHEN deleted_at IS NULL THEN external_id END) STORED,
  PRIMARY KEY (id),
  UNIQUE KEY channel_ws_id_uq (workspace_id, id),
  UNIQUE KEY channel_external_live_uq (workspace_id, connector_id, live_external_id),
  CONSTRAINT channel_connector_ck CHECK (connector_id REGEXP '^[a-z][a-z0-9_]*$'),
  CONSTRAINT channel_health_ck CHECK (health IN ('healthy', 'expiring', 'degraded', 'needs_reconnect', 'revoked')),
  CONSTRAINT channel_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT channel_app_credential_fk FOREIGN KEY (workspace_id, app_credential_id) REFERENCES app_credential (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT channel_credential_fk FOREIGN KEY (workspace_id, credential_id) REFERENCES credential (workspace_id, id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement

-- ------------------------------------------------------------------------------------------------
-- Campaign labels (spec/campaigns.md): a label only, never part of publishing
-- ------------------------------------------------------------------------------------------------

CREATE TABLE campaign (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  name VARCHAR(80) NOT NULL,
  name_key VARCHAR(80) NOT NULL,
  archived_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY campaign_ws_id_uq (workspace_id, id),
  UNIQUE KEY campaign_ws_name_uq (workspace_id, name_key),
  CONSTRAINT campaign_name_ck CHECK (CHAR_LENGTH(name) BETWEEN 1 AND 80),
  CONSTRAINT campaign_name_key_ck CHECK (CHAR_LENGTH(name_key) BETWEEN 1 AND 80),
  CONSTRAINT campaign_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement

-- ------------------------------------------------------------------------------------------------
-- Content: pieces and per-channel variants
-- ------------------------------------------------------------------------------------------------

CREATE TABLE piece (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  title TEXT NULL,
  base_doc JSON NOT NULL DEFAULT '{}',
  base_text MEDIUMTEXT NOT NULL DEFAULT '',
  content_version INT NOT NULL DEFAULT 1,
  author_id VARCHAR(36) NULL,
  source VARCHAR(16) NOT NULL DEFAULT 'web',
  campaign_id VARCHAR(36) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY piece_ws_id_uq (workspace_id, id),
  KEY piece_campaign_idx (workspace_id, campaign_id),
  CONSTRAINT piece_content_version_ck CHECK (content_version >= 1),
  CONSTRAINT piece_source_ck CHECK (source IN ('web', 'api', 'sandbox_test')),
  CONSTRAINT piece_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT piece_author_fk FOREIGN KEY (author_id) REFERENCES `user` (`id`) ON DELETE SET NULL,
  CONSTRAINT piece_campaign_fk FOREIGN KEY (workspace_id, campaign_id) REFERENCES campaign (workspace_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE variant (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  piece_id VARCHAR(36) NOT NULL,
  channel_id VARCHAR(36) NOT NULL,
  overrides JSON NOT NULL DEFAULT '{}',
  settings JSON NOT NULL DEFAULT '{}',
  settings_schema_version INT NOT NULL DEFAULT 1,
  validation JSON NOT NULL DEFAULT '[]',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY variant_ws_id_uq (workspace_id, id),
  UNIQUE KEY variant_piece_channel_uq (piece_id, channel_id),
  CONSTRAINT variant_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT variant_piece_fk FOREIGN KEY (workspace_id, piece_id) REFERENCES piece (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT variant_channel_fk FOREIGN KEY (workspace_id, channel_id) REFERENCES channel (workspace_id, id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement

-- ------------------------------------------------------------------------------------------------
-- Deliveries, state changes, parts and the attempt ledger
-- ------------------------------------------------------------------------------------------------

CREATE TABLE delivery (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  piece_id VARCHAR(36) NOT NULL,
  channel_id VARCHAR(36) NOT NULL,
  occurrence_at DATETIME(3) NOT NULL,
  prepare_at DATETIME(3) NOT NULL,
  due_at DATETIME(3) NOT NULL,
  max_lateness_minutes INT NOT NULL DEFAULT 60,
  state VARCHAR(24) NOT NULL DEFAULT 'draft',
  state_reason TEXT NULL,
  retry_at DATETIME(3) NULL,
  platform_scheduled TINYINT(1) NOT NULL DEFAULT 0,
  verification VARCHAR(16) NOT NULL DEFAULT 'pending',
  content_version INT NOT NULL DEFAULT 1,
  version INT NOT NULL DEFAULT 1,
  published_at DATETIME(3) NULL,
  stop_requested_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY delivery_ws_id_uq (workspace_id, id),
  -- one piece x one channel x one occurrence (engine.md §2)
  UNIQUE KEY delivery_occurrence_uq (piece_id, channel_id, occurrence_at),
  KEY delivery_state_due_idx (state, due_at),
  KEY delivery_state_prepare_idx (state, prepare_at),
  KEY delivery_state_retry_idx (state, retry_at),
  KEY delivery_workspace_due_idx (workspace_id, due_at),
  KEY delivery_channel_due_idx (workspace_id, channel_id, due_at),
  KEY delivery_piece_idx (workspace_id, piece_id),
  CONSTRAINT delivery_lateness_ck CHECK (max_lateness_minutes BETWEEN 0 AND 1440),
  CONSTRAINT delivery_state_ck CHECK (state IN (
    'draft', 'awaiting_approval', 'changes_requested', 'scheduled', 'preparing', 'ready', 'blocked',
    'publishing', 'retry_wait', 'paused', 'needs_review', 'partially_published',
    'published', 'failed', 'missed', 'cancelled')),
  CONSTRAINT delivery_verification_ck CHECK (verification IN ('pending', 'verified', 'vanished', 'unverifiable')),
  CONSTRAINT delivery_content_version_ck CHECK (content_version >= 1),
  CONSTRAINT delivery_version_ck CHECK (version >= 1),
  CONSTRAINT delivery_prepare_before_due_ck CHECK (prepare_at <= due_at),
  CONSTRAINT delivery_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  -- deliveries keep their ledger: a piece with deliveries cannot be deleted
  CONSTRAINT delivery_piece_fk FOREIGN KEY (workspace_id, piece_id) REFERENCES piece (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT delivery_channel_fk FOREIGN KEY (workspace_id, channel_id) REFERENCES channel (workspace_id, id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
-- seq gives the exact order of a delivery's history. created_at has millisecond steps on MariaDB
-- (microseconds on Postgres), so two changes made in one transaction can carry the same instant.
CREATE TABLE delivery_state_change (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  seq BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id VARCHAR(36) NOT NULL,
  delivery_id VARCHAR(36) NOT NULL,
  from_state VARCHAR(24) NULL,
  to_state VARCHAR(24) NOT NULL,
  reason TEXT NULL,
  actor VARCHAR(16) NOT NULL,
  at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY delivery_state_change_seq_uq (seq),
  UNIQUE KEY delivery_state_change_ws_id_uq (workspace_id, id),
  KEY delivery_state_change_delivery_idx (delivery_id, seq),
  CONSTRAINT delivery_state_change_from_ck CHECK (from_state IS NULL OR from_state IN (
    'draft', 'awaiting_approval', 'changes_requested', 'scheduled', 'preparing', 'ready', 'blocked',
    'publishing', 'retry_wait', 'paused', 'needs_review', 'partially_published',
    'published', 'failed', 'missed', 'cancelled')),
  CONSTRAINT delivery_state_change_to_ck CHECK (to_state IN (
    'draft', 'awaiting_approval', 'changes_requested', 'scheduled', 'preparing', 'ready', 'blocked',
    'publishing', 'retry_wait', 'paused', 'needs_review', 'partially_published',
    'published', 'failed', 'missed', 'cancelled')),
  CONSTRAINT delivery_state_change_actor_ck CHECK (actor IN ('user', 'engine', 'sweeper')),
  CONSTRAINT delivery_state_change_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT delivery_state_change_delivery_fk FOREIGN KEY (workspace_id, delivery_id) REFERENCES delivery (workspace_id, id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE part (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  delivery_id VARCHAR(36) NOT NULL,
  seq INT NOT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'root',
  delay_after_prev_seconds INT NOT NULL DEFAULT 0,
  prepared_ref JSON NULL,
  prepared_expires_at DATETIME(3) NULL,
  platform_id VARCHAR(255) NULL,
  permalink TEXT NULL,
  accepted_at DATETIME(3) NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'pending',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY part_ws_id_uq (workspace_id, id),
  UNIQUE KEY part_delivery_seq_uq (delivery_id, seq),
  KEY part_delivery_state_idx (delivery_id, state),
  KEY part_platform_id_idx (platform_id),
  CONSTRAINT part_seq_ck CHECK (seq >= 1),
  CONSTRAINT part_kind_ck CHECK (kind IN ('root', 'reply', 'comment')),
  CONSTRAINT part_delay_ck CHECK (delay_after_prev_seconds >= 0),
  CONSTRAINT part_state_ck CHECK (state IN ('pending', 'live', 'failed', 'skipped', 'replaced')),
  CONSTRAINT part_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT part_delivery_fk FOREIGN KEY (workspace_id, delivery_id) REFERENCES delivery (workspace_id, id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
-- Part guard (engine.md §8, I10): a replaced part stays replaced, a live part stays live (or is
-- replaced), and a platform id, once recorded, never changes.
CREATE TRIGGER part_guard BEFORE UPDATE ON part FOR EACH ROW
BEGIN
  IF OLD.state = 'replaced' AND NEW.state <> 'replaced' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'part ledger: a replaced part stays replaced';
  END IF;
  IF OLD.state = 'live' AND NEW.state NOT IN ('live', 'replaced') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'part ledger: a live part stays live (I10)';
  END IF;
  IF OLD.platform_id IS NOT NULL AND NOT (NEW.platform_id <=> OLD.platform_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'part ledger: platform_id is immutable once recorded (I10)';
  END IF;
END
-- statement
CREATE TABLE attempt (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  part_id VARCHAR(36) NOT NULL,
  attempt_no INT NOT NULL,
  idem_key VARCHAR(255) NOT NULL,
  outcome VARCHAR(20) NOT NULL DEFAULT 'dispatching',
  error_kind VARCHAR(24) NULL,
  platform_code VARCHAR(255) NULL,
  message TEXT NULL,
  response_excerpt TEXT NULL,
  dispatched_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  deadline_at DATETIME(3) NOT NULL,
  resolved_at DATETIME(3) NULL,
  platform_id VARCHAR(255) NULL,
  permalink TEXT NULL,
  absent_by_lookup TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  -- I2: at most one open attempt per part
  open_part_id VARCHAR(36) AS (CASE WHEN outcome IN ('dispatching', 'unknown') THEN part_id END) STORED,
  -- I3: at most one successful attempt per part
  won_part_id VARCHAR(36) AS (CASE WHEN outcome IN ('accepted', 'reconciled_found') THEN part_id END) STORED,
  PRIMARY KEY (id),
  UNIQUE KEY attempt_ws_id_uq (workspace_id, id),
  UNIQUE KEY attempt_part_no_uq (part_id, attempt_no),
  UNIQUE KEY attempt_one_open_per_part_uq (open_part_id),
  UNIQUE KEY attempt_one_success_per_part_uq (won_part_id),
  KEY attempt_part_outcome_idx (part_id, outcome),
  -- sweeper: stale dispatching attempts (engine.md §13.5) and unknown ones awaiting reconcile
  KEY attempt_outcome_deadline_idx (outcome, deadline_at),
  KEY attempt_outcome_dispatched_idx (outcome, dispatched_at),
  CONSTRAINT attempt_no_ck CHECK (attempt_no >= 1),
  CONSTRAINT attempt_outcome_ck CHECK (outcome IN (
    'dispatching', 'not_sent', 'rejected', 'accepted', 'unknown', 'reconciled_found', 'reconciled_absent')),
  CONSTRAINT attempt_error_kind_ck CHECK (error_kind IS NULL OR error_kind IN (
    'auth_expired', 'auth_revoked', 'permission_missing', 'rate_limited', 'quota_exhausted', 'validation',
    'media_rejected', 'policy_blocked', 'transient', 'platform_down', 'outcome_unknown')),
  CONSTRAINT attempt_excerpt_ck CHECK (response_excerpt IS NULL OR OCTET_LENGTH(response_excerpt) <= 2048),
  CONSTRAINT attempt_deadline_ck CHECK (deadline_at >= dispatched_at),
  -- I6: accepted requires a platform post id
  CONSTRAINT attempt_accepted_has_id_ck CHECK (outcome <> 'accepted' OR (platform_id IS NOT NULL AND platform_id <> '')),
  CONSTRAINT attempt_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  -- the ledger is never deleted through its part
  CONSTRAINT attempt_part_fk FOREIGN KEY (workspace_id, part_id) REFERENCES part (workspace_id, id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
-- Ledger guard (engine.md §8). I1: a new attempt starts as dispatching. I4: never open an attempt
-- on a part that already succeeded.
CREATE TRIGGER attempt_guard_insert BEFORE INSERT ON attempt FOR EACH ROW
BEGIN
  IF NEW.outcome <> 'dispatching' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'attempt ledger: a new attempt must start as dispatching (I1)';
  END IF;
  IF EXISTS (SELECT 1 FROM attempt a WHERE a.part_id = NEW.part_id AND a.outcome IN ('accepted', 'reconciled_found')) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'attempt ledger: this part already has a successful attempt (I4)';
  END IF;
END
-- statement
-- Identity never changes, and only these outcome changes are allowed:
--   dispatching -> not_sent | rejected | accepted | unknown
--   unknown     -> reconciled_found | reconciled_absent
-- A platform id, once recorded, never changes (I10). A missing permalink may be filled later.
CREATE TRIGGER attempt_guard_update BEFORE UPDATE ON attempt FOR EACH ROW
BEGIN
  IF NEW.workspace_id <> OLD.workspace_id OR NEW.part_id <> OLD.part_id OR NEW.attempt_no <> OLD.attempt_no
     OR NEW.idem_key <> OLD.idem_key OR NEW.dispatched_at <> OLD.dispatched_at THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'attempt ledger: identity columns are immutable';
  END IF;
  IF NEW.outcome <> OLD.outcome AND NOT (
       (OLD.outcome = 'dispatching' AND NEW.outcome IN ('not_sent', 'rejected', 'accepted', 'unknown'))
    OR (OLD.outcome = 'unknown' AND NEW.outcome IN ('reconciled_found', 'reconciled_absent'))
  ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'attempt ledger: this outcome change is not allowed';
  END IF;
  IF OLD.platform_id IS NOT NULL AND NOT (NEW.platform_id <=> OLD.platform_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'attempt ledger: platform_id is immutable once recorded (I10)';
  END IF;
END
-- statement
-- The ledger is never deleted (on Postgres the engine's roles simply had no right to). The daily
-- maintenance job, and nothing else, may set @cloudy_maintenance = 'on' on its own connection.
CREATE TRIGGER attempt_no_delete BEFORE DELETE ON attempt FOR EACH ROW
BEGIN
  IF COALESCE(@cloudy_maintenance, '') <> 'on' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'attempt ledger: attempts are never deleted';
  END IF;
END
-- statement
-- The state-change log is append-only.
CREATE TRIGGER delivery_state_change_no_update BEFORE UPDATE ON delivery_state_change FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'delivery_state_change is append-only';
END
-- statement
CREATE TRIGGER delivery_state_change_no_delete BEFORE DELETE ON delivery_state_change FOR EACH ROW
BEGIN
  IF COALESCE(@cloudy_maintenance, '') <> 'on' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'delivery_state_change is append-only';
  END IF;
END
-- statement

-- ------------------------------------------------------------------------------------------------
-- Media
-- ------------------------------------------------------------------------------------------------

CREATE TABLE asset (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  storage_key VARCHAR(512) NOT NULL,
  original_name VARCHAR(255) NULL,
  mime VARCHAR(127) NOT NULL,
  bytes BIGINT NOT NULL,
  -- known once the upload has been streamed and hashed
  sha256 VARCHAR(64) NULL,
  kind VARCHAR(8) NOT NULL,
  probe JSON NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'uploading',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY asset_ws_id_uq (workspace_id, id),
  UNIQUE KEY asset_ws_sha_uq (workspace_id, sha256),
  KEY asset_storage_key_idx (storage_key),
  CONSTRAINT asset_bytes_ck CHECK (bytes >= 0),
  CONSTRAINT asset_sha_ck CHECK (sha256 IS NULL OR sha256 REGEXP '^[0-9a-f]{64}$'),
  CONSTRAINT asset_kind_ck CHECK (kind IN ('image', 'video')),
  CONSTRAINT asset_status_ck CHECK (status IN ('uploading', 'ready', 'failed')),
  CONSTRAINT asset_ready_has_sha_ck CHECK (status = 'uploading' OR sha256 IS NOT NULL),
  CONSTRAINT asset_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE rendition (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  asset_id VARCHAR(36) NOT NULL,
  profile VARCHAR(64) NOT NULL,
  storage_key VARCHAR(512) NULL,
  mime VARCHAR(127) NULL,
  bytes BIGINT NULL,
  probe JSON NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  error TEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY rendition_ws_id_uq (workspace_id, id),
  UNIQUE KEY rendition_asset_profile_uq (asset_id, profile),
  KEY rendition_storage_key_idx (storage_key),
  CONSTRAINT rendition_bytes_ck CHECK (bytes IS NULL OR bytes >= 0),
  CONSTRAINT rendition_status_ck CHECK (status IN ('pending', 'processing', 'ready', 'failed')),
  CONSTRAINT rendition_ready_has_key_ck CHECK (status <> 'ready' OR storage_key IS NOT NULL),
  CONSTRAINT rendition_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT rendition_asset_fk FOREIGN KEY (workspace_id, asset_id) REFERENCES asset (workspace_id, id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
-- On Postgres the two position rules below were checked at the end of the transaction, so rows
-- could swap places in one go. MariaDB checks each statement: code that reorders rows deletes and
-- re-inserts them, or moves them through positions that are not in use.
CREATE TABLE piece_asset (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  piece_id VARCHAR(36) NOT NULL,
  asset_id VARCHAR(36) NOT NULL,
  position INT NOT NULL,
  alt_text TEXT NULL,
  cover_ms INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY piece_asset_ws_id_uq (workspace_id, id),
  UNIQUE KEY piece_asset_position_uq (piece_id, position),
  KEY piece_asset_asset_idx (workspace_id, asset_id),
  CONSTRAINT piece_asset_position_ck CHECK (position >= 0),
  CONSTRAINT piece_asset_cover_ck CHECK (cover_ms IS NULL OR cover_ms >= 0),
  CONSTRAINT piece_asset_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT piece_asset_piece_fk FOREIGN KEY (workspace_id, piece_id) REFERENCES piece (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT piece_asset_asset_fk FOREIGN KEY (workspace_id, asset_id) REFERENCES asset (workspace_id, id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE part_asset (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  part_id VARCHAR(36) NOT NULL,
  asset_id VARCHAR(36) NOT NULL,
  rendition_id VARCHAR(36) NULL,
  position INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY part_asset_ws_id_uq (workspace_id, id),
  UNIQUE KEY part_asset_position_uq (part_id, position),
  KEY part_asset_asset_idx (workspace_id, asset_id),
  CONSTRAINT part_asset_position_ck CHECK (position >= 0),
  CONSTRAINT part_asset_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT part_asset_part_fk FOREIGN KEY (workspace_id, part_id) REFERENCES part (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT part_asset_asset_fk FOREIGN KEY (workspace_id, asset_id) REFERENCES asset (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT part_asset_rendition_fk FOREIGN KEY (workspace_id, rendition_id) REFERENCES rendition (workspace_id, id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement

-- ------------------------------------------------------------------------------------------------
-- Events (transactional outbox) and notifications
-- ------------------------------------------------------------------------------------------------

-- workspace_id has no default here: on Postgres it fell back to the session's workspace. Every
-- writer now names the workspace.
CREATE TABLE event (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  -- strictly increasing order for the outbox worker / projector
  seq BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id VARCHAR(36) NOT NULL,
  type VARCHAR(64) NOT NULL,
  subject_kind VARCHAR(32) NOT NULL,
  subject_id VARCHAR(36) NULL,
  payload JSON NOT NULL DEFAULT '{}',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY event_seq_uq (seq),
  UNIQUE KEY event_ws_id_uq (workspace_id, id),
  KEY event_workspace_seq_idx (workspace_id, seq),
  KEY event_subject_idx (workspace_id, subject_kind, subject_id),
  CONSTRAINT event_type_ck CHECK (type REGEXP '^[a-z_]+\\.[a-z_]+$'),
  CONSTRAINT event_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
-- The outbox is append-only.
CREATE TRIGGER event_no_update BEFORE UPDATE ON event FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'event is append-only';
END
-- statement
CREATE TRIGGER event_no_delete BEFORE DELETE ON event FOR EACH ROW
BEGIN
  IF COALESCE(@cloudy_maintenance, '') <> 'on' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'event is append-only';
  END IF;
END
-- statement
CREATE TABLE notification (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  event_id VARCHAR(36) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  title VARCHAR(255) NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  level VARCHAR(16) NOT NULL DEFAULT 'info',
  read_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY notification_ws_id_uq (workspace_id, id),
  -- projecting an event twice never duplicates a notification
  UNIQUE KEY notification_event_user_uq (event_id, user_id),
  KEY notification_user_created_idx (workspace_id, user_id, created_at),
  KEY notification_unread_idx (workspace_id, user_id, read_at),
  CONSTRAINT notification_level_ck CHECK (level IN ('info', 'warning', 'error', 'success')),
  CONSTRAINT notification_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT notification_user_fk FOREIGN KEY (user_id) REFERENCES `user` (`id`) ON DELETE CASCADE,
  CONSTRAINT notification_event_fk FOREIGN KEY (workspace_id, event_id) REFERENCES event (workspace_id, id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
-- Consumer positions over event.seq (projector, later email). Engine-owned.
CREATE TABLE outbox_cursor (
  name VARCHAR(64) NOT NULL,
  last_seq BIGINT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
