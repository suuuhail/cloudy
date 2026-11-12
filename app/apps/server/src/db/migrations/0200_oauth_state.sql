-- 0200: OAuth authorization state for connect flows (platforms/youtube.md §2, first-run.md §8).
--
-- One row per started authorization ("Continue with Google"):
--   * stored server-side, bound to the Better Auth session that started it, expiring after 10 min;
--   * only the SHA-256 of the 128-bit `state` value is stored (the raw value lives in the browser
--     redirect only), so a database read does not yield a usable state;
--   * the PKCE code_verifier is sealed with the vault (same columns as `credential`, AAD
--     `oauth_state:<id>`);
--   * single use: the callback deletes the row it consumes (DELETE ... RETURNING).
-- Kysely type: OAuthStateTable in src/api/routes/connect.ts (via $extendTables, until db/types.ts
-- takes it over).

create table oauth_state (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  connector_id text not null check (connector_id ~ '^[a-z][a-z0-9_]*$'),
  state_hash text not null unique check (state_hash ~ '^[0-9a-f]{64}$'),
  session_id text not null references "session" (id) on delete cascade,
  user_id text not null references "user" (id) on delete cascade,
  app_credential_id uuid not null,
  reconnect_channel_id uuid,
  redirect_uri text not null,
  ciphertext bytea not null,
  nonce bytea not null check (length(nonce) = 12),
  wrapped_dek bytea not null,
  dek_nonce bytea not null check (length(dek_nonce) = 12),
  key_id text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, app_credential_id) references app_credential (workspace_id, id) on delete cascade,
  foreign key (workspace_id, reconnect_channel_id) references channel (workspace_id, id) on delete cascade
);
create index oauth_state_expires_idx on oauth_state (workspace_id, expires_at);

create trigger oauth_state_touch_updated_at before update on oauth_state for each row execute function cc_touch_updated_at();

alter table oauth_state enable row level security;
create policy oauth_state_tenant on oauth_state
  using (workspace_id = cc_current_workspace_id())
  with check (workspace_id = cc_current_workspace_id());

-- The engine never needs this table.
revoke all on oauth_state from cloudclipp_worker;
