-- 0016 (MariaDB): a guest demo (ADR 0023). See 0001 for the conventions.
--
-- 0015 belongs to a change that is not on GitHub yet (ADR 0022). It must be applied before this
-- one: the runner refuses a file numbered below one it has already applied.
--
-- 1. sandbox_post and sandbox_part: what the Sandbox (the built-in pretend platform) holds. It used
--    to live in the website's memory, which the cron publisher, a separate program, cannot see.
--    Nothing here is Cloudy's own record of a post: the engine never reads these tables, it only
--    talks to the pretend platform as it does to a real one.
--
--    sandbox_post: a post the platform accepted. request_key is the key the request may be
--    repeated with (an idempotency key or a record key); the unique key on it is what makes a
--    repeated request give back the first post instead of a second one. published_at NULL: a
--    container that was prepared and not published yet. removed_at: taken back.
--    sandbox_part: one row per part of a delivery, with how often Cloudy asked the platform to
--    publish it, checked what became of it after a lost reply, and was told to wait.
--
-- 2. user.isAnonymous: the sign-in library's own mark for a guest. No real account ever has it.
--    guest: one row per guest demo, by the made-up address of its user, with the time it ends.
--    The row is written before the user, so it can exist without one (a start that failed).
--
-- 3. user_insert_guard learns about guests and is otherwise as 0006 made it. A guest is accepted
--    only while an owner exists and its demo has a place that has not ended, and never becomes
--    the owner. CREATE OR REPLACE is one step: there is no moment without a guard.

CREATE TABLE sandbox_post (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  channel_id VARCHAR(36) NOT NULL,
  request_key VARCHAR(191) NULL,
  part_key VARCHAR(191) NOT NULL,
  post_key VARCHAR(191) NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'root',
  parent_id VARCHAR(36) NULL,
  body TEXT NOT NULL,
  media_count INT NOT NULL DEFAULT 0,
  publish_at DATETIME(3) NULL,
  visible_at DATETIME(3) NULL,
  expires_at DATETIME(3) NULL,
  published_at DATETIME(3) NULL,
  removed_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY sandbox_post_ws_id_uq (workspace_id, id),
  UNIQUE KEY sandbox_post_request_key_uq (channel_id, request_key),
  KEY sandbox_post_feed_idx (workspace_id, channel_id, published_at),
  KEY sandbox_post_part_idx (channel_id, part_key),
  KEY sandbox_post_post_key_idx (workspace_id, post_key),
  CONSTRAINT sandbox_post_kind_ck CHECK (kind IN ('root', 'reply', 'comment')),
  CONSTRAINT sandbox_post_media_count_ck CHECK (media_count >= 0),
  CONSTRAINT sandbox_post_published_ck CHECK (published_at IS NULL OR visible_at IS NOT NULL),
  CONSTRAINT sandbox_post_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT sandbox_post_channel_fk FOREIGN KEY (workspace_id, channel_id) REFERENCES channel (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT sandbox_post_parent_fk FOREIGN KEY (workspace_id, parent_id) REFERENCES sandbox_post (workspace_id, id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE sandbox_part (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  channel_id VARCHAR(36) NOT NULL,
  part_key VARCHAR(191) NOT NULL,
  post_key VARCHAR(191) NULL,
  requests INT NOT NULL DEFAULT 0,
  checks INT NOT NULL DEFAULT 0,
  waits INT NOT NULL DEFAULT 0,
  faults_used INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY sandbox_part_ws_id_uq (workspace_id, id),
  UNIQUE KEY sandbox_part_key_uq (channel_id, part_key),
  KEY sandbox_part_post_key_idx (workspace_id, post_key),
  CONSTRAINT sandbox_part_counts_ck CHECK (requests >= 0 AND checks >= 0 AND waits >= 0 AND faults_used >= 0),
  CONSTRAINT sandbox_part_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT sandbox_part_channel_fk FOREIGN KEY (workspace_id, channel_id) REFERENCES channel (workspace_id, id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
ALTER TABLE `user` ADD COLUMN `isAnonymous` TINYINT(1) NOT NULL DEFAULT 0;
-- statement
CREATE TABLE guest (
  email VARCHAR(255) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at DATETIME(3) NOT NULL,
  PRIMARY KEY (email),
  KEY guest_created_idx (created_at),
  KEY guest_expires_idx (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE OR REPLACE TRIGGER user_insert_guard AFTER INSERT ON `user` FOR EACH ROW
BEGIN
  DECLARE claimed VARCHAR(36) DEFAULT NULL;
  IF COALESCE(@cloudy_allow_additional_users, '') <> 'on' THEN
    IF NEW.`isAnonymous` <> 0 THEN
      IF NOT EXISTS (SELECT 1 FROM install_owner)
        OR NOT EXISTS (SELECT 1 FROM guest WHERE email = NEW.email AND expires_at > NOW(3)) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a guest needs an owner and a place in the demo';
      END IF;
    ELSE
      SELECT MIN(id) INTO claimed FROM invite
        WHERE claim_email = NEW.email AND used_at IS NULL AND revoked_at IS NULL
          AND expires_at > NOW(3) AND claimed_at > NOW(3) - INTERVAL 10 MINUTE
        FOR UPDATE;
      IF claimed IS NOT NULL THEN
        UPDATE invite SET used_at = NOW(3), used_by = NEW.id WHERE id = claimed;
      ELSE
        IF EXISTS (SELECT 1 FROM install_owner) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a new account needs an invite';
        END IF;
        INSERT INTO install_owner (slot, user_id) VALUES (1, NEW.id);
      END IF;
    END IF;
  END IF;
END
