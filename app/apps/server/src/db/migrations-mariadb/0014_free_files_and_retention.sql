-- 0014 (MariaDB): free the files of finished posts (ADR 0018), clean a campaign up, keep files for
-- a number of days the user chooses, and clear old post records (ADR 0019). See 0001 for the
-- conventions.
--
-- asset.freed_at: the file's bytes were removed from the server; the row stays as the record of
-- what its posts had. asset.free_requested_at: "remove this campaign's files" marked it; it is
-- freed as soon as every post that has it is finished.
--
-- A workspace keeps one asset per file (same sha256) only while that asset still has its bytes:
-- live_sha256 is the sha256 of a file that was not freed, and the unique key moves onto it, so an
-- upload of a freed file makes a new asset instead of pointing a new post at a file that is gone.
-- The new unique key is made before the old one is dropped; the lookup by (workspace_id, sha256)
-- keeps a plain index.
--
-- workspace.media_keep_days: files are removed automatically this many days after their last post
-- finished, and unused uploads this many days after they were uploaded; 0 means never.
--
-- maintenance_run: when each once-a-day job last finished, install-wide (no workspace).

ALTER TABLE asset ADD COLUMN freed_at DATETIME(3) NULL AFTER status;
-- statement
ALTER TABLE asset ADD COLUMN free_requested_at DATETIME(3) NULL AFTER freed_at;
-- statement
ALTER TABLE asset ADD COLUMN live_sha256 VARCHAR(64) AS (CASE WHEN freed_at IS NULL THEN sha256 END) STORED;
-- statement
ALTER TABLE asset ADD UNIQUE KEY asset_ws_live_sha_uq (workspace_id, live_sha256);
-- statement
ALTER TABLE asset ADD KEY asset_ws_sha_idx (workspace_id, sha256);
-- statement
ALTER TABLE asset DROP KEY asset_ws_sha_uq;
-- statement
ALTER TABLE asset ADD KEY asset_free_requested_idx (free_requested_at);
-- statement
ALTER TABLE workspace ADD COLUMN media_keep_days INT NOT NULL DEFAULT 30 AFTER storage_limit_mb;
-- statement
ALTER TABLE workspace ADD CONSTRAINT workspace_media_keep_days_ck CHECK (media_keep_days BETWEEN 0 AND 365);
-- statement
CREATE TABLE maintenance_run (
  name VARCHAR(64) NOT NULL,
  last_run_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
