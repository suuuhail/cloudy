-- 0400: campaigns (docs/spec/campaigns.md).
--
-- A campaign is a name the owner puts on a piece, so reports and tools can tell which campaign a
-- post belonged to. It is a label only: the engine never reads it, and it is never sent to a
-- platform. The owner adds and removes names by hand.
--
-- name_key is the lower-cased name, written by the application (shared campaignNameKey()), so
-- "Spring Sale" and "spring sale" are one campaign. Removing a campaign that pieces still use only
-- sets archived_at: it leaves the selector, and the pieces keep their label.

create table campaign (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  name_key text not null check (char_length(name_key) between 1 and 80),
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, name_key)
);

create trigger campaign_touch_updated_at before update on campaign for each row execute function cc_touch_updated_at();

alter table campaign enable row level security;
create policy campaign_tenant on campaign
  using (workspace_id = cc_current_workspace_id())
  with check (workspace_id = cc_current_workspace_id());

-- The engine role reads pieces but has no reason to change the owner's list.
revoke insert, update, delete on campaign from cloudclipp_worker;

-- Nullable: "None" is the default. The composite key keeps a piece from pointing at another
-- workspace's campaign.
alter table piece add column campaign_id uuid;
alter table piece add constraint piece_campaign_fk foreign key (workspace_id, campaign_id) references campaign (workspace_id, id);
create index piece_campaign_idx on piece (workspace_id, campaign_id) where campaign_id is not null;
