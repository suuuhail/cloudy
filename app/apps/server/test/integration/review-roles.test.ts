/**
 * Regression test from the M1 review: which database roles HTTP request handlers on PORT actually use.
 *
 * first-run.md §5/§11: the app role (RLS) serves API requests through withWorkspace(); the worker
 * role (BYPASSRLS) is the engine's; the owner role is for migrations. A recording proxy on the
 * worker and owner Kysely instances shows every request that reaches them.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Kysely } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { toJson } from '../../src/db/index';
import type { DB } from '../../src/db/types';
import { createMediaService } from '../../src/media/index';
import { Vault } from '../../src/vault/index';
import { useTestDatabase, type TestDatabase } from '../helpers/db';
import { createTestApp, signUp, silentLogger, testConfig } from '../helpers/fixtures';

const tdb = useTestDatabase();

const USE = new Set(['selectFrom', 'insertInto', 'updateTable', 'deleteFrom', 'transaction', 'getExecutor', 'executeQuery', 'connection', 'with']);

function recording(db: Kysely<DB>, label: string, hits: string[], current: () => string): Kysely<DB> {
  return new Proxy(db, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof prop === 'string' && USE.has(prop)) hits.push(`${label} <- ${current()}`);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

describe('privileged roles reachable from request handlers', () => {
  let dataDir = '';
  afterAll(async () => {
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it('no request handler uses the worker (BYPASSRLS) or owner (superuser in dev) role', async () => {
    const t = tdb();
    const hits: string[] = [];
    let route = 'setup';
    const dbs = { ...t.dbs, worker: recording(t.dbs.worker, 'worker', hits, () => route), owner: recording(t.dbs.owner, 'owner', hits, () => route) };
    const tp: TestDatabase = { ...t, dbs };
    dataDir = await mkdtemp(join(tmpdir(), 'cc-review-roles-'));
    const config = testConfig(t, { DATA_DIR: dataDir });
    const vault = Vault.fromBase64(config.CLOUDCLIPP_KEK);
    const media = createMediaService({ config, dbs, log: silentLogger(), vault });
    const ta = createTestApp(tp, { config, vault, media });
    const cookie = await signUp(ta);
    const me = (await (await ta.app.request('/api/me', { headers: { cookie } })).json()) as { workspace: { id: string } };
    const asset = await t.dbs.owner
      .insertInto('asset')
      .values({ workspace_id: me.workspace.id, storage_key: `ab/${'a'.repeat(64)}`, original_name: 'x.jpg', mime: 'image/jpeg', bytes: 1, sha256: 'a'.repeat(64), kind: 'image', probe: toJson({}), status: 'ready' })
      .returning('id')
      .executeTakeFirstOrThrow();
    hits.length = 0;

    route = 'GET /api/healthz (public, no session)';
    await ta.app.request('/api/healthz');
    route = 'DELETE /api/media/:id';
    const del = await ta.app.request(`/api/media/${asset.id}`, { method: 'DELETE', headers: { origin: config.appOrigin, cookie } });
    expect(del.status).toBe(204);
    route = 'POST /api/connect/sandbox';
    const sb = await ta.app.request('/api/connect/sandbox', { method: 'POST', headers: { origin: config.appOrigin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ profile: 'reliable', idempotency: 'native_key' }) });
    expect(sb.status).toBe(201);
    const channelId = ((await sb.json()) as { channel: { id: string } }).channel.id;
    route = 'POST /api/pieces';
    const pc = await ta.app.request('/api/pieces', {
      method: 'POST',
      headers: { origin: config.appOrigin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ doc: {}, text: 'hello', assets: [], targets: [{ channelId, overrides: {}, settings: {} }], schedule: { mode: 'at', at: new Date(Date.now() + 3 * 3600_000).toISOString() } }),
    });
    expect(pc.status, await pc.clone().text()).toBe(201);
    const created = (await pc.json()) as { piece: { id: string }; results: { deliveryId: string }[] };
    route = 'POST /api/deliveries/:id/actions';
    const act = await ta.app.request(`/api/deliveries/${created.results[0]?.deliveryId ?? ''}/actions`, { method: 'POST', headers: { origin: config.appOrigin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'cancel' }) });
    expect(act.status, await act.clone().text()).toBe(200);
    route = 'GET /api/doctor';
    await ta.app.request('/api/doctor', { headers: { cookie } });

    expect([...new Set(hits)]).toEqual([]);
  }, 60_000);

  it('the worker role cannot read Better Auth tables (password hashes, session tokens): least privilege', async () => {
    const t = tdb();
    // The engine never needs Better Auth secrets (migration 0004 revokes them from the worker role).
    for (const table of ['account', 'session', 'user', 'verification'] as const) {
      await expect(t.dbs.worker.selectFrom(table).selectAll().execute(), table).rejects.toThrow(/permission denied/);
    }
    // The worker still writes notifications (their foreign key to "user" is checked with the owner's rights).
    const owner = await t.dbs.owner.selectFrom('member').select(['workspace_id', 'user_id']).executeTakeFirst();
    if (owner) {
      const ev = await t.dbs.owner
        .insertInto('event')
        .values({ workspace_id: owner.workspace_id, type: 'delivery.published', subject_kind: 'delivery', subject_id: owner.workspace_id, payload: toJson({}) })
        .returning('id')
        .executeTakeFirstOrThrow();
      await t.dbs.worker.insertInto('notification').values({ workspace_id: owner.workspace_id, event_id: ev.id, user_id: owner.user_id, title: 't' }).execute();
    }
  });
});
