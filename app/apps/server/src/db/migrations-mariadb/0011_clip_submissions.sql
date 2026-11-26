-- 0011 (MariaDB): Content Rewards submissions run inside Cloudy (ADR 0013,
-- docs/spec/clip-submissions.md). See 0001 for the conventions.
--
-- 0007 stays unused: it belonged to ADR 0010 (a helper on the PC), which was never deployed and is
-- replaced by ADR 0013. Migrations may skip a number; they may never share one.
--
-- 1. clip_submission: one post's submission to its Content Rewards campaign. One per delivery,
--    ever (the unique key decides between two runs that race). It keeps a copy of what it needs
--    (post link, campaign link, deadline), so later changes to the campaign do not change it.
-- 2. marketplace_session: the user's signed-in Content Rewards session (the site's cookies and
--    stored data, never a password), sealed by the vault like a credential. One per workspace and
--    site. ends_at is when the site's session cookie ends, for the reminder.
-- 3. campaign.auto_submit_from: when "Submit automatically" was switched on (NULL: off). Only
--    posts that went live at or after it are submitted by themselves. auto_submit_dry_run: go
--    through every step but the final press.
-- 4. The "submissions" API key scope: send the session, list submissions, Try again.
--
-- Nothing here is read by the engine, and nothing changes what is published or when.

CREATE TABLE clip_submission (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  delivery_id VARCHAR(36) NOT NULL,
  campaign_id VARCHAR(36) NOT NULL,
  platform VARCHAR(16) NOT NULL,
  post_url VARCHAR(2048) NOT NULL,
  campaign_url VARCHAR(2048) NOT NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'waiting',
  dry_run TINYINT(1) NOT NULL DEFAULT 0,
  attempts INT NOT NULL DEFAULT 0,
  message VARCHAR(1000) NULL,
  screenshot VARCHAR(200) NULL,
  site_submission_id VARCHAR(64) NULL,
  live_at DATETIME(3) NOT NULL,
  deadline_at DATETIME(3) NOT NULL,
  next_try_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  claimed_until DATETIME(3) NULL,
  sent_at DATETIME(3) NULL,
  confirmed_at DATETIME(3) NULL,
  alerted_at DATETIME(3) NULL,
  finished_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY clip_submission_ws_id_uq (workspace_id, id),
  UNIQUE KEY clip_submission_ws_delivery_uq (workspace_id, delivery_id),
  KEY clip_submission_due_idx (state, next_try_at),
  KEY clip_submission_ws_created_idx (workspace_id, created_at),
  CONSTRAINT clip_submission_state_ck CHECK (state IN ('waiting', 'working', 'sent', 'done', 'rehearsed', 'needs_you', 'failed', 'missed')),
  CONSTRAINT clip_submission_platform_ck CHECK (platform IN ('instagram', 'youtube')),
  CONSTRAINT clip_submission_attempts_ck CHECK (attempts >= 0),
  CONSTRAINT clip_submission_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT clip_submission_delivery_fk FOREIGN KEY (workspace_id, delivery_id) REFERENCES delivery (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT clip_submission_campaign_fk FOREIGN KEY (workspace_id, campaign_id) REFERENCES campaign (workspace_id, id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE marketplace_session (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  site VARCHAR(64) NOT NULL,
  ciphertext MEDIUMBLOB NOT NULL,
  nonce VARBINARY(12) NOT NULL,
  wrapped_dek VARBINARY(255) NOT NULL,
  dek_nonce VARBINARY(12) NOT NULL,
  key_id VARCHAR(64) NOT NULL,
  ends_at DATETIME(3) NULL,
  saved_at DATETIME(3) NOT NULL,
  last_used_at DATETIME(3) NULL,
  signed_out_at DATETIME(3) NULL,
  reminded_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY marketplace_session_ws_id_uq (workspace_id, id),
  UNIQUE KEY marketplace_session_ws_site_uq (workspace_id, site),
  CONSTRAINT marketplace_session_site_ck CHECK (site IN ('contentrewards.com')),
  CONSTRAINT marketplace_session_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
ALTER TABLE campaign ADD COLUMN auto_submit_from DATETIME(3) NULL AFTER reminder_armed_at;
-- statement
ALTER TABLE campaign ADD COLUMN auto_submit_dry_run TINYINT(1) NOT NULL DEFAULT 0 AFTER auto_submit_from;
-- statement
ALTER TABLE api_key DROP CONSTRAINT api_key_scopes_ck;
-- statement
ALTER TABLE api_key ADD CONSTRAINT api_key_scopes_ck CHECK (scopes REGEXP '^(read|media|drafts|schedule|campaigns|submissions)(,(read|media|drafts|schedule|campaigns|submissions)){0,5}$');
