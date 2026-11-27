-- 0012 (MariaDB): taking back a post the platform holds for its time (ADR 0014,
-- docs/spec/engine.md §13.3). See 0001 for the conventions.
--
-- 1. take_back: one row per try to remove a natively scheduled post from the platform (today: a
--    YouTube video uploaded early as private with a publish time). It is written and committed
--    before the request leaves, like an attempt. At most one open try per part (the same device as
--    attempt I2). then_state is where the delivery goes once the post is gone: draft (unschedule)
--    or cancelled (cancel).
-- 2. The take_back timer kind and the cc.take_back job queue: the engine runs the try from cron,
--    never inside a web request.

CREATE TABLE take_back (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  delivery_id VARCHAR(36) NOT NULL,
  part_id VARCHAR(36) NOT NULL,
  platform_id VARCHAR(255) NOT NULL,
  then_state VARCHAR(16) NOT NULL,
  outcome VARCHAR(20) NOT NULL DEFAULT 'dispatching',
  error_kind VARCHAR(24) NULL,
  message TEXT NULL,
  dispatched_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  deadline_at DATETIME(3) NOT NULL,
  resolved_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  -- at most one open try per part
  open_part_id VARCHAR(36) AS (CASE WHEN outcome = 'dispatching' THEN part_id END) STORED,
  PRIMARY KEY (id),
  UNIQUE KEY take_back_ws_id_uq (workspace_id, id),
  UNIQUE KEY take_back_one_open_per_part_uq (open_part_id),
  KEY take_back_delivery_idx (workspace_id, delivery_id, dispatched_at),
  CONSTRAINT take_back_then_state_ck CHECK (then_state IN ('draft', 'cancelled')),
  CONSTRAINT take_back_outcome_ck CHECK (outcome IN ('dispatching', 'taken_back', 'not_taken_back', 'unknown')),
  CONSTRAINT take_back_error_kind_ck CHECK (error_kind IS NULL OR error_kind IN (
    'auth_expired', 'auth_revoked', 'permission_missing', 'rate_limited', 'quota_exhausted', 'validation',
    'media_rejected', 'policy_blocked', 'transient', 'platform_down', 'outcome_unknown')),
  CONSTRAINT take_back_deadline_ck CHECK (deadline_at >= dispatched_at),
  CONSTRAINT take_back_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT take_back_delivery_fk FOREIGN KEY (workspace_id, delivery_id) REFERENCES delivery (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT take_back_part_fk FOREIGN KEY (workspace_id, part_id) REFERENCES part (workspace_id, id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
ALTER TABLE engine_timer DROP CONSTRAINT engine_timer_kind_ck;
-- statement
ALTER TABLE engine_timer ADD CONSTRAINT engine_timer_kind_ck CHECK (kind IN ('reconcile', 'verify', 'precheck', 'take_back'));
-- statement
ALTER TABLE queue_job DROP CONSTRAINT queue_job_queue_ck;
-- statement
ALTER TABLE queue_job ADD CONSTRAINT queue_job_queue_ck CHECK (queue IN ('cc.reconcile', 'cc.verify', 'cc.precheck', 'cc.refresh', 'cc.media', 'cc.take_back'));
