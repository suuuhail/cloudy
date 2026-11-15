-- 0006 (MariaDB): invited users (ADR 0009, which replaces the single owner of ADR 0004). See 0001
-- for the conventions.
--
-- 1. invite: a one-time link the owner makes on the Users page. Only a sha256 of its code is kept.
--    A sign-up first claims an open invite for the email it is about to create (claimed_at,
--    claim_email); the trigger below then accepts the new user only with such a claim.
-- 2. user_status: a user the owner has disabled cannot sign in.
-- 3. password_reset_link: a one-time link the owner makes for a user while Cloudy sends no email.
-- 4. workspace.storage_limit_mb: the most media a workspace may keep (NULL: no limit, the owner's).
-- 5. platform_app: the owner's Google and LinkedIn apps belong to the install, not to a
--    workspace, because every user connects through them. They move out of app_credential (a
--    tenant table) with their sealed client secret copied as it is: the vault opens it with
--    AAD credential:<secret_id>, the id of the credential row it came from, so nothing is
--    decrypted here. channel.app_credential_id and oauth_state.app_credential_id keep their
--    names and values (the ids are kept, so the engine's rate buckets app:<id>:… carry on) and
--    point at platform_app from now on.
-- 6. user_insert_guard replaces user_first_only: the first user becomes the owner; every later
--    user needs a claimed invite. It is created before the old trigger is dropped, so there is
--    no moment without a guard (while both exist, the old one still refuses any second user).

CREATE TABLE invite (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  code_hash VARCHAR(64) NOT NULL,
  note VARCHAR(120) NULL,
  created_by VARCHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at DATETIME(3) NOT NULL,
  claimed_at DATETIME(3) NULL,
  claim_email VARCHAR(255) NULL,
  used_at DATETIME(3) NULL,
  used_by VARCHAR(36) NULL,
  revoked_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY invite_code_hash_uq (code_hash),
  UNIQUE KEY invite_used_by_uq (used_by),
  KEY invite_claim_email_idx (claim_email),
  CONSTRAINT invite_code_hash_ck CHECK (code_hash REGEXP '^[0-9a-f]{64}$'),
  CONSTRAINT invite_claim_ck CHECK ((claimed_at IS NULL) = (claim_email IS NULL)),
  CONSTRAINT invite_created_by_fk FOREIGN KEY (created_by) REFERENCES `user` (`id`) ON DELETE CASCADE,
  CONSTRAINT invite_used_by_fk FOREIGN KEY (used_by) REFERENCES `user` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE user_status (
  user_id VARCHAR(36) NOT NULL,
  disabled_at DATETIME(3) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id),
  CONSTRAINT user_status_user_fk FOREIGN KEY (user_id) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE password_reset_link (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  user_id VARCHAR(36) NOT NULL,
  code_hash VARCHAR(64) NOT NULL,
  created_by VARCHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at DATETIME(3) NOT NULL,
  used_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY password_reset_link_code_hash_uq (code_hash),
  KEY password_reset_link_user_idx (user_id),
  CONSTRAINT password_reset_link_code_hash_ck CHECK (code_hash REGEXP '^[0-9a-f]{64}$'),
  CONSTRAINT password_reset_link_user_fk FOREIGN KEY (user_id) REFERENCES `user` (`id`) ON DELETE CASCADE,
  CONSTRAINT password_reset_link_created_by_fk FOREIGN KEY (created_by) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
ALTER TABLE workspace ADD COLUMN storage_limit_mb INT NULL AFTER max_lateness_minutes;
-- statement
ALTER TABLE workspace ADD CONSTRAINT workspace_storage_limit_ck CHECK (storage_limit_mb IS NULL OR storage_limit_mb BETWEEN 0 AND 10000000);
-- statement
CREATE TABLE platform_app (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  platform VARCHAR(64) NOT NULL,
  client_id VARCHAR(512) NOT NULL,
  label VARCHAR(255) NULL,
  -- The client secret, sealed by the vault with AAD credential:<secret_id>. All six or none.
  secret_id VARCHAR(36) NULL,
  secret_ciphertext BLOB NULL,
  secret_nonce VARBINARY(12) NULL,
  secret_wrapped_dek VARBINARY(255) NULL,
  secret_dek_nonce VARBINARY(12) NULL,
  secret_key_id VARCHAR(64) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY platform_app_platform_uq (platform),
  CONSTRAINT platform_app_platform_ck CHECK (platform REGEXP '^[a-z][a-z0-9_]*$'),
  CONSTRAINT platform_app_secret_ck CHECK (
    (secret_id IS NULL AND secret_ciphertext IS NULL AND secret_nonce IS NULL AND secret_wrapped_dek IS NULL AND secret_dek_nonce IS NULL AND secret_key_id IS NULL)
    OR (secret_id IS NOT NULL AND secret_ciphertext IS NOT NULL AND OCTET_LENGTH(secret_nonce) = 12 AND secret_wrapped_dek IS NOT NULL AND OCTET_LENGTH(secret_dek_nonce) = 12 AND secret_key_id IS NOT NULL)
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
-- Until now one owner could exist, so every app_credential row is the owner's (one per platform).
INSERT INTO platform_app (id, platform, client_id, label, secret_id, secret_ciphertext, secret_nonce, secret_wrapped_dek, secret_dek_nonce, secret_key_id, created_at, updated_at)
SELECT a.id, a.platform, a.client_id, a.label, c.id, c.ciphertext, c.nonce, c.wrapped_dek, c.dek_nonce, c.key_id, a.created_at, a.updated_at
FROM app_credential a
LEFT JOIN credential c ON c.workspace_id = a.workspace_id AND c.id = a.secret_credential_id
ON DUPLICATE KEY UPDATE id = platform_app.id;
-- statement
ALTER TABLE channel DROP FOREIGN KEY channel_app_credential_fk;
-- statement
ALTER TABLE channel ADD CONSTRAINT channel_platform_app_fk FOREIGN KEY (app_credential_id) REFERENCES platform_app (id) ON DELETE RESTRICT;
-- statement
ALTER TABLE oauth_state DROP FOREIGN KEY oauth_state_app_credential_fk;
-- statement
ALTER TABLE oauth_state ADD CONSTRAINT oauth_state_platform_app_fk FOREIGN KEY (app_credential_id) REFERENCES platform_app (id) ON DELETE CASCADE;
-- statement
DROP TABLE app_credential;
-- statement
-- repeatable: deletes the app secrets that were copied into platform_app; a second run finds none
DELETE FROM credential WHERE owner_kind = 'app';
-- statement

-- The rule for new users (ADR 0009 §1). The API checks an invite first, and the sign-up's own
-- hook claims it for the email it is about to create; this is the backstop that holds whatever
-- the timing. The locking read sees the newest claim and keeps a second sign-up off the same
-- invite until this one ends. Tests that need more users set @cloudy_allow_additional_users = 'on'
-- on their own connection, as before.
CREATE TRIGGER user_insert_guard AFTER INSERT ON `user` FOR EACH ROW
BEGIN
  DECLARE claimed VARCHAR(36) DEFAULT NULL;
  IF COALESCE(@cloudy_allow_additional_users, '') <> 'on' THEN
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
END
-- statement
DROP TRIGGER IF EXISTS user_first_only;
