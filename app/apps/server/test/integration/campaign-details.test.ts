/**
 * Campaign details (ADR 0012), through the HTTP app:
 *
 * - who may use the Campaigns section: the owner always; an invited user only once the owner
 *   switches Campaign tools on (Users → Access); anyone else gets 404, keys included;
 * - details are saved whole, checked, and read back; channels must be the user's own, connected,
 *   on a platform Cloudy posts, one per platform when the campaign asks;
 * - the Active switch, and that each user sees only their own campaigns.
 */
import { randomUUID } from 'node:crypto';
import { emptyCampaignDetails, type CampaignDetailResponse, type CampaignDetails, type CreateApiKeyResponse, type ListCampaignDetailsResponse, type ListUsersResponse } from '@cloudclipp/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, jsonInit, signUp, type TestApp } from '../helpers/fixtures';
import { makeInvite, meOf, problemCode } from '../helpers/users';

const tdb = useTestDatabase();

let ta: TestApp;
let owner = '';
let ownerId = '';
let ownerWs = '';
let friend = '';
let friendId = '';
let friendWs = '';

const send = (cookie: string, method: string, path: string, body?: unknown): Promise<Response> => Promise.resolve(ta.app.request(path, jsonInit(ta.deps, method, body, cookie)));
const program = (key: string, method: string, path: string, body?: unknown): Promise<Response> =>
  Promise.resolve(
    ta.app.request(path, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );

async function me(cookie: string): Promise<{ campaignTools: boolean }> {
  const res = await ta.app.request('/api/me', { headers: { cookie } });
  expect(res.status).toBe(200);
  return (await res.json()) as { campaignTools: boolean };
}

async function addCampaign(cookie: string, name: string): Promise<string> {
  const res = await send(cookie, 'POST', '/api/campaigns', { name });
  expect(res.status, await res.clone().text()).toBe(201);
  return ((await res.json()) as { campaign: { id: string } }).campaign.id;
}

async function addChannel(workspaceId: string, connectorId: 'instagram' | 'youtube' | 'facebook', displayName: string): Promise<string> {
  const id = randomUUID();
  await tdb().dbs.owner.insertInto('channel').values({ id, workspace_id: workspaceId, connector_id: connectorId, external_id: `ext-${id}`, display_name: displayName, handle: displayName.toLowerCase() }).execute();
  return id;
}

function details(over: Partial<CampaignDetails> = {}): CampaignDetails {
  return {
    ...emptyCampaignDetails(),
    marketplace: 'Example Market',
    marketplaceRef: 'abc123',
    submitUrl: 'https://marketplace.example/c/campaigns/abc123',
    gate: 'submit-after-post',
    submitWithinMinutes: 30,
    platforms: { instagram: 'cloudy', tiktok: 'manual' },
    place: 'houston',
    caption: { parts: ['hook', 'tease', 'question', 'cta', 'mentions', 'hashtags'], maxChars: 600, emoji: 'cta-only', style: 'third person' },
    requiredLines: ['learn more → link in bio'],
    requiredMentions: ['@brandhandle', ['@a.b', '@c_d']],
    requiredHashtags: ['#AI'],
    hashtagCount: [4, 5],
    disclosure: { inCaption: false, platformLabel: false },
    bannedWords: ['guaranteed'],
    byHand: ['Post to TikTok by hand'],
    pcFolder: 'brand clips',
    ...over,
  };
}

const put = (cookie: string, id: string, d: unknown) => send(cookie, 'PUT', `/api/campaign-details/${id}`, { details: d });

beforeAll(async () => {
  ta = createTestApp(tdb());
  owner = await signUp(ta, { email: 'owner-campaigns@example.com', name: 'Owner' });
  const om = await meOf(ta, owner);
  ownerId = om.user.id;
  ownerWs = om.workspace.id;
  const inv = await makeInvite(ta, owner, 'campaign tools');
  friend = await signUp(ta, { email: 'friend-campaigns@example.com', name: 'Friend', invite: inv.code });
  const fm = await meOf(ta, friend);
  friendId = fm.user.id;
  friendWs = fm.workspace.id;
});

describe('who may use the Campaigns section', () => {
  it('the owner always may; an invited user gets 404 until the owner switches it on', async () => {
    expect((await me(owner)).campaignTools).toBe(true);
    expect((await me(friend)).campaignTools).toBe(false);
    const id = randomUUID();
    for (const [method, path, body] of [
      ['GET', '/api/campaign-details'],
      ['GET', `/api/campaign-details/${id}`],
      ['PUT', `/api/campaign-details/${id}`, { details: details() }],
      ['PUT', `/api/campaign-details/${id}/active`, { active: false }],
    ] as const) {
      const res = await send(friend, method, path, body);
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    // The plain label stays for everyone.
    expect((await send(friend, 'GET', '/api/campaigns')).status).toBe(200);

    const users = (await (await send(owner, 'GET', '/api/users')).json()) as ListUsersResponse;
    expect(users.users.map((u) => [u.isOwner, u.campaignTools])).toEqual([
      [true, true],
      [false, false],
    ]);
  });

  it('only the owner switches it, never for their own account', async () => {
    expect((await send(friend, 'PUT', `/api/users/${friendId}/campaign-tools`, { on: true })).status).toBe(404);
    const self = await send(owner, 'PUT', `/api/users/${ownerId}/campaign-tools`, { on: false });
    expect(self.status).toBe(409);
    expect(await problemCode(self)).toBe('owner_account');
    expect((await send(owner, 'PUT', '/api/users/nobody-at-all/campaign-tools', { on: true })).status).toBe(404);
  });

  it('switched on, the user sees the section with their own campaigns only', async () => {
    const ownerCampaign = await addCampaign(owner, 'Owner Only');
    expect((await send(owner, 'PUT', `/api/users/${friendId}/campaign-tools`, { on: true })).status).toBe(204);
    expect((await me(friend)).campaignTools).toBe(true);

    const mine = await addCampaign(friend, 'Friend Campaign');
    const list = (await (await send(friend, 'GET', '/api/campaign-details')).json()) as ListCampaignDetailsResponse;
    expect(list.items.map((c) => c.id)).toEqual([mine]);
    expect((await send(friend, 'GET', `/api/campaign-details/${ownerCampaign}`)).status).toBe(404);
    expect((await put(friend, ownerCampaign, details({ platforms: {} }))).status).toBe(404);
    expect((await send(friend, 'PUT', `/api/campaign-details/${ownerCampaign}/active`, { active: false })).status).toBe(404);

    // Switched off again: gone, and their campaign is kept.
    expect((await send(owner, 'PUT', `/api/users/${friendId}/campaign-tools`, { on: false })).status).toBe(204);
    expect((await send(friend, 'GET', '/api/campaign-details')).status).toBe(404);
    const kept = await tdb().dbs.owner.selectFrom('campaign').select('id').where('workspace_id', '=', friendWs).execute();
    expect(kept.map((r) => r.id)).toEqual([mine]);
  });
});

describe('campaign details', () => {
  it('start empty, are saved whole and read back with their channels', async () => {
    const id = await addCampaign(owner, 'Brand Clips');
    const fresh = (await (await send(owner, 'GET', `/api/campaign-details/${id}`)).json()) as CampaignDetailResponse;
    expect(fresh.campaign).toMatchObject({ name: 'Brand Clips', active: true, activeChangedAt: null, detailsUpdatedAt: null, channels: [] });
    expect(fresh.campaign.details).toEqual(emptyCampaignDetails());

    const ig = await addChannel(ownerWs, 'instagram', 'Main Account');
    const saved = await put(owner, id, details({ channelIds: [ig, ig] }));
    expect(saved.status, await saved.clone().text()).toBe(200);
    const body = (await saved.json()) as CampaignDetailResponse;
    expect(body.campaign.details).toEqual(details({ channelIds: [ig] }));
    expect(body.campaign.detailsUpdatedAt).not.toBeNull();
    expect(body.campaign.channels).toEqual([{ id: ig, connectorId: 'instagram', displayName: 'Main Account', handle: 'main account', avatarUrl: null, removed: false }]);

    const again = (await (await send(owner, 'GET', `/api/campaign-details/${id}`)).json()) as CampaignDetailResponse;
    expect(again.campaign).toEqual(body.campaign);

    // A channel removed later shows as removed; the details keep it until the next save.
    await tdb().dbs.owner.updateTable('channel').set({ deleted_at: new Date() }).where('workspace_id', '=', ownerWs).where('id', '=', ig).execute();
    const after = (await (await send(owner, 'GET', `/api/campaign-details/${id}`)).json()) as CampaignDetailResponse;
    expect(after.campaign.channels).toEqual([expect.objectContaining({ id: ig, removed: true })]);
    const refused = await put(owner, id, after.campaign.details);
    expect(refused.status).toBe(422);
    expect(await problemCode(refused)).toBe('channel_not_found');
  });

  it('refuses channels that are not the user’s, not routed to Cloudy, or two on one platform', async () => {
    const id = await addCampaign(owner, 'Second Campaign');
    const ig1 = await addChannel(ownerWs, 'instagram', 'Main IG');
    const ig2 = await addChannel(ownerWs, 'instagram', 'Second IG');
    const yt = await addChannel(ownerWs, 'youtube', 'Main YT');
    const theirs = await addChannel(friendWs, 'instagram', 'Not yours');

    const cases: [string[], Partial<CampaignDetails>, string][] = [
      [[theirs], {}, 'channel_not_found'],
      [[randomUUID()], {}, 'channel_not_found'],
      [[yt], { platforms: { instagram: 'cloudy', youtube: 'manual' } }, 'channel_not_routed'],
      [[ig1, ig2], {}, 'one_per_platform'],
    ];
    for (const [channelIds, over, code] of cases) {
      const res = await put(owner, id, details({ ...over, channelIds }));
      expect(res.status, code).toBe(422);
      expect(await problemCode(res)).toBe(code);
    }
    const ok = await put(owner, id, details({ platforms: { instagram: 'cloudy', youtube: 'cloudy', tiktok: 'manual' }, onePerPlatform: false, channelIds: [ig1, ig2, yt], title: { maxChars: 50, style: 'teaser' } }));
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(((await ok.json()) as CampaignDetailResponse).campaign.channels.map((c) => c.id)).toEqual([ig1, ig2, yt]);
  });

  it('takes a Facebook Page as a channel once Facebook is set to Cloudy posts it (ADR 0015)', async () => {
    const id = await addCampaign(owner, 'With Facebook');
    const ig = await addChannel(ownerWs, 'instagram', 'FB Test IG');
    const fb = await addChannel(ownerWs, 'facebook', 'FB Test Page');
    const off = await put(owner, id, details({ channelIds: [ig, fb] }));
    expect(off.status).toBe(422);
    expect(await problemCode(off)).toBe('channel_not_routed');
    const ok = await put(owner, id, details({ platforms: { instagram: 'cloudy', facebook: 'cloudy' }, channelIds: [ig, fb] }));
    expect(ok.status, await ok.clone().text()).toBe(200);
    const saved = ((await ok.json()) as CampaignDetailResponse).campaign;
    expect(saved.details.platforms).toEqual({ instagram: 'cloudy', facebook: 'cloudy' });
    expect(saved.channels.map((c) => [c.id, c.connectorId])).toEqual([
      [ig, 'instagram'],
      [fb, 'facebook'],
    ]);
  });

  it('checks the values themselves', async () => {
    const id = await addCampaign(owner, 'Checks');
    const bad: [string, unknown][] = [
      ['http link', details({ submitUrl: 'http://example.com' } as Partial<CampaignDetails>)],
      ['deadline without the gate', details({ gate: 'none' })],
      ['hashtags upside down', details({ hashtagCount: [5, 4] })],
      ['no room for required tags', details({ requiredHashtags: ['#a', '#b', '#c'], hashtagCount: [0, 2] })],
      ['title too long', details({ title: { maxChars: 101, style: '' } })],
      ['Cloudy cannot post TikTok', { ...details(), platforms: { tiktok: 'cloudy' } }],
      ['a path, not a folder name', details({ pcFolder: '../secrets' })],
      ['a drive path', details({ pcFolder: 'C:\\Users\\someone' })],
      ['handle without @', details({ requiredMentions: ['brandhandle'] })],
      ['a key nobody knows', { ...details(), extra: true, platforms: { instagram: 'cloudy', linkedin: 'manual' } }],
    ];
    for (const [why, d] of bad) {
      const res = await put(owner, id, d);
      expect(res.status, why).toBe(400);
    }
    const stored = await tdb().dbs.owner.selectFrom('campaign').select('details').where('workspace_id', '=', ownerWs).where('id', '=', id).executeTakeFirstOrThrow();
    expect(stored.details).toBeNull();
  });
});

describe('the Active switch', () => {
  it('records when it changed, and only when it did', async () => {
    const id = await addCampaign(owner, 'Third Campaign');
    const off = (await (await send(owner, 'PUT', `/api/campaign-details/${id}/active`, { active: false })).json()) as CampaignDetailResponse;
    expect(off.campaign.active).toBe(false);
    expect(off.campaign.activeChangedAt).not.toBeNull();
    const still = (await (await send(owner, 'PUT', `/api/campaign-details/${id}/active`, { active: false })).json()) as CampaignDetailResponse;
    expect(still.campaign.activeChangedAt).toBe(off.campaign.activeChangedAt);
    const on = (await (await send(owner, 'PUT', `/api/campaign-details/${id}/active`, { active: true })).json()) as CampaignDetailResponse;
    expect(on.campaign.active).toBe(true);
  });

  it('a removed campaign leaves the section', async () => {
    const id = await addCampaign(owner, 'Gone Soon');
    expect((await send(owner, 'DELETE', `/api/campaigns/${id}`)).status).toBe(204);
    expect((await send(owner, 'GET', `/api/campaign-details/${id}`)).status).toBe(404);
    expect((await send(owner, 'PUT', `/api/campaign-details/${id}/active`, { active: false })).status).toBe(404);
    const list = (await (await send(owner, 'GET', '/api/campaign-details')).json()) as ListCampaignDetailsResponse;
    expect(list.items.map((c) => c.id)).not.toContain(id);
  });
});

describe('API keys', () => {
  it('read the details with the read scope, and change nothing without the campaigns scope', async () => {
    const made = await send(owner, 'POST', '/api/api-keys', { name: 'runner', scopes: ['read'] });
    expect(made.status).toBe(201);
    const key = ((await made.json()) as CreateApiKeyResponse).secret;
    const list = await program(key, 'GET', '/api/campaign-details');
    expect(list.status).toBe(200);
    const first = ((await list.json()) as ListCampaignDetailsResponse).items[0];
    expect(first).toBeDefined();
    const id = first?.id ?? '';
    expect((await program(key, 'GET', `/api/campaign-details/${id}`)).status).toBe(200);
    for (const [path, body] of [
      [`/api/campaign-details/${id}`, { details: details() }],
      [`/api/campaign-details/${id}/active`, { active: false }],
    ] as const) {
      const res = await program(key, 'PUT', path, body);
      expect(res.status).toBe(403);
      expect(await problemCode(res)).toBe('key_scope');
    }
  });

  it('set a campaign up with the campaigns scope: make it, save its details, switch it off', async () => {
    const made = await send(owner, 'POST', '/api/api-keys', { name: 'set up', scopes: ['read', 'drafts', 'campaigns'] });
    expect(made.status).toBe(201);
    const key = ((await made.json()) as CreateApiKeyResponse).secret;
    const created = await program(key, 'POST', '/api/campaigns', { name: 'Key Made Campaign' });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { campaign: { id: string } }).campaign.id;
    const saved = await program(key, 'PUT', `/api/campaign-details/${id}`, { details: details({ remindAtClipsLeft: 5 }) });
    expect(saved.status, await saved.clone().text()).toBe(200);
    const body = (await saved.json()) as CampaignDetailResponse;
    expect(body.campaign.details.remindAtClipsLeft).toBe(5);
    expect(body.campaign.detailsUpdatedAt).not.toBeNull();
    const off = await program(key, 'PUT', `/api/campaign-details/${id}/active`, { active: false });
    expect(off.status).toBe(200);
    expect(((await off.json()) as CampaignDetailResponse).campaign.active).toBe(false);
    // The same checks as the browser's: a channel of another user is refused.
    const bad = await program(key, 'PUT', `/api/campaign-details/${id}`, { details: details({ platforms: { instagram: 'cloudy' }, channelIds: [randomUUID()] }) });
    expect(bad.status).toBe(422);
    // Removing a campaign still needs the browser.
    expect((await program(key, 'DELETE', `/api/campaigns/${id}`)).status).toBe(403);
  });

  it('a key of a user without Campaign tools gets 404, whatever its scopes', async () => {
    expect((await send(owner, 'PUT', `/api/users/${friendId}/campaign-tools`, { on: false })).status).toBe(204);
    const made = await send(friend, 'POST', '/api/api-keys', { name: 'friend', scopes: ['read', 'drafts', 'campaigns'] });
    expect(made.status).toBe(201);
    const key = ((await made.json()) as CreateApiKeyResponse).secret;
    expect((await program(key, 'GET', '/api/campaign-details')).status).toBe(404);
    const theirs = await program(key, 'POST', '/api/campaigns', { name: 'Friend Label' });
    expect(theirs.status).toBe(201);
    const id = ((await theirs.json()) as { campaign: { id: string } }).campaign.id;
    expect((await program(key, 'PUT', `/api/campaign-details/${id}`, { details: details() })).status).toBe(404);
    expect((await program(key, 'PUT', `/api/campaign-details/${id}/active`, { active: false })).status).toBe(404);
  });
});
