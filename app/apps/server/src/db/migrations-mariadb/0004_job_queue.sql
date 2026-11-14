-- 0004 (MariaDB): the job queue's second table and the dispatcher's wake-up rows (engine.md §6).
-- See 0001 for the conventions.
--
-- Prepare and commit jobs are the engine_job rows of 0003. Everything else that used to travel
-- through the queue library lives here:
--
-- queue_job     a hand-off from the code that decides work is due (the dispatcher firing a timer
--               or a credential refresh, the media service asking for a conversion) to the worker
--               that runs it. The payload holds ids only, never a secret. A worker takes a row
--               by deleting it under SELECT ... FOR UPDATE SKIP LOCKED, so a row is run at most
--               once: the table has no retry counter and no "failed" state, because queue
--               retries are off. Lost work comes back through the engine's own leases
--               (engine_timer.run_at, credential.refresh_after), never through this table.
--               `dedupe_key` allows one waiting row per key in a workspace.
--               A claim must read through queue_job_claim_idx in the order it sorts by
--               (WHERE queue = ? ... ORDER BY run_at, id): then LIMIT n locks n rows only.
-- engine_wake   one row per "look now" request (publish now, a finished step). The dispatcher
--               consumes the rows about once a second and ticks at once when it found any. It
--               replaces the Postgres notification: a row becomes visible when the transaction
--               that asked commits. Insert-only, so two requests never wait for each other.
--               Not tenant data: a row says nothing but "something changed".

CREATE TABLE queue_job (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id VARCHAR(36) NOT NULL,
  queue VARCHAR(16) NOT NULL,
  dedupe_key VARCHAR(128) NOT NULL,
  payload JSON NOT NULL,
  -- when the job may first be taken
  run_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY queue_job_ws_id_uq (workspace_id, id),
  UNIQUE KEY queue_job_dedupe_uq (workspace_id, queue, dedupe_key),
  KEY queue_job_claim_idx (queue, run_at, id),
  CONSTRAINT queue_job_queue_ck CHECK (queue IN ('cc.reconcile', 'cc.verify', 'cc.precheck', 'cc.refresh', 'cc.media')),
  CONSTRAINT queue_job_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE engine_wake (
  id BIGINT NOT NULL AUTO_INCREMENT,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
