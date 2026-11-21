-- 0008 (MariaDB): API keys and the guard against duplicate posts (ADR 0011). See 0001 for the
-- conventions.
--
-- Numbered 0008, not 0007: 0007 is kept free for the parked clip-submissions change (ADR 0010),
-- which was never deployed. Migrations may skip a number; they may never share one.
--
-- 1. api_key: a key a user makes for a program on their PC. Only a sha256 of it is kept, with
--    its first characters to tell keys apart. `scopes` lists what it may do.
-- 2. piece_client_ref: a program's own name for a post (`clientRef`). The same name twice in a
--    workspace gives back the first post, never a second one: the unique key below decides
--    between two requests that race. body_hash is a sha256 of the request it was made from, so
--    the same name with a different post is refused.
--
-- Nothing here is read by the engine, and nothing changes what is published or when.

CREATE TABLE api_key (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  name VARCHAR(80) NOT NULL,
  key_hash VARCHAR(64) NOT NULL,
  prefix VARCHAR(16) NOT NULL,
  scopes VARCHAR(64) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at DATETIME(3) NULL,
  last_used_at DATETIME(3) NULL,
  revoked_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY api_key_ws_id_uq (workspace_id, id),
  UNIQUE KEY api_key_hash_uq (key_hash),
  KEY api_key_user_idx (user_id),
  CONSTRAINT api_key_hash_ck CHECK (key_hash REGEXP '^[0-9a-f]{64}$'),
  CONSTRAINT api_key_name_ck CHECK (CHAR_LENGTH(name) BETWEEN 1 AND 80),
  CONSTRAINT api_key_scopes_ck CHECK (scopes REGEXP '^(read|media|drafts|schedule)(,(read|media|drafts|schedule)){0,3}$'),
  CONSTRAINT api_key_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT api_key_user_fk FOREIGN KEY (user_id) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
-- statement
CREATE TABLE piece_client_ref (
  id VARCHAR(36) NOT NULL DEFAULT (UUID_v4()),
  workspace_id VARCHAR(36) NOT NULL,
  client_ref VARCHAR(200) NOT NULL,
  piece_id VARCHAR(36) NOT NULL,
  body_hash VARCHAR(64) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY piece_client_ref_ws_id_uq (workspace_id, id),
  UNIQUE KEY piece_client_ref_ws_ref_uq (workspace_id, client_ref),
  UNIQUE KEY piece_client_ref_ws_piece_uq (workspace_id, piece_id),
  CONSTRAINT piece_client_ref_ref_ck CHECK (CHAR_LENGTH(client_ref) BETWEEN 1 AND 200),
  CONSTRAINT piece_client_ref_body_hash_ck CHECK (body_hash REGEXP '^[0-9a-f]{64}$'),
  CONSTRAINT piece_client_ref_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspace (id) ON DELETE CASCADE,
  CONSTRAINT piece_client_ref_piece_fk FOREIGN KEY (workspace_id, piece_id) REFERENCES piece (workspace_id, id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
