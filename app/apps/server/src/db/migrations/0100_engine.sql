-- 0100: publishing-engine bookkeeping (engine.md §6, §10, §11.2, §12, §13.5).
--
-- engine_timer   one pending timer per (delivery, kind): reconcile reads (lookup +60 s / +5 min),
--                verify reads (+2 min / +24 h, or due + delay for native scheduling), pre-due checks
--                (T-24 h, T-1 h, T-30 min gate, blocked re-checks). Times use the engine clock.
--                `payload` carries non-secret progress (attempt id, absent reads, stage). The
--                dispatcher enqueues a job for each due timer and pushes `run_at` forward by a lease
--                in the same transaction, so a lost job simply fires again.
-- engine_job     one row while a prepare or commit job is outstanding for a delivery. The
--                dispatcher inserts it in the same transaction as the job; the job removes it when it
--                finishes. It gives the per-channel / per-workspace commit concurrency (engine.md §6)
--                and lets the sweeper re-enqueue a job that disappeared (`stale_at`, engine.md §13.5).
-- rate_usage     usage log for rolling rate windows (engine.md §11.2, e.g. 50 publishes per 24 h).
--
-- Tenant tables follow the CLAUDE.md rules: workspace_id, RLS, composite foreign keys.

create table engine_timer (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  delivery_id uuid not null,
  kind text not null check (kind in ('reconcile', 'verify', 'precheck')),
  run_at timestamptz not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  unique (delivery_id, kind),
  foreign key (workspace_id, delivery_id) references delivery (workspace_id, id) on delete cascade
);
create index engine_timer_run_at_idx on engine_timer (run_at);

create table engine_job (
  delivery_id uuid primary key,
  workspace_id uuid not null references workspace (id) on delete cascade,
  channel_id uuid not null,
  phase text not null check (phase in ('prepare', 'commit')),
  token uuid not null,
  enqueued_at timestamptz not null,
  stale_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, delivery_id),
  foreign key (workspace_id, delivery_id) references delivery (workspace_id, id) on delete cascade
);
create index engine_job_stale_idx on engine_job (stale_at);
create index engine_job_channel_idx on engine_job (channel_id, phase);
create index engine_job_workspace_idx on engine_job (workspace_id, phase);

create table rate_usage (
  id bigint generated always as identity primary key,
  scope_key text not null,
  at timestamptz not null,
  created_at timestamptz not null default now()
);
create index rate_usage_scope_at_idx on rate_usage (scope_key, at);

-- Engine lookups that the core schema does not index yet.
create index attempt_part_outcome_idx on attempt (part_id, outcome);
create index delivery_state_retry_idx on delivery (state, retry_at);
create index part_delivery_state_idx on part (delivery_id, state);

create trigger engine_timer_touch_updated_at before update on engine_timer for each row execute function cc_touch_updated_at();
create trigger engine_job_touch_updated_at before update on engine_job for each row execute function cc_touch_updated_at();

alter table engine_timer enable row level security;
create policy engine_timer_tenant on engine_timer
  using (workspace_id = cc_current_workspace_id())
  with check (workspace_id = cc_current_workspace_id());

alter table engine_job enable row level security;
create policy engine_job_tenant on engine_job
  using (workspace_id = cc_current_workspace_id())
  with check (workspace_id = cc_current_workspace_id());

-- The API may read job rows (in-flight checks) but only the engine writes them.
revoke insert, update, delete on engine_job from cloudclipp_app;
-- Rate usage is engine-owned, like rate_bucket.
revoke insert, update, delete on rate_usage from cloudclipp_app;
