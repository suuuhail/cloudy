/**
 * Regression test from the M1 review: row-level security for the app role, attacked with a second workspace created directly in
 * SQL (first-run.md §6, §11, §13.3), plus the catalog-level escape hatches (TRUNCATE, ownership,
 * role membership) and the single-owner trigger (first-run.md §11).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import { toJson, withWorkspaceOn } from '../../src/db/index';
import type { DB } from '../../src/db/types';
import { emitEvent } from '../../src/events/index';
import { insertCredential } from '../../src/vault/credentials';
import { Vault } from '../../src/vault/index';
import { useTestDatabase } from '../helpers/db';
import { addMember, createUser, createWorkspace } from '../helpers/fixtures';

const tdb = useTestDatabase();
const vault = Vault.fromBase64(randomBytes(32).toString('base64'));

/** Seeds one row in (nearly) every tenant table of a workspace, as the owner role. */
async function seedTenant(owner: Kysely<DB>, workspaceId: string, userId: string) {
  const credId = await insertCredential(owner, vault, { workspaceId, ownerKind: 'channel', ownerId: null, kind: 'token', secret: { accessToken: `tok-${workspaceId}` } });
  const appSecret = await insertCredential(owner, vault, { workspaceId, ownerKind: 'app', ownerId: null, kind: 'client_secret', secret: { clientSecret: `sec-${workspaceId}` } });
  const app = await owner.insertInto('app_credential').values({ workspace_id: workspaceId, platform: 'youtube', client_id: 'cid', secret_credential_id: appSecret }).returning('id').executeTakeFirstOrThrow();
  const channel = await owner
    .insertInto('channel')
    .values({ workspace_id: workspaceId, connector_id: 'sandbox', external_id: randomUUID(), display_name: 'B channel', credential_id: credId, app_credential_id: app.id })
    .returning('id')
    .executeTakeFirstOrThrow();
  const piece = await owner.insertInto('piece').values({ workspace_id: workspaceId, base_text: 'B secret draft' }).returning('id').executeTakeFirstOrThrow();
  await owner.insertInto('variant').values({ workspace_id: workspaceId, piece_id: piece.id, channel_id: channel.id }).execute();
  const now = new Date();
  const delivery = await owner
    .insertInto('delivery')
    .values({ workspace_id: workspaceId, piece_id: piece.id, channel_id: channel.id, occurrence_at: now, prepare_at: now, due_at: now, state: 'scheduled' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const part = await owner.insertInto('part').values({ workspace_id: workspaceId, delivery_id: delivery.id, seq: 1 }).returning('id').executeTakeFirstOrThrow();
  await owner.insertInto('attempt').values({ workspace_id: workspaceId, part_id: part.id, attempt_no: 1, idem_key: `cc:${part.id}`, deadline_at: new Date(Date.now() + 30_000) }).execute();
  const asset = await owner
    .insertInto('asset')
    .values({ workspace_id: workspaceId, storage_key: `ab/${'a'.repeat(64)}`, original_name: 'b.jpg', mime: 'image/jpeg', bytes: 10, sha256: randomBytes(32).toString('hex'), kind: 'image', probe: toJson({}), status: 'ready' })
    .returning('id')
    .executeTakeFirstOrThrow();
  await owner.insertInto('piece_asset').values({ workspace_id: workspaceId, piece_id: piece.id, asset_id: asset.id, position: 0 }).execute();
  await owner.insertInto('part_asset').values({ workspace_id: workspaceId, part_id: part.id, asset_id: asset.id, position: 0 }).execute();
  await owner.insertInto('delivery_state_change').values({ workspace_id: workspaceId, delivery_id: delivery.id, from_state: 'draft', to_state: 'scheduled', reason: 'x', actor: 'user', at: now }).execute();
  const ev = await emitEvent(owner, { type: 'delivery.scheduled', subjectKind: 'delivery', subjectId: delivery.id, workspaceId, payload: { deliveryId: delivery.id } });
  await owner.insertInto('notification').values({ workspace_id: workspaceId, event_id: ev.id, user_id: userId, title: 'B note', body: '' }).execute();
  return { channelId: channel.id, credId, deliveryId: delivery.id, partId: part.id, assetId: asset.id };
}

const TENANT_TABLES = [
  'credential',
  'app_credential',
  'channel',
  'piece',
  'variant',
  'delivery',
  'delivery_state_change',
  'part',
  'attempt',
  'asset',
  'piece_asset',
  'part_asset',
  'event',
  'notification',
  'member',
] as const;

describe('app role vs. a second workspace created in SQL', () => {
  it('cannot read, update or delete any of the other workspace’s rows', async () => {
    const { dbs } = tdb();
    const a = await createWorkspace(dbs.owner, { name: 'A' });
    const b = await createWorkspace(dbs.owner, { name: 'B' });
    const ua = await createUser(dbs.owner);
    const ub = await createUser(dbs.owner);
    await addMember(dbs.owner, a, ua);
    await addMember(dbs.owner, b, ub);
    await seedTenant(dbs.owner, b, ub);

    for (const table of TENANT_TABLES) {
      const seen = await withWorkspaceOn(dbs.app, a, (trx) => sql<{ n: number }>`select count(*)::int as n from ${sql.table(table)} where workspace_id = ${b}`.execute(trx), { userId: ua });
      expect(seen.rows[0]?.n, `select ${table}`).toBe(0);
      if (table === 'event' || table === 'delivery_state_change') continue; // append-only: update/delete revoked
      const upd = await withWorkspaceOn(dbs.app, a, (trx) => sql`update ${sql.table(table)} set updated_at = now() where workspace_id = ${b}`.execute(trx));
      expect(Number(upd.numAffectedRows ?? 0n), `update ${table}`).toBe(0);
      if (table === 'attempt') continue; // delete revoked
      const del = await withWorkspaceOn(dbs.app, a, (trx) => sql`delete from ${sql.table(table)} where workspace_id = ${b}`.execute(trx));
      expect(Number(del.numAffectedRows ?? 0n), `delete ${table}`).toBe(0);
    }
    const ws = await withWorkspaceOn(dbs.app, a, (trx) => trx.selectFrom('workspace').select('id').execute(), { userId: ua });
    expect(ws.map((w) => w.id)).toEqual([a]);
  });

  it('cannot move its own rows into the other workspace or insert there', async () => {
    const { dbs } = tdb();
    const a = await createWorkspace(dbs.owner);
    const b = await createWorkspace(dbs.owner);
    const piece = await dbs.owner.insertInto('piece').values({ workspace_id: a, base_text: 'mine' }).returning('id').executeTakeFirstOrThrow();
    await expect(withWorkspaceOn(dbs.app, a, (trx) => trx.updateTable('piece').set({ workspace_id: b }).where('id', '=', piece.id).execute())).rejects.toThrow();
    await expect(withWorkspaceOn(dbs.app, a, (trx) => trx.insertInto('channel').values({ workspace_id: b, connector_id: 'sandbox', external_id: 'x', display_name: 'x' }).execute())).rejects.toThrow();
    await expect(withWorkspaceOn(dbs.app, a, (trx) => trx.insertInto('workspace').values({ id: randomUUID(), name: 'side door' }).execute())).rejects.toThrow();
  });

  it('every public table with a workspace_id column has RLS enabled and a policy', async () => {
    const { dbs } = tdb();
    const r = await sql<{ relname: string; relrowsecurity: boolean; policies: number }>`
      select c.relname, c.relrowsecurity, (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'workspace_id' and not a.attisdropped)`.execute(dbs.owner);
    const bad = r.rows.filter((x) => !x.relrowsecurity || x.policies === 0).map((x) => x.relname);
    expect(bad).toEqual([]);
  });

  it('the app role has no catalog-level way around RLS (TRUNCATE, ownership, role membership, pg-boss)', async () => {
    const { dbs } = tdb();
    const r = await sql<{ t: string; truncate: boolean; owner: string }>`
      select c.relname as t, has_table_privilege('cloudclipp_app', c.oid, 'TRUNCATE') as truncate, pg_get_userbyid(c.relowner) as owner
      from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r'`.execute(dbs.owner);
    expect(r.rows.filter((x) => x.truncate).map((x) => x.t)).toEqual([]);
    expect(r.rows.filter((x) => x.owner === 'cloudclipp_app' || x.owner === 'cloudclipp_worker').map((x) => x.t)).toEqual([]);
    const m = await sql<{ worker: boolean; pgboss: boolean }>`
      select pg_has_role('cloudclipp_app', 'cloudclipp_worker', 'MEMBER') as worker, has_schema_privilege('cloudclipp_app', 'pgboss', 'USAGE') as pgboss`.execute(dbs.owner);
    expect(m.rows[0]).toEqual({ worker: false, pgboss: false });
  });
});

describe('single-owner backstop (first-run.md §11)', () => {
  it('the app role cannot create a second user by flipping the test-only GUC', async () => {
    const { dbs } = tdb();
    await createUser(dbs.owner); // the "owner" (createUser lifts the trigger for its own insert)
    // cc_first_user_only() trusts a session GUC that ANY role may set: the runtime role can disarm it.
    const attempt = dbs.app.transaction().execute(async (trx) => {
      await sql`select set_config('cloudclipp.allow_additional_users', 'on', true)`.execute(trx);
      await trx.insertInto('user').values({ id: randomBytes(16).toString('hex'), name: 'Intruder', email: `intruder-${randomUUID()}@example.com`, emailVerified: false, image: null }).execute();
    });
    await expect(attempt).rejects.toThrow(/already has an owner/);
  });
});
