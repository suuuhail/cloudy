-- 0004: least privilege for the runtime roles (first-run.md §5, §11; engine.md I9).
--
-- 1. The single-owner backstop (cc_first_user_only) honours its test escape hatch
--    `cloudclipp.allow_additional_users = on` only for the role that owns the "user" table (the
--    migration owner, or a superuser). Any role can set a custom GUC, so the runtime roles must not
--    be able to disarm the race-proof backstop.
-- 2. The engine role never needs Better Auth's tables (password hashes, session tokens).
--    Foreign keys that point at "user" (member, notification) are checked with the table owner's
--    rights, so the worker can still insert notifications.
-- 3. Two narrow SECURITY DEFINER functions let request handlers (app role, RLS) answer the only
--    cross-workspace questions they have, without the BYPASSRLS worker role or the owner role:
--      cc_unclaimed_due_count(grace)    deep health: deliveries due and unclaimed (engine.md §13.6),
--                                       with the dispatcher's own claim predicates
--      cc_storage_key_referenced(key)   media deletion: is a shared original file still used by an
--                                       asset in any workspace (identical uploads share one file)

create or replace function cc_first_user_only() returns trigger
  language plpgsql
  as $$
declare
  table_owner oid;
begin
  perform pg_advisory_xact_lock(hashtextextended('cloudclipp:first-user', 0));
  if exists (select 1 from "user") then
    select c.relowner into table_owner from pg_class c where c.oid = '"user"'::regclass;
    if coalesce(current_setting('cloudclipp.allow_additional_users', true), '') = 'on'
       and pg_has_role(current_user, table_owner, 'MEMBER') then
      return new; -- tests running as the owner role
    end if;
    raise exception 'this install already has an owner' using errcode = 'P0001';
  end if;
  return new;
end
$$;

revoke all on "user", "session", account, verification from cloudclipp_worker;

create function cc_unclaimed_due_count(grace interval) returns integer
  language sql
  stable
  security definer
  set search_path = public, pg_temp
  as $$
    select count(*)::int from delivery
    where (state = 'ready' and not platform_scheduled and due_at < now() - grace)
       or (state = 'scheduled' and prepare_at < now() - grace and (retry_at is null or retry_at < now() - grace))
       or (state = 'retry_wait' and retry_at < now() - grace)
  $$;
revoke all on function cc_unclaimed_due_count(interval) from public;
grant execute on function cc_unclaimed_due_count(interval) to cloudclipp_app, cloudclipp_worker;

create function cc_storage_key_referenced(key text) returns boolean
  language sql
  stable
  security definer
  set search_path = public, pg_temp
  as $$
    select exists (select 1 from asset where storage_key = key)
        or exists (select 1 from rendition where storage_key = key)
  $$;
revoke all on function cc_storage_key_referenced(text) from public;
grant execute on function cc_storage_key_referenced(text) to cloudclipp_app, cloudclipp_worker;
