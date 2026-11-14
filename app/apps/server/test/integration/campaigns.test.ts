/**
 * Campaigns (docs/spec/campaigns.md), through the HTTP app with the engine on a fake clock:
 * the owner's list, the label on a piece and its deliveries, and the guarantee that a label never
 * touches publishing (content version, delivery state and delivery version stay as they were).
 */
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CAMPAIGN_LIMIT,
  createCampaignResponseSchema,
  createPieceResponseSchema,
  listCampaignsResponseSchema,
  listDeliveriesResponseSchema,
  pieceDetailResponseSchema,
  problemDetailsSchema,
  setPieceCampaignResponseSchema,
} from '@cloudclipp/shared';
import { constraintOf, isForeignKeyViolation } from '../../src/db/errors';
import { retryOnDeadlock, withWorkspaceOn } from '../../src/db/index';
import { createHarness, runFor, sandboxChannel, type Harness } from '../engine/harness';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, createWorkspace, jsonInit, signUp, type TestApp } from '../helpers/fixtures';
import { WorkspaceFilterError } from '../helpers/workspace-filter';

const tdb = useTestDatabase({ queues: true, workerMax: 8, appMax: 6 });
let h: Harness;
let ta: TestApp;
let cookie: string;
let workspaceId: string;
let channelId: string;

beforeAll(async () => {
  h = await createHarness(tdb());
  ta = createTestApp(h.t, { config: h.config, vault: h.vault, media: h.media, http: h.http, sandbox: h.platform, now: h.clock.now, log: h.log });
  cookie = await signUp(ta, { timezone: 'Europe/London' });
  const me = (await (await ta.app.request('/api/me', { headers: { cookie } })).json()) as { workspace: { id: string } };
  workspaceId = me.workspace.id;
  channelId = await sandboxChannel(h, workspaceId, { name: 'Sandbox A', idempotency: 'record_key' });
});
afterAll(async () => {
  await h?.close();
});

const req = (method: string, path: string, body?: unknown) => ta.app.request(path, jsonInit(ta.deps, method, body, cookie));
const get = (path: string) => ta.app.request(path, { headers: { cookie } });

async function addCampaign(name: string) {
  const res = await req('POST', '/api/campaigns', { name });
  expect(res.status).toBe(201);
  return createCampaignResponseSchema.parse(await res.json()).campaign;
}

async function listNames(): Promise<string[]> {
  return listCampaignsResponseSchema.parse(await (await get('/api/campaigns')).json()).items.map((c) => c.name);
}

async function newPiece(extra: Record<string, unknown> = {}, minutesAhead = 30) {
  const at = new Date(h.clock.t + minutesAhead * 60_000).toISOString();
  const res = await req('POST', '/api/pieces', { doc: {}, text: 'Campaign test', targets: [{ channelId }], schedule: { mode: 'at', at }, ...extra });
  return res;
}

async function detail(pieceId: string) {
  return pieceDetailResponseSchema.parse(await (await get(`/api/pieces/${pieceId}`)).json());
}

describe('the campaign list', () => {
  it('needs a session', async () => {
    expect((await ta.app.request('/api/campaigns')).status).toBe(401);
  });

  it('starts empty, adds cleaned names and lists them by name', async () => {
    expect(await listNames()).toEqual([]);
    const spring = await addCampaign('  Spring   Launch ');
    expect(spring.name).toBe('Spring Launch');
    await addCampaign('autumn');
    expect(await listNames()).toEqual(['autumn', 'Spring Launch']);
  });

  it('treats names that differ only by letter case as one campaign (409)', async () => {
    const res = await req('POST', '/api/campaigns', { name: 'SPRING launch' });
    expect(res.status).toBe(409);
    expect(problemDetailsSchema.parse(await res.json()).code).toBe('campaign_exists');
  });

  it('rejects an empty name and one over 80 characters', async () => {
    expect((await req('POST', '/api/campaigns', { name: '   ' })).status).toBe(400);
    expect((await req('POST', '/api/campaigns', { name: 'x'.repeat(81) })).status).toBe(400);
    expect((await req('POST', '/api/campaigns', { name: 'x'.repeat(80) })).status).toBe(201);
  });

  it('answers 404 when removing a campaign that does not exist', async () => {
    expect((await req('DELETE', `/api/campaigns/${randomUUID()}`)).status).toBe(404);
  });
});

describe('a campaign on a post', () => {
  it('defaults to none', async () => {
    const created = createPieceResponseSchema.parse(await (await newPiece()).json());
    expect(created.piece.campaign).toBeNull();
    const d = await detail(created.piece.id);
    expect(d.piece.campaign).toBeNull();
    expect(d.deliveries[0]?.campaign).toBeNull();
  });

  it('is saved with a new post and shown on the piece and its deliveries', async () => {
    const campaign = await addCampaign('Launch week');
    const res = await newPiece({ campaignId: campaign.id });
    expect(res.status).toBe(201);
    const created = createPieceResponseSchema.parse(await res.json());
    expect(created.piece.campaign).toEqual({ id: campaign.id, name: 'Launch week', removed: false });

    const d = await detail(created.piece.id);
    expect(d.piece.campaign?.name).toBe('Launch week');
    expect(d.deliveries[0]?.campaign?.id).toBe(campaign.id);

    const list = listDeliveriesResponseSchema.parse(await (await get('/api/deliveries')).json());
    expect(list.items.find((i) => i.pieceId === created.piece.id)?.campaign?.name).toBe('Launch week');
  });

  it('can be changed or cleared by an edit without bumping the content version', async () => {
    const first = await addCampaign('Edit one');
    const second = await addCampaign('Edit two');
    const created = createPieceResponseSchema.parse(await (await newPiece({ campaignId: first.id })).json());

    const changed = await req('PATCH', `/api/pieces/${created.piece.id}`, { expectedContentVersion: 1, campaignId: second.id });
    expect(changed.status).toBe(200);
    const afterChange = pieceDetailResponseSchema.parse(await changed.json());
    expect(afterChange.piece.campaign?.id).toBe(second.id);
    expect(afterChange.piece.contentVersion).toBe(1);

    // Leaving campaignId out keeps it; null clears it.
    const untouched = pieceDetailResponseSchema.parse(await (await req('PATCH', `/api/pieces/${created.piece.id}`, { expectedContentVersion: 1, title: 'Renamed' })).json());
    expect(untouched.piece.campaign?.id).toBe(second.id);
    const version = untouched.piece.contentVersion; // the title edit may have bumped it; the campaign must not
    const cleared = pieceDetailResponseSchema.parse(await (await req('PATCH', `/api/pieces/${created.piece.id}`, { expectedContentVersion: version, campaignId: null })).json());
    expect(cleared.piece.campaign).toBeNull();
    expect(cleared.piece.contentVersion).toBe(version);
  });

  it('refuses an unknown campaign and creates nothing (422)', async () => {
    const before = await h.t.dbs.owner.selectFrom('piece').select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
    const res = await newPiece({ campaignId: randomUUID() });
    expect(res.status).toBe(422);
    expect(problemDetailsSchema.parse(await res.json()).code).toBe('campaign_not_found');
    const after = await h.t.dbs.owner.selectFrom('piece').select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
    expect(Number(after.n)).toBe(Number(before.n));
  });

  it("cannot use another workspace's campaign, and cannot see it", async () => {
    const other = await createWorkspace(h.t.dbs.owner, { name: 'Other' });
    const foreign = await h.t.dbs.owner.insertInto('campaign').values({ workspace_id: other, name: 'Theirs', name_key: 'theirs' }).returning('id').executeTakeFirstOrThrow();

    const res = await newPiece({ campaignId: foreign.id });
    expect(res.status).toBe(422);
    expect(problemDetailsSchema.parse(await res.json()).code).toBe('campaign_not_found');
    expect(await listNames()).not.toContain('Theirs');
    expect((await req('DELETE', `/api/campaigns/${foreign.id}`)).status).toBe(404);

    // There is no row-level security on MariaDB. What keeps the other workspace's campaign out
    // of reach is the workspace_id condition in every statement of src/campaigns.ts: asked with
    // my workspace id, none of its functions finds, labels with, or removes the foreign row.
    const mine = createPieceResponseSchema.parse(await (await newPiece()).json());
    const campaigns = await import('../../src/campaigns');
    expect((await campaigns.campaignRefs(h.t.dbs.app, workspaceId, [foreign.id])).size).toBe(0);
    expect((await campaigns.listCampaigns(h.t.dbs.app, workspaceId)).map((c) => c.id)).not.toContain(foreign.id);
    expect(await withWorkspaceOn(h.t.dbs.app, workspaceId, (trx) => campaigns.assignCampaign(trx, workspaceId, mine.piece.id, foreign.id))).toEqual({ ok: false, reason: 'campaign_not_found' });
    expect(await withWorkspaceOn(h.t.dbs.app, workspaceId, (trx) => campaigns.removeCampaign(trx, workspaceId, foreign.id, new Date()))).toBe(false);
    // The same name in my workspace is a campaign of its own; theirs is untouched by all of it.
    const sameName = await addCampaign('Theirs');
    expect(sameName.id).not.toBe(foreign.id);
    expect(await h.t.dbs.owner.selectFrom('campaign').select(['workspace_id', 'name', 'archived_at']).where('id', '=', foreign.id).executeTakeFirstOrThrow()).toEqual({
      workspace_id: other,
      name: 'Theirs',
      archived_at: null,
    });
    // And a statement that names no workspace does not get as far as the server under test.
    await expect(h.t.dbs.app.selectFrom('campaign').select('id').execute()).rejects.toBeInstanceOf(WorkspaceFilterError);
    h.t.workspaceFilter.reset();
    // The composite foreign key stops a piece pointing across workspaces, whoever writes it.
    const crossed = await h.t.dbs.owner
      .updateTable('piece')
      .set({ campaign_id: foreign.id })
      .where('id', '=', mine.piece.id)
      .execute()
      .then(
        () => null,
        (err: unknown) => err,
      );
    expect(isForeignKeyViolation(crossed)).toBe(true);
    expect(constraintOf(crossed)).toBe('piece_campaign_fk');
  });
});

describe('a campaign is only a label', () => {
  it('can be set on a scheduled post without touching its content version or its delivery', async () => {
    const campaign = await addCampaign('Label only');
    const created = createPieceResponseSchema.parse(await (await newPiece()).json());
    const before = await detail(created.piece.id);

    const res = await req('PUT', `/api/pieces/${created.piece.id}/campaign`, { campaignId: campaign.id });
    expect(res.status).toBe(200);
    expect(setPieceCampaignResponseSchema.parse(await res.json()).campaign).toEqual({ id: campaign.id, name: 'Label only', removed: false });

    const after = await detail(created.piece.id);
    expect(after.piece.campaign?.id).toBe(campaign.id);
    expect(after.piece.contentVersion).toBe(before.piece.contentVersion);
    expect(after.deliveries[0]?.state).toBe(before.deliveries[0]?.state);
    expect(after.deliveries[0]?.version).toBe(before.deliveries[0]?.version);
    expect(after.deliveries[0]?.contentVersion).toBe(before.deliveries[0]?.contentVersion);
    expect(after.deliveries[0]?.dueAt).toBe(before.deliveries[0]?.dueAt);
  });

  it('can be set after the post is published, and the post stays published', async () => {
    const campaign = await addCampaign('After the fact');
    const res = await req('POST', '/api/pieces', { doc: {}, text: 'Publish me', targets: [{ channelId }], schedule: { mode: 'now' } });
    const created = createPieceResponseSchema.parse(await res.json());
    await runFor(h, 30_000);
    const published = await detail(created.piece.id);
    expect(published.deliveries[0]?.state).toBe('published');

    // Content edits are closed for a published post; the label is not content.
    const put = await req('PUT', `/api/pieces/${created.piece.id}/campaign`, { campaignId: campaign.id });
    expect(put.status).toBe(200);
    const after = await detail(created.piece.id);
    expect(after.piece.campaign?.name).toBe('After the fact');
    expect(after.deliveries[0]?.state).toBe('published');
    expect(after.deliveries[0]?.version).toBe(published.deliveries[0]?.version);

    const cleared = await req('PUT', `/api/pieces/${created.piece.id}/campaign`, { campaignId: null });
    expect(setPieceCampaignResponseSchema.parse(await cleared.json()).campaign).toBeNull();
  });

  it('answers 404 for an unknown piece', async () => {
    expect((await req('PUT', `/api/pieces/${randomUUID()}/campaign`, { campaignId: null })).status).toBe(404);
  });
});

describe('removing a campaign', () => {
  it('deletes one that no post uses', async () => {
    const unused = await addCampaign('Never used');
    expect((await req('DELETE', `/api/campaigns/${unused.id}`)).status).toBe(204);
    expect(await listNames()).not.toContain('Never used');
    expect(await h.t.dbs.owner.selectFrom('campaign').select('id').where('id', '=', unused.id).execute()).toEqual([]);
  });

  it('keeps the label on posts that used it, stops new use, and comes back when the name is added again', async () => {
    const summer = await addCampaign('Summer');
    const labelled = createPieceResponseSchema.parse(await (await newPiece({ campaignId: summer.id })).json());
    const plain = createPieceResponseSchema.parse(await (await newPiece()).json());

    expect((await req('DELETE', `/api/campaigns/${summer.id}`)).status).toBe(204);
    expect(await listNames()).not.toContain('Summer');
    expect((await detail(labelled.piece.id)).piece.campaign).toEqual({ id: summer.id, name: 'Summer', removed: true });

    // It cannot be newly chosen...
    const fresh = await newPiece({ campaignId: summer.id });
    expect(fresh.status).toBe(422);
    expect(problemDetailsSchema.parse(await fresh.json()).code).toBe('campaign_removed');
    const put = await req('PUT', `/api/pieces/${plain.piece.id}/campaign`, { campaignId: summer.id });
    expect(put.status).toBe(422);
    // ...but the post that already carries it may keep it through an edit.
    const kept = await req('PATCH', `/api/pieces/${labelled.piece.id}`, { expectedContentVersion: 1, title: 'Still summer', campaignId: summer.id });
    expect(kept.status).toBe(200);
    expect(pieceDetailResponseSchema.parse(await kept.json()).piece.campaign?.removed).toBe(true);

    // Adding the name again (any letter case) restores the same campaign with the new spelling.
    const again = await addCampaign('SUMMER');
    expect(again.id).toBe(summer.id);
    expect((await detail(labelled.piece.id)).piece.campaign).toEqual({ id: summer.id, name: 'SUMMER', removed: false });
  });
});

describe('limits and privileges', () => {
  it(`stops at ${CAMPAIGN_LIMIT} campaigns in the list`, async () => {
    const other = await createWorkspace(h.t.dbs.owner, { name: 'Full' });
    await h.t.dbs.owner
      .insertInto('campaign')
      .values(Array.from({ length: CAMPAIGN_LIMIT }, (_, n) => ({ workspace_id: other, name: `c${n + 1}`, name_key: `c${n + 1}` })))
      .execute();
    const { addCampaign: add } = await import('../../src/campaigns');
    const res = await withWorkspaceOn(h.t.dbs.app, other, (trx) => add(trx, other, 'One too many'));
    expect(res).toEqual({ ok: false, reason: 'limit' });
  });

  it('answers "exists" to the loser when the same name is added twice at once, and keeps one row', async () => {
    const other = await createWorkspace(h.t.dbs.owner, { name: 'Racing' });
    const { addCampaign: add } = await import('../../src/campaigns');
    const results = await Promise.all(Array.from({ length: 4 }, () => retryOnDeadlock(h.t.dbs.app, (trx) => add(trx, other, 'Same Name'))));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).map((r) => (r.ok ? '' : r.reason))).toEqual(['exists', 'exists', 'exists']);
    expect(await h.t.dbs.owner.selectFrom('campaign').select('name').where('workspace_id', '=', other).execute()).toEqual([{ name: 'Same Name' }]);
  });

  /**
   * On Postgres the engine's database role had no right to write the campaign table. MariaDB has
   * one account and no roles, so the rule is kept where it can be: in the source. No file under
   * src/engine names the campaign table in a statement or writes a piece's campaign_id; the only
   * campaign code the engine reaches is the read-only label lookup (campaignRefs) for its views.
   */
  it('keeps the engine out of the list: nothing under src/engine writes a campaign or a campaign_id', () => {
    const dir = join(import.meta.dirname, '../../src/engine');
    const offenders: string[] = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const text = readFileSync(join(dir, file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/(^|[\s;{}(),])\/\/[^\n]*/g, '$1')
        .replace(/\s+/g, ' ');
      // The table as a query-builder argument or in raw SQL, and campaign_id as a written column.
      if (/['"`]campaign(?: as \w+)?['"`]/.test(text)) offenders.push(`${file}: names the campaign table`);
      if (/\b(?:from|join|into|update)\s+`?campaign\b/i.test(text)) offenders.push(`${file}: names the campaign table in SQL`);
      if (/\bcampaign_id\s*:/.test(text) || /\bcampaign_id\s*=(?!=)/.test(text)) offenders.push(`${file}: writes campaign_id`);
      for (const m of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"][^'"]*\/campaigns['"]/g)) {
        const names = (m[1] as string).split(',').map((n) => n.trim()).filter((n) => n !== '');
        if (names.some((n) => n !== 'campaignRefs' && n !== 'type CampaignRef')) offenders.push(`${file}: imports ${names.join(', ')} from campaigns.ts`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
