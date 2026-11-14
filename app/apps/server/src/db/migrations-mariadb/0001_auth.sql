-- 0001 (MariaDB): sign-in tables, and the rule that an install has one owner.
--
-- Cloudy on Hostinger runs on MariaDB 11.8 (ADR 0003, docs/hosting-facts.md). Conventions for every
-- file in this folder:
--
--   * ids are VARCHAR(36). A stored generated column cannot be built from a CHAR column (error
--     1901), and the ledger rules in 0002 depend on such columns.
--   * every instant is DATETIME(3) holding UTC. The connection sets its time zone to +00:00.
--   * updated_at maintains itself (ON UPDATE CURRENT_TIMESTAMP(3)).
--   * tables use utf8mb4_bin, so text compares exactly, byte for byte, as it did on Postgres. A
--     case-insensitive collation would treat two different platform account ids as the same one.
--   * there is no row-level security in MariaDB. Tenancy is the workspace_id filter in every query
--     plus composite (workspace_id, id) foreign keys, which stop a row pointing into another
--     workspace.
--   * statements are separated by a line holding only `-- statement`, because a trigger body
--     contains semicolons of its own.

-- The four tables below follow Better Auth's own layout (camelCase column names).
CREATE TABLE `user` (
  `id` VARCHAR(36) NOT NULL,
  `name` VARCHAR(255) NOT NULL,
  `email` VARCHAR(255) NOT NULL,
  `emailVerified` TINYINT(1) NOT NULL,
  `image` TEXT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `user_email_uq` (`email`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE `session` (
  `id` VARCHAR(36) NOT NULL,
  `expiresAt` DATETIME(3) NOT NULL,
  `token` VARCHAR(255) NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  `ipAddress` VARCHAR(255) NULL,
  `userAgent` TEXT NULL,
  `userId` VARCHAR(36) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `session_token_uq` (`token`),
  KEY `session_userId_idx` (`userId`),
  CONSTRAINT `session_user_fk` FOREIGN KEY (`userId`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE `account` (
  `id` VARCHAR(36) NOT NULL,
  `accountId` VARCHAR(255) NOT NULL,
  `providerId` VARCHAR(255) NOT NULL,
  `userId` VARCHAR(36) NOT NULL,
  `accessToken` TEXT NULL,
  `refreshToken` TEXT NULL,
  `idToken` TEXT NULL,
  `accessTokenExpiresAt` DATETIME(3) NULL,
  `refreshTokenExpiresAt` DATETIME(3) NULL,
  `scope` TEXT NULL,
  `password` TEXT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `account_userId_idx` (`userId`),
  CONSTRAINT `account_user_fk` FOREIGN KEY (`userId`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE `verification` (
  `id` VARCHAR(36) NOT NULL,
  `identifier` VARCHAR(255) NOT NULL,
  `value` TEXT NOT NULL,
  `expiresAt` DATETIME(3) NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  KEY `verification_identifier_idx` (`identifier`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement

-- One owner per install (ADR 0004). The API refuses a second sign-up first; this is the backstop
-- that holds even when two sign-ups race. The table can hold exactly one row (slot 1), and every
-- new user must take it, so the second insert fails on the primary key whatever the timing.
-- Tests that need more users set @cloudy_allow_additional_users = 'on' on their own connection.
CREATE TABLE install_owner (
  slot TINYINT NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (slot),
  CONSTRAINT install_owner_one_slot CHECK (slot = 1),
  CONSTRAINT install_owner_user_fk FOREIGN KEY (user_id) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TRIGGER user_first_only AFTER INSERT ON `user` FOR EACH ROW
BEGIN
  IF COALESCE(@cloudy_allow_additional_users, '') <> 'on' THEN
    IF EXISTS (SELECT 1 FROM install_owner) THEN
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'this install already has an owner';
    END IF;
    INSERT INTO install_owner (slot, user_id) VALUES (1, NEW.id);
  END IF;
END
