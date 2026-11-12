-- 0003: M1 core schema (first-run.md §6, engine.md §8 invariants).
--
-- Tenancy: every tenant table has workspace_id, row-level security with the policy
-- "workspace_id = current workspace", and composite (workspace_id, id) foreign keys, so a row can
-- never reference another tenant's row. withWorkspace() sets the current workspace per transaction:
--   select set_config('app.workspace_id', '<uuid>', true)
-- The policies read it through cc_current_workspace_id(), which is NULL (not an error) when unset,
-- so an unscoped query on the app role simply sees nothing.
--
-- Later migrations use reserved number ranges (see db/migrations/README.md):
--   0004-0099 foundation, 0100-0199 engine, 0200-0299 connectors, 0300-0399 media.

-- ------------------------------------------------------------------------------------------------
-- Helper functions
-- ------------------------------------------------------------------------------------------------

create function cc_current_workspace_id() returns uuid
  language sql stable parallel safe
  as $$ select nullif(current_setting('app.workspace_id', true), '')::uuid $$;

create function cc_current_user_id() returns text
  language sql stable parallel safe
  as $$ select nullif(current_setting('app.user_id', true), '') $$;

create function cc_touch_updated_at() returns trigger
  language plpgsql
  as $$
begin
  new.updated_at := now();
  return new;
end
$$;

-- ------------------------------------------------------------------------------------------------
-- Workspace and membership
-- ------------------------------------------------------------------------------------------------

create table workspace (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 80),
  timezone text not null default 'UTC',
  max_lateness_minutes integer not null default 60 check (max_lateness_minutes between 1 and 1440),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table member (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  user_id text not null references "user" (id) on delete cascade,
  role text not null default 'owner' check (role in ('owner')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, user_id)
);
create index member_user_idx on member (user_id);

-- ------------------------------------------------------------------------------------------------
-- Credentials (vault records), owner apps and channels
-- ------------------------------------------------------------------------------------------------

-- ciphertext and wrapped_dek each end with their 16-byte AES-GCM tag (see src/vault).
create table credential (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  owner_kind text not null check (owner_kind in ('channel', 'app')),
  owner_id uuid,
  kind text not null check (kind in ('oauth', 'token', 'client_secret')),
  ciphertext bytea not null,
  nonce bytea not null check (length(nonce) = 12),
  wrapped_dek bytea not null,
  dek_nonce bytea not null check (length(dek_nonce) = 12),
  key_id text not null,
  expires_at timestamptz,
  refresh_after timestamptz,
  version integer not null default 1 check (version >= 1),
  last_refresh_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id)
);
create index credential_refresh_after_idx on credential (refresh_after) where refresh_after is not null;
create index credential_owner_idx on credential (workspace_id, owner_kind, owner_id);

create table app_credential (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  platform text not null check (platform ~ '^[a-z][a-z0-9_]*$'),
  mode text not null default 'byo' check (mode in ('byo')),
  client_id text not null,
  secret_credential_id uuid,
  label text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, platform),
  foreign key (workspace_id, secret_credential_id) references credential (workspace_id, id) on delete restrict
);

create table channel (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  connector_id text not null check (connector_id ~ '^[a-z][a-z0-9_]*$'),
  connector_version text not null default '1',
  external_id text not null,
  display_name text not null,
  handle text,
  avatar_url text,
  app_credential_id uuid,
  credential_id uuid,
  health text not null default 'healthy' check (health in ('healthy', 'expiring', 'degraded', 'needs_reconnect', 'revoked')),
  health_reason text,
  capabilities jsonb not null default '{}'::jsonb,
  settings jsonb not null default '{}'::jsonb,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, app_credential_id) references app_credential (workspace_id, id) on delete restrict,
  foreign key (workspace_id, credential_id) references credential (workspace_id, id) on delete restrict
);
create unique index channel_external_live_uq on channel (workspace_id, connector_id, external_id) where deleted_at is null;

-- ------------------------------------------------------------------------------------------------
-- Content: pieces and per-channel variants
-- ------------------------------------------------------------------------------------------------

create table piece (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  title text,
  base_doc jsonb not null default '{}'::jsonb,
  base_text text not null default '',
  content_version integer not null default 1 check (content_version >= 1),
  author_id text references "user" (id) on delete set null,
  source text not null default 'web' check (source in ('web', 'api', 'sandbox_test')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id)
);

create table variant (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  piece_id uuid not null,
  channel_id uuid not null,
  overrides jsonb not null default '{}'::jsonb,
  settings jsonb not null default '{}'::jsonb,
  settings_schema_version integer not null default 1,
  validation jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  unique (piece_id, channel_id),
  foreign key (workspace_id, piece_id) references piece (workspace_id, id) on delete cascade,
  foreign key (workspace_id, channel_id) references channel (workspace_id, id) on delete restrict
);

-- ------------------------------------------------------------------------------------------------
-- Deliveries, state changes, parts and the attempt ledger
-- ------------------------------------------------------------------------------------------------

create table delivery (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  piece_id uuid not null,
  channel_id uuid not null,
  occurrence_at timestamptz not null,
  prepare_at timestamptz not null,
  due_at timestamptz not null,
  max_lateness_minutes integer not null default 60 check (max_lateness_minutes between 0 and 1440),
  state text not null default 'draft' check (state in (
    'draft', 'awaiting_approval', 'changes_requested', 'scheduled', 'preparing', 'ready', 'blocked',
    'publishing', 'retry_wait', 'paused', 'needs_review', 'partially_published',
    'published', 'failed', 'missed', 'cancelled')),
  state_reason text,
  retry_at timestamptz,
  platform_scheduled boolean not null default false,
  verification text not null default 'pending' check (verification in ('pending', 'verified', 'vanished', 'unverifiable')),
  content_version integer not null default 1 check (content_version >= 1),
  version integer not null default 1 check (version >= 1),
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  -- one piece x one channel x one occurrence (engine.md §2)
  unique (piece_id, channel_id, occurrence_at),
  check (prepare_at <= due_at),
  -- deliveries keep their ledger: a piece with deliveries cannot be deleted
  foreign key (workspace_id, piece_id) references piece (workspace_id, id) on delete restrict,
  foreign key (workspace_id, channel_id) references channel (workspace_id, id) on delete restrict
);
create index delivery_state_due_idx on delivery (state, due_at);
create index delivery_state_prepare_idx on delivery (state, prepare_at);
create index delivery_workspace_due_idx on delivery (workspace_id, due_at);
create index delivery_retry_idx on delivery (retry_at) where state = 'retry_wait';
create index delivery_channel_due_idx on delivery (workspace_id, channel_id, due_at);
create index delivery_piece_idx on delivery (workspace_id, piece_id);

create table delivery_state_change (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  delivery_id uuid not null,
  from_state text check (from_state in (
    'draft', 'awaiting_approval', 'changes_requested', 'scheduled', 'preparing', 'ready', 'blocked',
    'publishing', 'retry_wait', 'paused', 'needs_review', 'partially_published',
    'published', 'failed', 'missed', 'cancelled')),
  to_state text not null check (to_state in (
    'draft', 'awaiting_approval', 'changes_requested', 'scheduled', 'preparing', 'ready', 'blocked',
    'publishing', 'retry_wait', 'paused', 'needs_review', 'partially_published',
    'published', 'failed', 'missed', 'cancelled')),
  reason text,
  actor text not null check (actor in ('user', 'engine', 'sweeper')),
  at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, delivery_id) references delivery (workspace_id, id) on delete cascade
);
create index delivery_state_change_delivery_idx on delivery_state_change (delivery_id, at);

create table part (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  delivery_id uuid not null,
  seq integer not null check (seq >= 1),
  kind text not null default 'root' check (kind in ('root', 'reply', 'comment')),
  delay_after_prev_seconds integer not null default 0 check (delay_after_prev_seconds >= 0),
  prepared_ref jsonb,
  prepared_expires_at timestamptz,
  platform_id text,
  permalink text,
  accepted_at timestamptz,
  state text not null default 'pending' check (state in ('pending', 'live', 'failed', 'skipped')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  unique (delivery_id, seq),
  foreign key (workspace_id, delivery_id) references delivery (workspace_id, id) on delete cascade
);

create table attempt (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  part_id uuid not null,
  attempt_no integer not null check (attempt_no >= 1),
  idem_key text not null,
  outcome text not null default 'dispatching' check (outcome in (
    'dispatching', 'not_sent', 'rejected', 'accepted', 'unknown', 'reconciled_found', 'reconciled_absent')),
  error_kind text check (error_kind in (
    'auth_expired', 'auth_revoked', 'permission_missing', 'rate_limited', 'quota_exhausted', 'validation',
    'media_rejected', 'policy_blocked', 'transient', 'platform_down', 'outcome_unknown')),
  platform_code text,
  message text,
  response_excerpt text check (response_excerpt is null or octet_length(response_excerpt) <= 2048),
  dispatched_at timestamptz not null default now(),
  deadline_at timestamptz not null,
  resolved_at timestamptz,
  platform_id text,
  permalink text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  unique (part_id, attempt_no),
  check (deadline_at >= dispatched_at),
  -- I6: accepted requires a platform post id
  check (outcome <> 'accepted' or (platform_id is not null and platform_id <> '')),
  -- the ledger is never deleted through its part
  foreign key (workspace_id, part_id) references part (workspace_id, id) on delete restrict
);
-- I2: at most one open attempt per part
create unique index attempt_one_open_per_part_uq on attempt (part_id) where outcome in ('dispatching', 'unknown');
-- I3: at most one successful attempt per part
create unique index attempt_one_success_per_part_uq on attempt (part_id) where outcome in ('accepted', 'reconciled_found');
-- sweeper: stale dispatching attempts (engine.md §13.5)
create index attempt_dispatching_deadline_idx on attempt (deadline_at) where outcome = 'dispatching';
create index attempt_unknown_idx on attempt (dispatched_at) where outcome = 'unknown';

-- Ledger guard (engine.md §8): I1 (new attempts start as dispatching), I4 (never commit a part that
-- already succeeded), immutable identity, and only these outcome changes:
--   dispatching -> not_sent | rejected | accepted | unknown
--   unknown     -> reconciled_found | reconciled_absent
-- A platform id, once recorded, never changes (I10). A missing permalink may be filled later.
create function cc_attempt_guard() returns trigger
  language plpgsql
  as $$
begin
  if tg_op = 'INSERT' then
    if new.outcome <> 'dispatching' then
      raise exception 'attempt ledger: a new attempt must start as dispatching (I1), got %', new.outcome
        using errcode = 'P0001';
    end if;
    if exists (select 1 from attempt a where a.part_id = new.part_id and a.outcome in ('accepted', 'reconciled_found')) then
      raise exception 'attempt ledger: part % already has a successful attempt (I4)', new.part_id
        using errcode = 'P0001';
    end if;
    return new;
  end if;

  if new.workspace_id <> old.workspace_id or new.part_id <> old.part_id or new.attempt_no <> old.attempt_no
     or new.idem_key <> old.idem_key or new.dispatched_at <> old.dispatched_at then
    raise exception 'attempt ledger: identity columns are immutable' using errcode = 'P0001';
  end if;
  if new.outcome <> old.outcome and not (
       (old.outcome = 'dispatching' and new.outcome in ('not_sent', 'rejected', 'accepted', 'unknown'))
    or (old.outcome = 'unknown' and new.outcome in ('reconciled_found', 'reconciled_absent'))
  ) then
    raise exception 'attempt ledger: outcome % -> % is not allowed', old.outcome, new.outcome using errcode = 'P0001';
  end if;
  if old.platform_id is not null and new.platform_id is distinct from old.platform_id then
    raise exception 'attempt ledger: platform_id is immutable once recorded (I10)' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger attempt_guard before insert or update on attempt for each row execute function cc_attempt_guard();

-- ------------------------------------------------------------------------------------------------
-- Rate buckets (engine-owned, not tenant-scoped)
-- ------------------------------------------------------------------------------------------------

create table rate_bucket (
  id uuid primary key default gen_random_uuid(),
  scope_key text not null unique,
  capacity integer not null check (capacity >= 0),
  tokens numeric not null,
  refill_per_second numeric not null default 0,
  window_kind text not null check (window_kind in ('bucket', 'rolling', 'calendar')),
  window_seconds integer check (window_seconds is null or window_seconds > 0),
  window_start timestamptz,
  used integer not null default 0 check (used >= 0),
  blocked_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ------------------------------------------------------------------------------------------------
-- Media
-- ------------------------------------------------------------------------------------------------

create table asset (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  storage_key text not null,
  original_name text,
  mime text not null,
  bytes bigint not null check (bytes >= 0),
  -- known once the upload has been streamed and hashed
  sha256 text check (sha256 is null or sha256 ~ '^[0-9a-f]{64}$'),
  kind text not null check (kind in ('image', 'video')),
  probe jsonb,
  status text not null default 'uploading' check (status in ('uploading', 'ready', 'failed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, sha256),
  check (status = 'uploading' or sha256 is not null)
);

create table rendition (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  asset_id uuid not null,
  profile text not null,
  storage_key text,
  mime text,
  bytes bigint check (bytes is null or bytes >= 0),
  probe jsonb,
  status text not null default 'pending' check (status in ('pending', 'processing', 'ready', 'failed')),
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  unique (asset_id, profile),
  check (status <> 'ready' or storage_key is not null),
  foreign key (workspace_id, asset_id) references asset (workspace_id, id) on delete cascade
);

create table piece_asset (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  piece_id uuid not null,
  asset_id uuid not null,
  position integer not null check (position >= 0),
  alt_text text,
  cover_ms integer check (cover_ms is null or cover_ms >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  constraint piece_asset_position_uq unique (piece_id, position) deferrable initially deferred,
  foreign key (workspace_id, piece_id) references piece (workspace_id, id) on delete cascade,
  foreign key (workspace_id, asset_id) references asset (workspace_id, id) on delete restrict
);
create index piece_asset_asset_idx on piece_asset (workspace_id, asset_id);

create table part_asset (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  part_id uuid not null,
  asset_id uuid not null,
  rendition_id uuid,
  position integer not null check (position >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  constraint part_asset_position_uq unique (part_id, position) deferrable initially deferred,
  foreign key (workspace_id, part_id) references part (workspace_id, id) on delete cascade,
  foreign key (workspace_id, asset_id) references asset (workspace_id, id) on delete restrict,
  foreign key (workspace_id, rendition_id) references rendition (workspace_id, id) on delete restrict
);
create index part_asset_asset_idx on part_asset (workspace_id, asset_id);

-- ------------------------------------------------------------------------------------------------
-- Events (transactional outbox) and notifications
-- ------------------------------------------------------------------------------------------------

create table event (
  id uuid primary key default gen_random_uuid(),
  -- strictly increasing order for the outbox worker / projector
  seq bigint generated always as identity unique,
  workspace_id uuid not null default cc_current_workspace_id() references workspace (id) on delete cascade,
  type text not null check (type ~ '^[a-z_]+\.[a-z_]+$'),
  subject_kind text not null,
  subject_id uuid,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id)
);
create index event_workspace_seq_idx on event (workspace_id, seq);
create index event_subject_idx on event (workspace_id, subject_kind, subject_id);

create table notification (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  event_id uuid not null,
  user_id text not null references "user" (id) on delete cascade,
  title text not null,
  body text not null default '',
  level text not null default 'info' check (level in ('info', 'warning', 'error', 'success')),
  read_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  -- projecting an event twice never duplicates a notification
  unique (event_id, user_id),
  foreign key (workspace_id, event_id) references event (workspace_id, id) on delete cascade
);
create index notification_user_created_idx on notification (workspace_id, user_id, created_at desc);
create index notification_unread_idx on notification (workspace_id, user_id) where read_at is null;

-- Consumer positions over event.seq (projector, later webhooks/email). Engine-owned.
create table outbox_cursor (
  name text primary key,
  last_seq bigint not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ------------------------------------------------------------------------------------------------
-- M1 single-owner rule (first-run.md §11): signup only while "user" is empty. The API refuses with
-- 403 first; this trigger is the race-proof backstop. Tests that need more users set
-- `cloudclipp.allow_additional_users = on` for their session (see test/helpers).
-- ------------------------------------------------------------------------------------------------

create function cc_first_user_only() returns trigger
  language plpgsql
  as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('cloudclipp:first-user', 0));
  if coalesce(current_setting('cloudclipp.allow_additional_users', true), '') <> 'on'
     and exists (select 1 from "user") then
    raise exception 'this install already has an owner' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger user_first_only before insert on "user" for each row execute function cc_first_user_only();

-- ------------------------------------------------------------------------------------------------
-- updated_at maintenance
-- ------------------------------------------------------------------------------------------------

do $$
declare
  t text;
begin
  foreach t in array array[
    'workspace', 'member', 'credential', 'app_credential', 'channel', 'piece', 'variant', 'delivery',
    'delivery_state_change', 'part', 'attempt', 'rate_bucket', 'asset', 'rendition', 'piece_asset',
    'part_asset', 'event', 'notification', 'outbox_cursor'
  ] loop
    execute format('create trigger %I before update on %I for each row execute function cc_touch_updated_at()', t || '_touch_updated_at', t);
  end loop;
end
$$;

-- ------------------------------------------------------------------------------------------------
-- Row-level security
-- ------------------------------------------------------------------------------------------------

alter table workspace enable row level security;
-- visible to its members (the session middleware resolves the workspace by user id) and inside withWorkspace()
create policy workspace_access on workspace
  using (
    id = cc_current_workspace_id()
    or exists (select 1 from member m where m.workspace_id = workspace.id and m.user_id = cc_current_user_id())
  )
  with check (id = cc_current_workspace_id());

alter table member enable row level security;
create policy member_access on member
  using (workspace_id = cc_current_workspace_id() or user_id = cc_current_user_id())
  with check (workspace_id = cc_current_workspace_id());

do $$
declare
  t text;
begin
  foreach t in array array[
    'credential', 'app_credential', 'channel', 'piece', 'variant', 'delivery', 'delivery_state_change',
    'part', 'attempt', 'asset', 'rendition', 'piece_asset', 'part_asset', 'event', 'notification'
  ] loop
    execute format('alter table %I enable row level security', t);
    execute format(
      'create policy %I on %I using (workspace_id = cc_current_workspace_id()) with check (workspace_id = cc_current_workspace_id())',
      t || '_tenant', t);
  end loop;
end
$$;

-- ------------------------------------------------------------------------------------------------
-- Privileges beyond the 0001 defaults
-- ------------------------------------------------------------------------------------------------

-- append-only: the outbox and the state-change log
revoke update, delete on event from cloudclipp_app, cloudclipp_worker;
revoke update, delete on delivery_state_change from cloudclipp_app, cloudclipp_worker;
-- the attempt ledger is never deleted
revoke delete on attempt from cloudclipp_app, cloudclipp_worker;
-- engine-owned tables: the app role may read buckets (quota forecast) but not change them
revoke insert, update, delete on rate_bucket from cloudclipp_app;
revoke insert, update, delete on outbox_cursor from cloudclipp_app;
