/**
 * What holds tenancy together on MariaDB, in place of the row-level-security tests of the
 * Postgres version (which proved that the database hid another workspace's rows from the app
 * role; there is no such mechanism here, and those tests would now really delete the other
 * workspace's rows).
 *
 * Two rules replace it, and both are proven here:
 *
 * 1. **References cannot cross workspaces.** Every tenant table has a unique key that starts
 *    with workspace_id, every foreign key between tenant tables carries workspace_id, and the
 *    database refuses a row that points at another workspace's row, on insert and on update.
 *    The few id columns that have no foreign key at all are a named list (nothing protects
 *    them), and a new one cannot appear unnoticed.
 * 2. **Every statement names its workspace.** The database cannot enforce this. The test database
 *    helper does: on the handles the app uses, a SELECT, UPDATE or DELETE on a tenant table
 *    without a workspace_id condition fails the test (test/helpers/workspace-filter.ts, tested
 *    in test/mariadb/workspace-filter.test.ts). The exemptions are an explicit list, held to the
 *    source here.
 * 3. **An upsert stays in its workspace.** INSERT … ON DUPLICATE KEY UPDATE and REPLACE change
 *    whichever row holds the key, and no foreign key is asked. They are refused on tenant tables;
 *    `upsertInWorkspace()` is the form that cannot reach another workspace's row.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { sql, type Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import { constraintOf, dbErrno, ERRNO, isForeignKeyViolation } from '../../src/db/errors';
import { toJson, upsertInWorkspace, UpsertConflictError } from '../../src/db/index';
import { KEYLESS_REFERENCES, TENANT_TABLES, type DB } from '../../src/db/types';
import { CROSS_WORKSPACE_ALLOWED } from '../helpers/cross-workspace-allowed';
import { useTestDatabase } from '../helpers/db';
import { addMember, createUser, createWorkspace } from '../helpers/rows';
import { WorkspaceFilterError } from '../helpers/workspace-filter';

const tdb = useTestDatabase();

/** One row in (nearly) every tenant table of a workspace. */
async function seedTenant(owner: Kysely<DB>, workspaceId: string, userId: string) {
  const bytes = { ciphertext: randomBytes(40), nonce: randomBytes(12), wrapped_dek: randomBytes(48), dek_nonce: randomBytes(12), key_id: 'k1' };
  const cred = await owner.insertInto('credential').values({ workspace_id: workspaceId, owner_kind: 'channel', owner_id: null, kind: 'token', ...bytes }).returning('id').executeTakeFirstOrThrow();
  // A platform app belongs to the install, not to a workspace (ADR 0009 §2): each seed makes one of
  // its own under a made-up platform name, so two seeds do not meet on the one-per-platform key.
  const app = await owner
    .insertInto('platform_app')
    .values({ platform: `p${randomBytes(6).toString('hex')}`, client_id: 'cid', secret_id: randomUUID(), secret_ciphertext: bytes.ciphertext, secret_nonce: bytes.nonce, secret_wrapped_dek: bytes.wrapped_dek, secret_dek_nonce: bytes.dek_nonce, secret_key_id: bytes.key_id })
    .returning('id')
    .executeTakeFirstOrThrow();
  const channel = await owner
    .insertInto('channel')
    .values({ workspace_id: workspaceId, connector_id: 'sandbox', external_id: randomUUID(), display_name: 'Channel', credential_id: cred.id, app_credential_id: app.id })
    .returning('id')
    .executeTakeFirstOrThrow();
  const campaign = await owner.insertInto('campaign').values({ workspace_id: workspaceId, name: 'Launch', name_key: 'launch' }).returning('id').executeTakeFirstOrThrow();
  const piece = await owner.insertInto('piece').values({ workspace_id: workspaceId, base_text: 'draft', campaign_id: campaign.id }).returning('id').executeTakeFirstOrThrow();
  const variant = await owner.insertInto('variant').values({ workspace_id: workspaceId, piece_id: piece.id, channel_id: channel.id }).returning('id').executeTakeFirstOrThrow();
  const now = new Date();
  const delivery = await owner
    .insertInto('delivery')
    .values({ workspace_id: workspaceId, piece_id: piece.id, channel_id: channel.id, occurrence_at: now, prepare_at: now, due_at: now, state: 'scheduled' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const part = await owner.insertInto('part').values({ workspace_id: workspaceId, delivery_id: delivery.id, seq: 1 }).returning('id').executeTakeFirstOrThrow();
  const attempt = await owner
    .insertInto('attempt')
    .values({ workspace_id: workspaceId, part_id: part.id, attempt_no: 1, idem_key: `cc:${part.id}`, deadline_at: new Date(Date.now() + 30_000) })
    .returning('id')
    .executeTakeFirstOrThrow();
  const asset = await owner
    .insertInto('asset')
    .values({ workspace_id: workspaceId, storage_key: `ab/${randomUUID()}`, original_name: 'b.jpg', mime: 'image/jpeg', bytes: 10, sha256: randomBytes(32).toString('hex'), kind: 'image', probe: toJson({}), status: 'ready' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const rendition = await owner.insertInto('rendition').values({ workspace_id: workspaceId, asset_id: asset.id, profile: 'feed' }).returning('id').executeTakeFirstOrThrow();
  await owner.insertInto('piece_asset').values({ workspace_id: workspaceId, piece_id: piece.id, asset_id: asset.id, position: 0 }).execute();
  await owner.insertInto('part_asset').values({ workspace_id: workspaceId, part_id: part.id, asset_id: asset.id, rendition_id: rendition.id, position: 0 }).execute();
  await owner.insertInto('delivery_state_change').values({ workspace_id: workspaceId, delivery_id: delivery.id, from_state: 'draft', to_state: 'scheduled', reason: 'x', actor: 'user', at: now }).execute();
  const event = await owner.insertInto('event').values({ workspace_id: workspaceId, type: 'delivery.scheduled', subject_kind: 'delivery', subject_id: delivery.id }).returning('id').executeTakeFirstOrThrow();
  await owner.insertInto('notification').values({ workspace_id: workspaceId, event_id: event.id, user_id: userId, title: 'note', body: '' }).execute();
  await owner.insertInto('engine_timer').values({ workspace_id: workspaceId, delivery_id: delivery.id, kind: 'verify', run_at: now }).execute();
  await owner
    .insertInto('engine_job')
    .values({ workspace_id: workspaceId, delivery_id: delivery.id, channel_id: channel.id, phase: 'commit', token: randomUUID(), enqueued_at: now, stale_at: new Date(Date.now() + 60_000) })
    .execute();
  return {
    credential: cred.id,
    appCredential: app.id,
    channel: channel.id,
    campaign: campaign.id,
    piece: piece.id,
    variant: variant.id,
    delivery: delivery.id,
    part: part.id,
    attempt: attempt.id,
    asset: asset.id,
    rendition: rendition.id,
    event: event.id,
  };
}

async function refusedAsForeignKey(run: Promise<unknown>, label: string): Promise<string | undefined> {
  const err = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err, `${label}: expected the database to refuse a reference into another workspace`).not.toBeNull();
  expect(isForeignKeyViolation(err), `${label}: ${(err as Error).message}`).toBe(true);
  return constraintOf(err);
}

describe('references cannot cross workspaces', () => {
  it('every table with a workspace_id column has a unique key that starts with it', async () => {
    const { dbs } = tdb();
    const withColumn = await sql<{ t: string }>`
      select table_name as t from information_schema.columns
      where table_schema = database() and column_name = 'workspace_id' order by table_name`.execute(dbs.owner);
    expect(withColumn.rows.map((r) => r.t)).toEqual([...TENANT_TABLES].sort());
    const noKey = await sql<{ t: string }>`
      select c.table_name as t from information_schema.columns c
      where c.table_schema = database() and c.column_name = 'workspace_id'
        and not exists (
          select 1 from information_schema.statistics s
          where s.table_schema = c.table_schema and s.table_name = c.table_name
            and s.non_unique = 0 and s.seq_in_index = 1 and s.column_name = 'workspace_id')`.execute(dbs.owner);
    expect(noKey.rows.map((r) => r.t)).toEqual([]);
    // workspace_id itself always points at a real workspace, and is never NULL.
    const loose = await sql<{ t: string }>`
      select c.table_name as t from information_schema.columns c
      where c.table_schema = database() and c.column_name = 'workspace_id'
        and (c.is_nullable <> 'NO' or not exists (
          select 1 from information_schema.key_column_usage k
          where k.table_schema = c.table_schema and k.table_name = c.table_name and k.column_name = 'workspace_id'
            and k.referenced_table_name = 'workspace' and k.referenced_column_name = 'id' and k.ordinal_position = 1))`.execute(dbs.owner);
    expect(loose.rows.map((r) => r.t)).toEqual([]);
  });

  it('every foreign key from one tenant table to another carries workspace_id first, on both sides', async () => {
    const { dbs } = tdb();
    const keys = await sql<{ fk: string; child: string; parent: string; child_columns: string; parent_columns: string }>`
      select k.constraint_name as fk, k.table_name as child, k.referenced_table_name as parent,
             group_concat(k.column_name order by k.ordinal_position) as child_columns,
             group_concat(k.referenced_column_name order by k.ordinal_position) as parent_columns
      from information_schema.key_column_usage k
      where k.table_schema = database() and k.referenced_table_name is not null
      group by k.constraint_name, k.table_name, k.referenced_table_name
      order by k.table_name, k.constraint_name`.execute(dbs.owner);
    const tenant = new Set<string>(TENANT_TABLES);
    const between = keys.rows.filter((k) => tenant.has(k.child) && tenant.has(k.parent));
    // There are many of them, and none is a plain single-column reference. (19 since 0006 moved the
    // platform apps out of the workspace tables: ADR 0009 §2.)
    expect(between.length).toBeGreaterThanOrEqual(19);
    const bad = between.filter((k) => !k.child_columns.startsWith('workspace_id,') || !k.parent_columns.startsWith('workspace_id,'));
    expect(bad.map((k) => k.fk)).toEqual([]);
    // The only references that leave the workspace go to the workspace itself, to the sign-in
    // tables, or to the install's platform apps, which every workspace connects through (ADR 0009 §2).
    const outside = keys.rows.filter((k) => tenant.has(k.child) && !tenant.has(k.parent));
    expect([...new Set(outside.map((k) => k.parent))].sort()).toEqual(['platform_app', 'session', 'user', 'workspace']);
  });

  it('the id columns without any foreign key are exactly the listed ones (finding RLS-1)', async () => {
    const { dbs } = tdb();
    // The two tests above look at the foreign keys that exist. A column that holds a row's id and
    // has no key at all passes them without being looked at, and nothing in the database stops
    // it from naming a row of another workspace. So such columns are a list with reasons
    // (KEYLESS_REFERENCES in src/db/types.ts), and this compares the list with the schema.
    const keyless = await sql<{ col: string }>`
      select concat(c.table_name, '.', c.column_name) as col
      from information_schema.columns c
      where c.table_schema = database() and c.column_name like '%\\_id' and c.column_name <> 'workspace_id'
        and c.column_type = 'varchar(36)' and c.is_generated = 'NEVER'
        and exists (select 1 from information_schema.columns w where w.table_schema = c.table_schema and w.table_name = c.table_name and w.column_name = 'workspace_id')
        and not exists (
          select 1 from information_schema.key_column_usage k
          where k.table_schema = c.table_schema and k.table_name = c.table_name and k.column_name = c.column_name and k.referenced_table_name is not null)
      order by 1`.execute(dbs.owner);
    expect(keyless.rows.map((r) => r.col)).toEqual(Object.keys(KEYLESS_REFERENCES).sort());
    for (const [column, why] of Object.entries(KEYLESS_REFERENCES)) expect(why.length, column).toBeGreaterThan(30);

    // What "no key" means, on the one that looks most like it has one: a job may name a channel of
    // another workspace, or no channel at all. Code that reads engine_job.channel_id looks the
    // channel up with its own workspace condition.
    const a = await createWorkspace(dbs.owner);
    const b = await createWorkspace(dbs.owner);
    const ua = await createUser(dbs.owner);
    const ub = await createUser(dbs.owner);
    const mine = await seedTenant(dbs.owner, a, ua);
    const theirs = await seedTenant(dbs.owner, b, ub);
    const moved = await dbs.app.updateTable('engine_job').set({ channel_id: theirs.channel }).where('workspace_id', '=', a).where('delivery_id', '=', mine.delivery).executeTakeFirst();
    expect(moved.numUpdatedRows).toBe(1n);
    const nowhere = await dbs.app.updateTable('engine_job').set({ channel_id: randomUUID() }).where('workspace_id', '=', a).where('delivery_id', '=', mine.delivery).executeTakeFirst();
    expect(nowhere.numUpdatedRows).toBe(1n);
    // A lookup that names its workspace does not find the other workspace's channel through it.
    await dbs.owner.updateTable('engine_job').set({ channel_id: theirs.channel }).where('delivery_id', '=', mine.delivery).execute();
    const job = await dbs.app.selectFrom('engine_job').select('channel_id').where('workspace_id', '=', a).where('delivery_id', '=', mine.delivery).executeTakeFirstOrThrow();
    expect(await dbs.app.selectFrom('channel').select('id').where('workspace_id', '=', a).where('id', '=', job.channel_id).execute()).toEqual([]);
  });

  it('refuses a row that points at another workspace’s row, table by table', async () => {
    const { dbs } = tdb();
    const db = dbs.app;
    const a = await createWorkspace(dbs.owner, { name: 'A' });
    const b = await createWorkspace(dbs.owner, { name: 'B' });
    const ua = await createUser(dbs.owner);
    const ub = await createUser(dbs.owner);
    await addMember(dbs.owner, a, ua);
    await addMember(dbs.owner, b, ub);
    const mine = await seedTenant(dbs.owner, a, ua);
    const theirs = await seedTenant(dbs.owner, b, ub);
    const now = new Date();
    const later = new Date(Date.now() + 60_000);
    const bytes = { ciphertext: randomBytes(8), nonce: randomBytes(12), wrapped_dek: randomBytes(48), dek_nonce: randomBytes(12), key_id: 'k1' };
    const sparePiece = await dbs.owner.insertInto('piece').values({ workspace_id: a }).returning('id').executeTakeFirstOrThrow();
    // A part of workspace B with no attempt yet (the seeded one has an open attempt, and the
    // one-open-attempt key would answer before the foreign key does).
    const theirFreePart = await dbs.owner.insertInto('part').values({ workspace_id: b, delivery_id: theirs.delivery, seq: 9 }).returning('id').executeTakeFirstOrThrow();
    // And a delivery of workspace B with no job yet (engine_job has one row per delivery).
    const theirFreeDelivery = await dbs.owner
      .insertInto('delivery')
      .values({ workspace_id: b, piece_id: theirs.piece, channel_id: theirs.channel, occurrence_at: later, prepare_at: now, due_at: later })
      .returning('id')
      .executeTakeFirstOrThrow();
    const session = randomBytes(16).toString('hex');
    await dbs.owner.insertInto('session').values({ id: session, expiresAt: later, token: randomBytes(16).toString('hex'), updatedAt: now, userId: ua }).execute();

    // Inserts in workspace A that name a row of workspace B.
    const inserts: [string, () => Promise<unknown>][] = [
      ['channel_credential_fk', () => db.insertInto('channel').values({ workspace_id: a, connector_id: 'sandbox', external_id: 'x1', display_name: 'x', credential_id: theirs.credential }).execute()],
      ['piece_campaign_fk', () => db.insertInto('piece').values({ workspace_id: a, campaign_id: theirs.campaign }).execute()],
      ['variant_piece_fk', () => db.insertInto('variant').values({ workspace_id: a, piece_id: theirs.piece, channel_id: mine.channel }).execute()],
      ['variant_channel_fk', () => db.insertInto('variant').values({ workspace_id: a, piece_id: sparePiece.id, channel_id: theirs.channel }).execute()],
      ['delivery_piece_fk', () => db.insertInto('delivery').values({ workspace_id: a, piece_id: theirs.piece, channel_id: mine.channel, occurrence_at: later, prepare_at: now, due_at: later }).execute()],
      ['delivery_channel_fk', () => db.insertInto('delivery').values({ workspace_id: a, piece_id: mine.piece, channel_id: theirs.channel, occurrence_at: later, prepare_at: now, due_at: later }).execute()],
      ['delivery_state_change_delivery_fk', () => db.insertInto('delivery_state_change').values({ workspace_id: a, delivery_id: theirs.delivery, from_state: 'draft', to_state: 'scheduled', actor: 'user' }).execute()],
      ['part_delivery_fk', () => db.insertInto('part').values({ workspace_id: a, delivery_id: theirs.delivery, seq: 2 }).execute()],
      ['attempt_part_fk', () => db.insertInto('attempt').values({ workspace_id: a, part_id: theirFreePart.id, attempt_no: 7, idem_key: 'cross', deadline_at: later }).execute()],
      ['rendition_asset_fk', () => db.insertInto('rendition').values({ workspace_id: a, asset_id: theirs.asset, profile: 'story' }).execute()],
      ['piece_asset_piece_fk', () => db.insertInto('piece_asset').values({ workspace_id: a, piece_id: theirs.piece, asset_id: mine.asset, position: 5 }).execute()],
      ['piece_asset_asset_fk', () => db.insertInto('piece_asset').values({ workspace_id: a, piece_id: mine.piece, asset_id: theirs.asset, position: 5 }).execute()],
      ['part_asset_part_fk', () => db.insertInto('part_asset').values({ workspace_id: a, part_id: theirs.part, asset_id: mine.asset, position: 5 }).execute()],
      ['part_asset_asset_fk', () => db.insertInto('part_asset').values({ workspace_id: a, part_id: mine.part, asset_id: theirs.asset, position: 5 }).execute()],
      ['part_asset_rendition_fk', () => db.insertInto('part_asset').values({ workspace_id: a, part_id: mine.part, asset_id: mine.asset, rendition_id: theirs.rendition, position: 6 }).execute()],
      ['notification_event_fk', () => db.insertInto('notification').values({ workspace_id: a, event_id: theirs.event, user_id: ua, title: 't' }).execute()],
      ['engine_timer_delivery_fk', () => db.insertInto('engine_timer').values({ workspace_id: a, delivery_id: theirs.delivery, kind: 'reconcile', run_at: now }).execute()],
      ['engine_job_delivery_fk', () => db.insertInto('engine_job').values({ workspace_id: a, delivery_id: theirFreeDelivery.id, channel_id: mine.channel, phase: 'prepare', token: randomUUID(), enqueued_at: now, stale_at: later }).execute()],
      [
        'oauth_state_channel_fk',
        () =>
          db
            .insertInto('oauth_state')
            .values({ workspace_id: a, connector_id: 'youtube', state_hash: randomBytes(32).toString('hex'), session_id: session, user_id: ua, app_credential_id: mine.appCredential, reconnect_channel_id: theirs.channel, redirect_uri: 'https://x/cb', expires_at: later, ...bytes })
            .execute(),
      ],
    ];
    const named = new Set<string>();
    for (const [expected, run] of inserts) {
      const constraint = await refusedAsForeignKey(run(), expected);
      expect(constraint, expected).toBe(expected);
      if (constraint) named.add(constraint);
    }
    expect(named.size).toBe(inserts.length);
    // The install's platform apps are shared by every workspace (ADR 0009 §2): a channel and a
    // sign-in of workspace A may name the app another seed made. That is the one reference that
    // is not held to a workspace, and it is to a table without workspace_id.
    await db.insertInto('channel').values({ workspace_id: a, connector_id: 'sandbox', external_id: 'x2', display_name: 'x', app_credential_id: theirs.appCredential }).execute();
    // The same insert with its own workspace's rows goes through: the refusals above were about the workspace.
    await db
      .insertInto('oauth_state')
      .values({ workspace_id: a, connector_id: 'youtube', state_hash: randomBytes(32).toString('hex'), session_id: session, user_id: ua, app_credential_id: mine.appCredential, reconnect_channel_id: mine.channel, redirect_uri: 'https://x/cb', expires_at: later, ...bytes })
      .execute();

    // Updates: re-pointing an own row at the other workspace, and moving a row across.
    const updates: [string, () => Promise<unknown>][] = [
      ['piece -> their campaign', () => db.updateTable('piece').set({ campaign_id: theirs.campaign }).where('workspace_id', '=', a).where('id', '=', mine.piece).execute()],
      ['channel -> their credential', () => db.updateTable('channel').set({ credential_id: theirs.credential }).where('workspace_id', '=', a).where('id', '=', mine.channel).execute()],
      ['variant -> their channel', () => db.updateTable('variant').set({ channel_id: theirs.channel }).where('workspace_id', '=', a).where('id', '=', mine.variant).execute()],
      ['part_asset -> their rendition', () => db.updateTable('part_asset').set({ rendition_id: theirs.rendition }).where('workspace_id', '=', a).where('part_id', '=', mine.part).execute()],
      // Moving a row to the other workspace breaks its own references, or the ones to it.
      ['move a delivery', () => db.updateTable('delivery').set({ workspace_id: b }).where('workspace_id', '=', a).where('id', '=', mine.delivery).execute()],
      ['move a piece', () => db.updateTable('piece').set({ workspace_id: b }).where('workspace_id', '=', a).where('id', '=', mine.piece).execute()],
      ['move a channel', () => db.updateTable('channel').set({ workspace_id: b }).where('workspace_id', '=', a).where('id', '=', mine.channel).execute()],
      ['move a part', () => db.updateTable('part').set({ workspace_id: b }).where('workspace_id', '=', a).where('id', '=', mine.part).execute()],
      ['move an asset', () => db.updateTable('asset').set({ workspace_id: b }).where('workspace_id', '=', a).where('id', '=', mine.asset).execute()],
    ];
    for (const [label, run] of updates) await refusedAsForeignKey(run(), label);
    // The attempt ledger refuses a move by its own rule before the key is even looked at.
    const moved = await db
      .updateTable('attempt')
      .set({ workspace_id: b })
      .where('workspace_id', '=', a)
      .where('id', '=', mine.attempt)
      .execute()
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(dbErrno(moved)).toBe(ERRNO.signal);

    // A workspace that does not exist cannot be named at all.
    await refusedAsForeignKey(db.insertInto('piece').values({ workspace_id: randomUUID() }).execute(), 'piece_workspace_fk');

    // Nothing of workspace B changed, and A holds no row that names B.
    for (const table of ['piece', 'channel', 'attempt', 'asset', 'variant', 'rendition', 'campaign'] as const) {
      const rows = await dbs.owner.selectFrom(table).select('id').where('workspace_id', '=', b).execute();
      expect(rows.length, table).toBe(1);
    }
    expect(await dbs.owner.selectFrom('attempt').select('id').where('part_id', '=', theirFreePart.id).execute()).toEqual([]);
    expect(await dbs.owner.selectFrom('engine_job').select('delivery_id').where('delivery_id', '=', theirFreeDelivery.id).execute()).toEqual([]);
  });
});

describe('every query names its workspace', () => {
  it('the test database refuses an unfiltered read or change on the handles the app uses', async () => {
    const { dbs, workspaceFilter } = tdb();
    expect(workspaceFilter.enabled).toBe(true);
    const a = await createWorkspace(dbs.owner);
    const b = await createWorkspace(dbs.owner);
    await dbs.owner.insertInto('piece').values({ workspace_id: b, base_text: 'theirs' }).execute();

    // What the Postgres tests attacked with, word for word: read, update and delete workspace B's
    // rows while working for workspace A. Row-level security answered "0 rows". Here the query
    // is not even sent, and the test fails.
    for (const handle of [dbs.app, dbs.worker]) {
      await expect(handle.selectFrom('piece').select('id').execute()).rejects.toBeInstanceOf(WorkspaceFilterError);
      await expect(handle.updateTable('piece').set({ base_text: 'taken' }).where('base_text', '=', 'theirs').execute()).rejects.toBeInstanceOf(WorkspaceFilterError);
      await expect(handle.deleteFrom('piece').where('base_text', '=', 'theirs').execute()).rejects.toBeInstanceOf(WorkspaceFilterError);
      await expect(sql`delete from piece`.execute(handle)).rejects.toBeInstanceOf(WorkspaceFilterError);
    }
    expect(workspaceFilter.violations).toHaveLength(8);
    workspaceFilter.reset();
    expect(await dbs.owner.selectFrom('piece').select('base_text').where('workspace_id', '=', b).execute()).toEqual([{ base_text: 'theirs' }]);

    // With the workspace named, workspace A sees and changes only its own.
    expect(await dbs.app.selectFrom('piece').select('id').where('workspace_id', '=', a).execute()).toEqual([]);
    const res = await dbs.app.updateTable('piece').set({ base_text: 'taken' }).where('workspace_id', '=', a).where('base_text', '=', 'theirs').executeTakeFirst();
    expect(res.numUpdatedRows).toBe(0n);
  });

  it('the exemptions in src/ are exactly the listed ones, call by call (finding WF-10)', () => {
    const src = join(import.meta.dirname, '..', '..', 'src');
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const p = join(dir, name);
        return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') && !p.endsWith('.test.ts') ? [p] : [];
      });
    type Use = { file: string; reason: string; tables: readonly string[]; statements: number };
    const found: Use[] = [];
    const problems: string[] = [];
    for (const file of walk(src)) {
      const rel = relative(src, file).replace(/\\/g, '/');
      if (rel === 'db/index.ts') continue; // where acrossWorkspaces is defined
      const scan = scanCrossWorkspaceUses(readFileSync(file, 'utf8'));
      for (const use of scan.uses) found.push({ file: rel, ...use });
      for (const problem of scan.problems) problems.push(`${rel}: ${problem}`);
    }
    expect(problems).toEqual([]);
    const key = (e: Use): string => `${e.file} | ${e.reason} | ${[...e.tables].sort().join(',')} | ${e.statements}`;
    expect(found.map(key).sort(), 'every acrossWorkspaces() call in src/ is listed with the same reason, tables and statements in test/helpers/cross-workspace-allowed.ts').toEqual(
      CROSS_WORKSPACE_ALLOWED.map(key).sort(),
    );
    for (const entry of CROSS_WORKSPACE_ALLOWED) {
      expect(entry.why.length, entry.file).toBeGreaterThan(40);
      // A reason is what the run-time check matches on: no two calls share one.
      expect(CROSS_WORKSPACE_ALLOWED.filter((e) => e.reason === entry.reason)).toHaveLength(1);
      expect(entry.reason.startsWith('test:'), entry.reason).toBe(false);
      for (const table of entry.tables) expect([...TENANT_TABLES, 'workspace']).toContain(table);
    }
  });

  it('the scan of the source cannot be walked around with an alias, a reference or a computed argument (finding WF-10)', () => {
    const ok = scanCrossWorkspaceUses(`
      import { acrossWorkspaces, withWorkspace } from '../db/index';
      // acrossWorkspaces in a comment is not a use
      const due = await acrossWorkspaces({ reason: 'dispatcher: claims due jobs of every workspace', tables: ['engine_job', 'delivery'], statements: 2 }, () => claim(db));
      const n = await acrossWorkspaces(
        { reason: "sweeper: counts stale jobs", tables: ['engine_job'] },
        () => count(db),
      );`);
    expect(ok.problems).toEqual([]);
    expect(ok.uses).toEqual([
      { reason: 'dispatcher: claims due jobs of every workspace', tables: ['engine_job', 'delivery'], statements: 2 },
      { reason: 'sweeper: counts stale jobs', tables: ['engine_job'], statements: 1 },
    ]);
    const bad: [string, RegExp][] = [
      [`import { acrossWorkspaces as everywhere } from '../db/index'; everywhere({ reason: 'r', tables: ['part'] }, a);`, /not a direct call/],
      [`import { acrossWorkspaces } from '../db/index'; const scan = acrossWorkspaces; scan({ reason: 'r', tables: ['part'] }, run);`, /not a direct call/],
      [`import { acrossWorkspaces } from '../db/index'; run(acrossWorkspaces);`, /not a direct call/],
      [`import * as db from '../db/index'; db.acrossWorkspaces({ reason: 'r', tables: ['part'] }, run);`, /through a namespace/],
      [`import * as db from '../db/index'; db['acrossWorkspaces']({ reason: 'r', tables: ['part'] }, run);`, /not a direct call/],
      [`import { acrossWorkspaces } from '../db/index'; acrossWorkspaces(SWEEP, run);`, /literal/],
      [`import { acrossWorkspaces } from '../db/index'; acrossWorkspaces({ reason: why, tables: ['part'] }, run);`, /literal/],
      [`import { acrossWorkspaces } from '../db/index'; acrossWorkspaces({ reason: 'r', tables: ALL }, run);`, /literal/],
      [`import { acrossWorkspaces } from '../db/index'; acrossWorkspaces({ reason: 'r', tables: ['part', other] }, run);`, /literal/],
      [`import { acrossWorkspaces } from '../db/index'; acrossWorkspaces({ reason: 'r', tables: ['part'], statements: many }, run);`, /literal/],
      [`import { acrossWorkspaces } from '../db/index'; acrossWorkspaces({ ...SWEEP, reason: 'r', tables: ['part'] }, run);`, /literal/],
      [`const { acrossWorkspaces: x } = await import('../db/index'); x({ reason: 'r', tables: ['part'] }, run);`, /not a direct call/],
    ];
    for (const [source, problem] of bad) expect(scanCrossWorkspaceUses(source).problems.join('; '), source).toMatch(problem);
  });
});

describe('an upsert stays in its workspace (finding WF-8)', () => {
  it('the three ways an upsert reached another workspace’s row are refused, and the row is untouched', async () => {
    const { dbs, workspaceFilter } = tdb();
    const db = dbs.app;
    const a = await createWorkspace(dbs.owner, { name: 'A' });
    const b = await createWorkspace(dbs.owner, { name: 'B' });
    const ua = await createUser(dbs.owner);
    const ub = await createUser(dbs.owner);
    await seedTenant(dbs.owner, a, ua);
    const theirs = await seedTenant(dbs.owner, b, ub);
    const far = new Date('2099-01-01T00:00:00.000Z');
    const before = {
      timer: await dbs.owner.selectFrom('engine_timer').select(['workspace_id', 'run_at']).where('delivery_id', '=', theirs.delivery).executeTakeFirstOrThrow(),
      piece: await dbs.owner.selectFrom('piece').select(['workspace_id', 'base_text']).where('id', '=', theirs.piece).executeTakeFirstOrThrow(),
      campaign: await dbs.owner.selectFrom('campaign').select(['workspace_id', 'name']).where('id', '=', theirs.campaign).executeTakeFirstOrThrow(),
    };
    const refused = async (run: Promise<unknown>): Promise<void> => {
      const err = await run.then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(WorkspaceFilterError);
      expect((err as WorkspaceFilterError).violations.map((v) => v.problem)).toEqual(['upsert']);
    };
    // 1. A unique key that does not start with workspace_id: engine_timer (delivery_id, kind).
    await refused(db.insertInto('engine_timer').values({ workspace_id: a, delivery_id: theirs.delivery, kind: 'verify', run_at: far }).onDuplicateKeyUpdate({ run_at: far }).execute());
    // 2. The primary key: another workspace's piece, by its id.
    await refused(db.insertInto('piece').values({ id: theirs.piece, workspace_id: a, base_text: 'x' }).onDuplicateKeyUpdate({ base_text: 'pwned-by-A' }).execute());
    // 3. REPLACE: deletes the row that holds the key, then inserts.
    await refused(db.replaceInto('campaign').values({ id: theirs.campaign, workspace_id: a, name: 'stolen', name_key: 'stolen' }).execute());
    expect(workspaceFilter.violations).toHaveLength(3);
    workspaceFilter.reset();

    // The same three through upsertInWorkspace(): a conflict, never a change.
    const conflicts = await Promise.all(
      [
        upsertInWorkspace(db, 'engine_timer', { values: { workspace_id: a, delivery_id: theirs.delivery, kind: 'verify', run_at: far }, key: ['delivery_id', 'kind'], update: { run_at: far } }),
        upsertInWorkspace(db, 'piece', { values: { id: theirs.piece, workspace_id: a, base_text: 'x' }, key: ['id'], update: { base_text: 'pwned-by-A' } }),
        upsertInWorkspace(db, 'campaign', { values: { id: theirs.campaign, workspace_id: a, name: 'stolen', name_key: 'stolen' }, key: ['id'], update: { name: 'stolen' } }),
      ].map((run) =>
        run.then(
          (r) => r,
          (e: unknown) => e,
        ),
      ),
    );
    // Each collides on a unique key held by workspace B's row (the timer's (delivery_id, kind)
    // key, the two primary keys); the update that follows names workspace A and matches nothing.
    expect(conflicts[0]).toBeInstanceOf(UpsertConflictError);
    expect((conflicts[0] as UpsertConflictError).table).toBe('engine_timer');
    expect((conflicts[0] as UpsertConflictError).constraint).toMatch(/^engine_timer_/);
    expect((conflicts[1] as UpsertConflictError).constraint).toBe('PRIMARY');
    expect(conflicts[1]).toBeInstanceOf(UpsertConflictError);
    expect(conflicts[2]).toBeInstanceOf(UpsertConflictError);
    expect(workspaceFilter.violations).toEqual([]);

    const after = {
      timer: await dbs.owner.selectFrom('engine_timer').select(['workspace_id', 'run_at']).where('delivery_id', '=', theirs.delivery).executeTakeFirstOrThrow(),
      piece: await dbs.owner.selectFrom('piece').select(['workspace_id', 'base_text']).where('id', '=', theirs.piece).executeTakeFirstOrThrow(),
      campaign: await dbs.owner.selectFrom('campaign').select(['workspace_id', 'name']).where('id', '=', theirs.campaign).executeTakeFirstOrThrow(),
    };
    expect(after).toEqual(before);
    expect(after.timer.workspace_id).toBe(b);

    // Why the check is needed: sent as written (through the test's own unchecked handle), the
    // first one does change workspace B's timer. The database does not stop it.
    await dbs.owner.insertInto('engine_timer').values({ workspace_id: a, delivery_id: theirs.delivery, kind: 'verify', run_at: far }).onDuplicateKeyUpdate({ run_at: far }).execute();
    const changed = await dbs.owner.selectFrom('engine_timer').select(['workspace_id', 'run_at']).where('delivery_id', '=', theirs.delivery).executeTakeFirstOrThrow();
    expect(changed).toEqual({ workspace_id: b, run_at: far });
  });
});

/**
 * Reads every use of `acrossWorkspaces` out of a source text. A use is a direct call with a
 * literal `{ reason, tables [, statements] }`; anything else that names the function (an alias,
 * a reference handed on, a computed argument) is a problem, because the list in
 * cross-workspace-allowed.ts could then not be compared with what the code does.
 */
function scanCrossWorkspaceUses(source: string): { uses: { reason: string; tables: string[]; statements: number }[]; problems: string[] } {
  // Comments out (a `//` inside a string, as in a URL, is left alone: it follows a colon or a quote).
  const text = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[\s;{}(),])\/\/[^\n]*/g, '$1');
  const uses: { reason: string; tables: string[]; statements: number }[] = [];
  const problems: string[] = [];
  if (/\*\s+as\s+\w+\s+from\s+['"][^'"]*db\/index['"]/.test(text) && /\.\s*acrossWorkspaces\b/.test(text)) problems.push('acrossWorkspaces is called through a namespace import: import it by name');
  const mentions = text.match(/\bacrossWorkspaces\b/g)?.length ?? 0;
  const imports = text.match(/import\s*(?:type\s*)?\{[^}]*\bacrossWorkspaces\b(?!\s+as\b)[^}]*\}\s*from/g)?.length ?? 0;
  const call = /(?<![.\w$])acrossWorkspaces\s*\(\s*\{([^{}]*)\}\s*,/g;
  let calls = 0;
  for (const m of text.matchAll(call)) {
    calls++;
    const body = (m[1] as string).trim().replace(/,\s*$/, '');
    const literal = /^reason:\s*(?:'([^'\\\n]+)'|"([^"\\\n]+)")\s*,\s*tables:\s*\[([^\]]*)\]\s*(?:,\s*statements:\s*(\d+)\s*)?$/.exec(body);
    const tables = literal ? (literal[3] as string).split(',').map((t) => t.trim()).filter((t) => t !== '') : [];
    if (!literal || tables.length === 0 || !tables.every((t) => /^'[a-z_]+'$|^"[a-z_]+"$/.test(t))) {
      problems.push(`an acrossWorkspaces() call whose reason, tables or statements are not written as literals: { ${body.slice(0, 80)} }`);
      continue;
    }
    uses.push({ reason: (literal[1] ?? literal[2]) as string, tables: tables.map((t) => t.slice(1, -1)), statements: literal[4] ? Number(literal[4]) : 1 });
  }
  if (mentions !== imports + calls) problems.push(`acrossWorkspaces is named ${mentions} times but imported ${imports} and called directly ${calls} times: some use is not a direct call (an alias, a reference, a call with a non-literal first argument)`);
  return { uses, problems };
}
