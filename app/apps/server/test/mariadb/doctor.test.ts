/**
 * The doctor's database checks on MariaDB (src/cli/doctor.ts): server version, migrations current
 * and not half applied, the session settings the pool promises, the guard triggers, and the keys
 * that hold tenancy together. The checks about roles and row-level security are gone with
 * Postgres; with one database user that can drop anything, these checks are what stands in for
 * them, so each is proven to fail, by name, when the thing it guards is missing or was changed:
 * a trigger of the right name that does nothing, a dropped or re-pointed foreign key, a tenant
 * table that lost its (workspace_id, id) key while another key still starts with workspace_id.
 */
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import type { DoctorCheck } from '@cloudclipp/shared';
import { GUARD_TRIGGERS, mariadbVersion, REQUIRED_TRIGGERS, runDoctor, triggerBodyHash } from '../../src/cli/doctor';
import { parseConfig } from '../../src/config/index';
import { createKysely } from '../../src/db/pool';
import { SCHEMA_FOREIGN_KEYS, TENANT_TABLES, TENANT_WORKSPACE_KEYS } from '../../src/db/types';
import { createTestDatabase, useTestDatabase } from '../helpers/db';

const tdb = useTestDatabase();

const configFor = (url: string) =>
  parseConfig({ DATABASE_URL: url, CLOUDCLIPP_KEK: randomBytes(32).toString('base64'), AUTH_SECRET: randomBytes(48).toString('base64url'), LOG_LEVEL: 'silent' });

const DATABASE_CHECKS = ['db', 'migrations', 'db_session', 'db_guards', 'db_tenancy'];

function byId(checks: DoctorCheck[]): Record<string, DoctorCheck> {
  return Object.fromEntries(checks.map((c) => [c.id, c]));
}

describe('doctor: database checks', () => {
  it('pass on a freshly migrated database, through the handle the app uses', async () => {
    const t = tdb();
    const res = await runDoctor({ config: configFor(t.url), db: t.dbs.app, offline: true, countYoutubeApps: async () => 0 });
    const checks = byId(res.checks);
    for (const id of DATABASE_CHECKS) expect(checks[id], id).toMatchObject({ status: 'pass' });
    expect(checks.db?.detail).toMatch(/^MariaDB \d+\.\d+\.\d+-MariaDB/);
    // Host, user and database as the app understood the URL; never the password.
    expect(checks.db?.detail).toContain(`@127.0.0.1:`);
    expect(checks.db?.detail).toContain(`/${t.name}`);
    expect(JSON.stringify(res)).not.toContain(decodeURIComponent(new URL(t.url).password));
    expect(checks.migrations?.detail).toBe('14 applied');
    expect(checks.db_session?.detail).toMatch(/UTC, READ COMMITTED, strict sql_mode, 10 s lock wait; the server closes idle connections after 20 s/);
    expect(checks.db_guards?.detail).toBe(`${REQUIRED_TRIGGERS.length} triggers present and unchanged`);
    expect(checks.db_tenancy?.detail).toBe(`${TENANT_TABLES.length} tenant tables keyed by workspace, ${SCHEMA_FOREIGN_KEYS.length} foreign keys in place`);
    // The old role and row-level-security check is gone; the ids of the ones that stayed are unchanged.
    expect(res.checks.map((c) => c.id)).not.toContain('rls');
    expect(res.checks.map((c) => c.id)).toEqual(['node', ...DATABASE_CHECKS, 'kek', 'ffmpeg', 'ffprobe', 'outbound_proxy', 'guest_login', 'disk', 'instagram_version', 'linkedin_version', 'youtube_app']);
    // No proxy is set in this configuration: said plainly, and nothing to fail.
    expect(checks.outbound_proxy).toMatchObject({ status: 'pass' });
    expect(checks.outbound_proxy?.detail).toMatch(/^Not set: .*own address/);
    expect(res.summary.pass + res.summary.warn + res.summary.fail).toBe(res.checks.length);
  });

  it('counts the install’s YouTube apps without looking into any workspace (ADR 0009 §2)', async () => {
    const t = tdb();
    t.workspaceFilter.reset();
    const res = await runDoctor({ config: configFor(t.url), db: t.dbs.app, offline: true });
    expect(byId(res.checks).youtube_app).toMatchObject({ status: 'warn' });
    // platform_app belongs to the install: no workspace condition is needed, and none is waived.
    expect(t.workspaceFilter.violations).toEqual([]);
    expect(t.workspaceFilter.allowed).toEqual([]);
  });

  it('fail by name when a trigger, a workspace key or a migration is not as it must be', async () => {
    const t = await createTestDatabase();
    try {
      const run = async () => byId((await runDoctor({ config: configFor(t.url), db: t.dbs.app, offline: true, countYoutubeApps: async () => 0 })).checks);

      await sql`drop trigger event_no_update`.execute(t.dbs.owner);
      await sql`drop trigger attempt_no_delete`.execute(t.dbs.owner);
      let checks = await run();
      expect(checks.db_guards).toMatchObject({ status: 'fail' });
      expect(checks.db_guards?.detail).toMatch(/^missing: attempt_no_delete, event_no_update\./);
      expect(checks.db_tenancy, checks.db_tenancy?.detail).toMatchObject({ status: 'pass' });

      // A tenant table someone made by hand: no key on the workspace, the wrong collation.
      await sql`create table stray (id varchar(36) not null primary key, workspace_id varchar(36) not null) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_unicode_ci`.execute(t.dbs.owner);
      checks = await run();
      expect(checks.db_tenancy).toMatchObject({ status: 'fail' });
      expect(checks.db_tenancy?.detail).toContain('no unique key on exactly (workspace_id, id) on: stray');
      expect(checks.db_tenancy?.detail).toContain('tables with workspace_id that the app does not know: stray');
      expect(checks.db_tenancy?.detail).toContain('not InnoDB with utf8mb4_bin: stray');
      await sql`drop table stray`.execute(t.dbs.owner);
      // A tenant table that lost its workspace key.
      await sql`alter table piece drop foreign key piece_campaign_fk`.execute(t.dbs.owner);
      await sql`alter table campaign add key plain_ws (workspace_id), drop key campaign_ws_id_uq, drop key campaign_ws_name_uq`.execute(t.dbs.owner);
      checks = await run();
      expect(checks.db_tenancy?.detail).toMatch(/^no unique key on exactly \(workspace_id, id\) on: campaign \(campaign_ws_id_uq\); missing foreign keys: piece_campaign_fk\. Run npm run migrate/);

      // A migration that stopped half way.
      expect(checks.migrations).toMatchObject({ status: 'pass' });
      await sql`update schema_migrations set finished_at = null, statements_done = 5 where version = '0003'`.execute(t.dbs.owner);
      checks = await run();
      expect(checks.migrations).toMatchObject({ status: 'fail' });
      expect(checks.migrations?.detail).toMatch(/half applied: 0003_engine_and_connect\.sql stopped after 5 of \d+ statements\. Run npm run migrate\./);
    } finally {
      await t.drop();
    }
  });

  it('knows every foreign key, workspace key and guard trigger of a freshly migrated database (findings DOC-1, DOC-2)', async () => {
    const db = tdb().dbs.owner;
    // The lists the doctor checks against are kept in src/; this holds them to the schema. A
    // migration that adds or changes a key or a trigger must change the list too.
    const foreign = await sql<{ name: string; tbl: string; columns: string; parent: string; parent_columns: string; on_delete: string }>`
      select k.constraint_name as name, k.table_name as tbl, k.referenced_table_name as parent,
             group_concat(k.column_name order by k.ordinal_position) as columns,
             group_concat(k.referenced_column_name order by k.ordinal_position) as parent_columns,
             max(r.delete_rule) as on_delete
      from information_schema.key_column_usage k
      join information_schema.referential_constraints r
        on r.constraint_schema = k.constraint_schema and r.constraint_name = k.constraint_name and r.table_name = k.table_name
      where k.table_schema = database() and k.referenced_table_name is not null
      group by k.constraint_name, k.table_name, k.referenced_table_name`.execute(db);
    const inDatabase = foreign.rows.map((f) => [f.name, f.tbl, f.columns, f.parent, f.parent_columns, f.on_delete].join(' | ')).sort();
    expect(inDatabase).toEqual(SCHEMA_FOREIGN_KEYS.map((f) => f.join(' | ')).sort());
    expect(new Set(SCHEMA_FOREIGN_KEYS.map((f) => f[0])).size).toBe(SCHEMA_FOREIGN_KEYS.length);

    const unique = await sql<{ tbl: string; name: string; columns: string }>`
      select table_name as tbl, index_name as name, group_concat(column_name order by seq_in_index) as columns
      from information_schema.statistics where table_schema = database() and non_unique = 0
      group by table_name, index_name`.execute(db);
    for (const table of TENANT_TABLES) {
      const key = TENANT_WORKSPACE_KEYS[table];
      expect(unique.rows.filter((u) => u.tbl === table && u.name === key.name).map((u) => u.columns), `${table}.${key.name}`).toEqual([key.columns]);
    }
    // Every composite foreign key points at exactly that key of its parent.
    const tenant = new Set<string>(TENANT_TABLES);
    for (const [name, , , parent, parentColumns] of SCHEMA_FOREIGN_KEYS) {
      if (tenant.has(parent)) expect(parentColumns, name).toBe(TENANT_WORKSPACE_KEYS[parent as keyof typeof TENANT_WORKSPACE_KEYS].columns);
    }

    const triggers = await sql<{ name: string; tbl: string; timing: string; event: string; body: string }>`
      select trigger_name as name, event_object_table as tbl, action_timing as timing, event_manipulation as event, action_statement as body
      from information_schema.triggers where trigger_schema = database() order by trigger_name`.execute(db);
    expect(triggers.rows.map((t) => ({ name: t.name, table: t.tbl, timing: t.timing, event: t.event, body: triggerBodyHash(t.body) }))).toEqual([...GUARD_TRIGGERS].sort((a, b) => a.name.localeCompare(b.name)));
  });

  it('fails when a guard trigger was replaced by one of the same name that does something else (findings DOC-2, TEST-3)', async () => {
    const t = await createTestDatabase();
    try {
      const run = async () => byId((await runDoctor({ config: configFor(t.url), db: t.dbs.app, offline: true, countYoutubeApps: async () => 0 })).checks);
      expect((await run()).db_guards).toMatchObject({ status: 'pass' });
      // Same name, same table, same moment; the body does nothing.
      await sql`drop trigger event_no_update`.execute(t.dbs.owner);
      await sql`create trigger event_no_update before update on event for each row set @nothing = 1`.execute(t.dbs.owner);
      let checks = await run();
      expect(checks.db_guards).toMatchObject({ status: 'fail' });
      expect(checks.db_guards?.detail).toMatch(/^changed: event_no_update does not do what the migrations define \(its body was changed\)\. Run npm run migrate/);
      // Same name, on another table.
      await sql`drop trigger attempt_no_delete`.execute(t.dbs.owner);
      await sql`create trigger attempt_no_delete before delete on campaign for each row set @nothing = 1`.execute(t.dbs.owner);
      checks = await run();
      expect(checks.db_guards?.detail).toContain('attempt_no_delete is BEFORE DELETE on campaign, expected BEFORE DELETE on attempt');
      expect(checks.db_guards?.detail).toContain('event_no_update does not do what the migrations define');
      // Right table and body, wrong moment: an AFTER trigger cannot refuse the change in time for the row image.
      await sql`drop trigger delivery_state_change_no_delete`.execute(t.dbs.owner);
      await sql`create trigger delivery_state_change_no_delete after delete on delivery_state_change for each row set @nothing = 1`.execute(t.dbs.owner);
      checks = await run();
      expect(checks.db_guards?.detail).toContain('delivery_state_change_no_delete is AFTER DELETE on delivery_state_change, expected BEFORE DELETE on delivery_state_change');
      // A body with the override taken out (the mutation that left the first version's tests green).
      await sql`drop trigger event_no_delete`.execute(t.dbs.owner);
      await sql.raw("create trigger event_no_delete before delete on event for each row begin if 1 = 0 then signal sqlstate '45000' set message_text = 'the event log is append-only'; end if; end").execute(t.dbs.owner);
      checks = await run();
      expect(checks.db_guards?.detail).toContain('event_no_delete does not do what the migrations define');
      // The others are still fine and not named.
      expect(checks.db_guards?.detail).not.toContain('part_guard');
      expect(checks.db_guards?.detail).not.toContain('missing');
    } finally {
      await t.drop();
    }
  });

  it('fails by name when a foreign key is gone or re-pointed, or a table lost its (workspace_id, id) key (finding DOC-1)', async () => {
    const t = await createTestDatabase();
    try {
      const run = async () => byId((await runDoctor({ config: configFor(t.url), db: t.dbs.app, offline: true, countYoutubeApps: async () => 0 })).checks);
      const owner = t.dbs.owner;

      // A reference between two tenant tables re-made without the workspace.
      await sql`alter table part drop foreign key part_delivery_fk`.execute(owner);
      await sql`alter table part add constraint part_delivery_fk foreign key (delivery_id) references delivery (id) on delete cascade`.execute(owner);
      let detail = (await run()).db_tenancy?.detail ?? '';
      expect(detail).toContain('changed foreign keys: part_delivery_fk is (delivery_id) -> delivery (id) on delete cascade, expected (workspace_id,delivery_id) -> delivery (workspace_id,id) on delete cascade');
      expect(detail).toContain('foreign keys between tenant tables that do not start with workspace_id on both sides: part_delivery_fk');
      // The ledger's key with another ON DELETE: a cascade would delete attempts without the trigger firing.
      await sql`alter table attempt drop foreign key attempt_part_fk`.execute(owner);
      await sql`alter table attempt add constraint attempt_part_fk foreign key (workspace_id, part_id) references part (workspace_id, id) on delete cascade`.execute(owner);
      detail = (await run()).db_tenancy?.detail ?? '';
      expect(detail).toContain('attempt_part_fk is (workspace_id,part_id) -> part (workspace_id,id) on delete cascade, expected (workspace_id,part_id) -> part (workspace_id,id) on delete restrict');
      // A new reference under a new name that does not carry the workspace.
      await sql`alter table variant add constraint variant_loose_fk foreign key (piece_id) references piece (id)`.execute(owner);
      detail = (await run()).db_tenancy?.detail ?? '';
      expect(detail).toMatch(/do not start with workspace_id on both sides: part_delivery_fk, variant_loose_fk/);

      // campaign loses (workspace_id, id) but keeps another unique key that starts with workspace_id.
      await sql`alter table piece drop foreign key piece_campaign_fk`.execute(owner);
      await sql`alter table campaign drop key campaign_ws_id_uq`.execute(owner);
      const others = await sql<{ name: string }>`
        select distinct index_name as name from information_schema.statistics
        where table_schema = database() and table_name = 'campaign' and non_unique = 0 and seq_in_index = 1 and column_name = 'workspace_id'`.execute(owner);
      expect(others.rows.length).toBeGreaterThan(0);
      detail = (await run()).db_tenancy?.detail ?? '';
      expect(detail).toContain('no unique key on exactly (workspace_id, id) on: campaign (campaign_ws_id_uq)');
      expect(detail).toContain('missing foreign keys: piece_campaign_fk');

      // Every foreign key of the database dropped: each one is named.
      const all = await sql<{ tbl: string; name: string }>`
        select table_name as tbl, constraint_name as name from information_schema.table_constraints
        where constraint_schema = database() and constraint_type = 'FOREIGN KEY'`.execute(owner);
      for (const fk of all.rows) await sql.raw(`alter table \`${fk.tbl}\` drop foreign key \`${fk.name}\``).execute(owner);
      const checks = await run();
      expect(checks.db_tenancy).toMatchObject({ status: 'fail' });
      for (const [name] of SCHEMA_FOREIGN_KEYS) expect(checks.db_tenancy?.detail, name).toContain(name);
      expect(checks.db_tenancy?.detail).toMatch(/restore the database from a backup\.$/);
      // The other database checks are about other things and still pass.
      expect(checks.db_guards).toMatchObject({ status: 'pass' });
      expect(checks.migrations).toMatchObject({ status: 'pass' });
    } finally {
      await t.drop();
    }
  });

  it('fails the session check on a connection that is not set up like the pool’s', async () => {
    const t = tdb();
    // A handle whose connections were talked out of the settings after the pool set them.
    const loose = createKysely(t.url, { max: 1, extraSessionSetup: ["SET SESSION time_zone = '+02:00', SESSION sql_mode = 'NO_ENGINE_SUBSTITUTION', SESSION innodb_lock_wait_timeout = 50", 'SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ'] });
    try {
      const checks = byId((await runDoctor({ config: configFor(t.url), db: loose, offline: true, countYoutubeApps: async () => 0 })).checks);
      expect(checks.db_session).toMatchObject({ status: 'fail' });
      expect(checks.db_session?.detail).toContain('time zone is +02:00, expected +00:00');
      expect(checks.db_session?.detail).toContain('isolation is REPEATABLE-READ, expected READ-COMMITTED');
      expect(checks.db_session?.detail).toContain('sql_mode lacks STRICT_TRANS_TABLES');
      expect(checks.db_session?.detail).toContain('lock wait is 50 s, expected 10 s');
    } finally {
      await loose.destroy();
    }
  });

  it('reports an unreachable database with the hint to start it, and nothing else about the database', async () => {
    const down = createKysely('mysql://root:not-the-password@127.0.0.1:9/nothing', { max: 1, acquireTimeoutMs: 3_000 });
    try {
      const res = await runDoctor({ config: configFor('mysql://root:not-the-password@127.0.0.1:9/nothing'), db: down, offline: true });
      const checks = byId(res.checks);
      expect(checks.db).toMatchObject({ status: 'fail' });
      expect(checks.db?.detail).toMatch(/Run npm run db:start\.$/);
      expect(JSON.stringify(res)).not.toContain('not-the-password');
      for (const id of ['migrations', 'db_session', 'db_guards', 'db_tenancy', 'youtube_app']) expect(checks[id], id).toBeUndefined();
    } finally {
      await down.destroy();
    }
  });

  it('reads the server version, and wants MariaDB 10.6 or later', () => {
    expect(mariadbVersion('11.8.9-MariaDB')).toEqual([11, 8]);
    expect(mariadbVersion('10.6.21-MariaDB-log')).toEqual([10, 6]);
    expect(mariadbVersion('5.5.5-10.11.6-MariaDB-0+deb12u1')).toEqual([10, 11]);
    expect(mariadbVersion('8.0.36')).toBeNull();
    expect(mariadbVersion('8.4.0-commercial')).toBeNull();
  });
});
