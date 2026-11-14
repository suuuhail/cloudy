-- 0003 (MariaDB): engine bookkeeping (engine.md §6, §10, §11.2, §12, §13.5) and the sign-in state
-- for connecting a channel. See 0001 for the conventions.
--
-- engine_timer   one pending timer per (delivery, kind): reconcile reads, verify reads, pre-due
--                checks. `payload` carries non-secret progress. The dispatcher pushes `run_at`
--                forward by a lease when it hands a timer out, so a lost job simply fires again.
-- engine_job     one row while a prepare or commit job is outstanding for a delivery. On Hostinger
--                this table is also the queue itself: cron workers claim rows with SKIP LOCKED
--                (ADR 0003). `claimed_at` and `claimed_by` say which worker holds a row.
--                A claim must read through engine_job_claim_idx in the order it sorts by
--                (ORDER BY run_at): then LIMIT 1 locks one row. Sorting by anything else makes
--                MariaDB lock every candidate, and a second worker finds nothing to claim.
-- rate_bucket    token buckets and calendar windows (engine-owned, not tenant-scoped).
-- rate_usage     usage log for rolling rate windows (e.g. 50 publishes per 24 h).

CREATE TABLE engine_timer (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  delivery_id VARCHAR(36) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  run_at DATETIME(3) NOT NULL,
  payload JSON NOT NULL DEFAULT '{}',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY engine_timer_ws_id_uq (workspace_id, id),
  UNIQUE KEY engine_timer_delivery_kind_uq (delivery_id, kind),
  KEY engine_timer_run_at_idx (run_at),
  CONSTRAINT engine_timer_kind_ck CHECK (kind IN ('reconcile', 'verify', 'precheck')),
  CONSTRAINT engine_timer_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT engine_timer_delivery_fk FOREIGN KEY (workspace_id, delivery_id) REFERENCES delivery (workspace_id, id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE engine_job (
  delivery_id VARCHAR(36) NOT NULL,
  workspace_id VARCHAR(36) NOT NULL,
  channel_id VARCHAR(36) NOT NULL,
  phase VARCHAR(16) NOT NULL,
  token VARCHAR(36) NOT NULL,
  enqueued_at DATETIME(3) NOT NULL,
  stale_at DATETIME(3) NOT NULL,
  -- when a job may first be claimed (a commit that must wait for its due time)
  run_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  claimed_at DATETIME(3) NULL,
  claimed_by VARCHAR(64) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (delivery_id),
  UNIQUE KEY engine_job_ws_delivery_uq (workspace_id, delivery_id),
  KEY engine_job_stale_idx (stale_at),
  KEY engine_job_channel_idx (channel_id, phase),
  KEY engine_job_workspace_idx (workspace_id, phase),
  KEY engine_job_claim_idx (claimed_at, run_at),
  CONSTRAINT engine_job_phase_ck CHECK (phase IN ('prepare', 'commit')),
  CONSTRAINT engine_job_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT engine_job_delivery_fk FOREIGN KEY (workspace_id, delivery_id) REFERENCES delivery (workspace_id, id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE rate_bucket (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  scope_key VARCHAR(255) NOT NULL,
  capacity INT NOT NULL,
  tokens DECIMAL(20, 6) NOT NULL,
  refill_per_second DECIMAL(20, 9) NOT NULL DEFAULT 0,
  window_kind VARCHAR(16) NOT NULL,
  window_seconds INT NULL,
  window_start DATETIME(3) NULL,
  used INT NOT NULL DEFAULT 0,
  blocked_until DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY rate_bucket_scope_uq (scope_key),
  CONSTRAINT rate_bucket_capacity_ck CHECK (capacity >= 0),
  CONSTRAINT rate_bucket_kind_ck CHECK (window_kind IN ('bucket', 'rolling', 'calendar')),
  CONSTRAINT rate_bucket_window_ck CHECK (window_seconds IS NULL OR window_seconds > 0),
  CONSTRAINT rate_bucket_used_ck CHECK (used >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE rate_usage (
  id BIGINT NOT NULL AUTO_INCREMENT,
  scope_key VARCHAR(255) NOT NULL,
  at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY rate_usage_scope_at_idx (scope_key, at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement

-- The state of one platform sign-in in progress: single use, bound to the owner's session, and
-- gone after ten minutes. The sealed columns hold the PKCE verifier (see src/vault).
CREATE TABLE oauth_state (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  connector_id VARCHAR(64) NOT NULL,
  state_hash VARCHAR(64) NOT NULL,
  session_id VARCHAR(36) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  app_credential_id VARCHAR(36) NOT NULL,
  reconnect_channel_id VARCHAR(36) NULL,
  redirect_uri VARCHAR(1024) NOT NULL,
  ciphertext BLOB NOT NULL,
  nonce VARBINARY(12) NOT NULL,
  wrapped_dek VARBINARY(255) NOT NULL,
  dek_nonce VARBINARY(12) NOT NULL,
  key_id VARCHAR(64) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY oauth_state_ws_id_uq (workspace_id, id),
  UNIQUE KEY oauth_state_hash_uq (state_hash),
  KEY oauth_state_expires_idx (workspace_id, expires_at),
  CONSTRAINT oauth_state_connector_ck CHECK (connector_id REGEXP '^[a-z][a-z0-9_]*$'),
  CONSTRAINT oauth_state_hash_ck CHECK (state_hash REGEXP '^[0-9a-f]{64}$'),
  CONSTRAINT oauth_state_nonce_ck CHECK (OCTET_LENGTH(nonce) = 12),
  CONSTRAINT oauth_state_dek_nonce_ck CHECK (OCTET_LENGTH(dek_nonce) = 12),
  CONSTRAINT oauth_state_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT oauth_state_session_fk FOREIGN KEY (session_id) REFERENCES `session` (`id`) ON DELETE CASCADE,
  CONSTRAINT oauth_state_user_fk FOREIGN KEY (user_id) REFERENCES `user` (`id`) ON DELETE CASCADE,
  CONSTRAINT oauth_state_app_credential_fk FOREIGN KEY (workspace_id, app_credential_id) REFERENCES app_credential (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT oauth_state_channel_fk FOREIGN KEY (workspace_id, reconnect_channel_id) REFERENCES channel (workspace_id, id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
