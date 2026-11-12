-- 0001: roles, grants and extensions (first-run.md §5).
--
-- Roles are cluster-wide, so this migration is idempotent and safe to run concurrently in several
-- databases of the same cluster (the dev database and parallel temporary test databases): roles are
-- created only when missing and altered only when their attributes are wrong. Passwords are the dev
-- defaults from first-run.md §4; production installs change them outside migrations.
--
-- Runtime role (cloudclipp_app): subject to RLS. Engine role (cloudclipp_worker): bypasses RLS and
-- always filters by ids it owns.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'cloudclipp_app') then
    begin
      create role cloudclipp_app login password 'cloudclipp' nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
    exception when duplicate_object or unique_violation then
      null; -- created concurrently by another database's migration
    end;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'cloudclipp_worker') then
    begin
      create role cloudclipp_worker login password 'cloudclipp' nosuperuser nocreatedb nocreaterole noinherit bypassrls;
    exception when duplicate_object or unique_violation then
      null;
    end;
  end if;
  if exists (select 1 from pg_roles where rolname = 'cloudclipp_app'
             and (rolsuper or rolcreatedb or rolcreaterole or rolinherit or rolbypassrls or not rolcanlogin)) then
    alter role cloudclipp_app login nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
  end if;
  if exists (select 1 from pg_roles where rolname = 'cloudclipp_worker'
             and (rolsuper or rolcreatedb or rolcreaterole or rolinherit or not rolbypassrls or not rolcanlogin)) then
    alter role cloudclipp_worker login nosuperuser nocreatedb nocreaterole noinherit bypassrls;
  end if;
end
$$;

-- Only for gen_random_uuid(); never for encryption (keys would travel inside SQL).
create extension if not exists pgcrypto;

do $$
begin
  execute format('grant connect, temporary on database %I to cloudclipp_app, cloudclipp_worker', current_database());
  -- pg-boss runs `create schema if not exists pgboss` as the worker role, which needs CREATE on the database.
  execute format('grant create on database %I to cloudclipp_worker', current_database());
end
$$;

revoke create on schema public from public;
grant usage on schema public to cloudclipp_app, cloudclipp_worker;

-- pg-boss keeps its tables in its own schema, owned by the worker role (first-run.md §5).
create schema if not exists pgboss authorization cloudclipp_worker;

-- Every table, sequence and function the owner creates in public from now on is usable by both
-- runtime roles. Later migrations tighten individual tables (append-only ledgers, engine-owned tables).
alter default privileges in schema public grant select, insert, update, delete on tables to cloudclipp_app, cloudclipp_worker;
alter default privileges in schema public grant usage, select on sequences to cloudclipp_app, cloudclipp_worker;
alter default privileges in schema public grant execute on functions to cloudclipp_app, cloudclipp_worker;

-- The migration ledger is created by the runner before 0001; boot checks read it with the runtime roles.
grant select on schema_migrations to cloudclipp_app, cloudclipp_worker;
