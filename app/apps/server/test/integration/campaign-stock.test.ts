/**
 * Clips left to post and the next-batch reminder (ADR 0012, campaign-stock.ts):
 *
 * - a campaign's clips left are the videos of its posts with a delivery still to publish; a clip
 *   posted to Instagram and YouTube counts once until both are out; drafts are counted apart;
 * - the reminder is armed while more clips are left than the campaign's level, fires once when the
 *   count falls to it (an event the projector turns into a notification in the bell), and is armed
 *   again by the next batch;
 * - campaigns switched off, with level 0, or never filled in are not reminded of; other
 *   workspaces' posts never count.
 */
import { randomUUID } from 'node:crypto';
import { emptyCampaignDetails, type CampaignDetailResponse, type DeliveryState, type ListNotificationsResponse } from '@cloudclipp/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { remindNextBatch } from '../../src/campaign-stock';
import { projectPendingEvents } from '../../src/events/projector';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, jsonInit, signUp, type TestApp } from '../helpers/fixtures';
import { makeInvite, meOf } from '../helpers/users';

const tdb = useTestDatabase();

let ta: TestApp;
let owner = '';
let ws = '';
let ig = '';
let yt = '';
let friend = '';
let friendWs = '';

const send = (cookie: string, method: string, path: string, body?: unknown): Promise<Response> => Promise.resolve(ta.app.request(path, jsonInit(ta.deps, method, body, cookie)));

async function addChannel(workspaceId: string, connectorId: 'instagram' | 'youtube', name: string): Promise<string> {
  const id = randomUUID();
  await tdb().dbs.owner.insertInto('channel').values({ id, workspace_id: workspaceId, connector_id: connectorId, external_id: `ext-${id}`, display_name: name, handle: name.toLowerCase() }).execute();
  return id;
}

/** A campaign with saved details posting to Instagram and YouTube; returns its id. */
async function addCampaign(cookie: string, name: string, remindAtClipsLeft = 3, channelIds: string[] = [ig, yt]): Promise<string> {
  const made = await send(cookie, 'POST', '/api/campaigns', { name });
  expect(made.status, await made.clone().text()).toBe(201);
  const id = ((await made.json()) as { campaign: { id: string } }).campaign.id;
  const saved = await send(cookie, 'PUT', `/api/campaign-details/${id}`, {
    details: { ...emptyCampaignDetails(), platforms: { instagram: 'cloudy', youtube: 'cloudy' }, channelIds, onePerPlatform: false, remindAtClipsLeft },
  });
  expect(saved.status, await saved.clone().text()).toBe(200);
  return id;
}

/**
 * One clip handed off: one uploaded video, one piece per channel (as the PC's hand-off makes
 * them), each with one delivery. Returns the delivery ids, by channel.
 */
async function addClip(workspaceId: string, campaignId: string | null, states: Partial<Record<string, DeliveryState>>): Promise<Record<string, string>> {
  const db = tdb().dbs.owner;
  const asset = await db
    .insertInto('asset')
    .values({ workspace_id: workspaceId, storage_key: `k/${randomUUID()}`, mime: 'video/mp4', bytes: 10, sha256: randomUUID().replace(/-/g, '').padEnd(64, '0'), kind: 'video', status: 'ready' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const due = new Date(Date.now() + 3600_000);
  const out: Record<string, string> = {};
  for (const [channelId, state] of Object.entries(states)) {
    if (!state) continue;
    const piece = await db.insertInto('piece').values({ workspace_id: workspaceId, base_text: 'clip', campaign_id: campaignId }).returning('id').executeTakeFirstOrThrow();
    await db.insertInto('piece_asset').values({ workspace_id: workspaceId, piece_id: piece.id, asset_id: asset.id, position: 0 }).execute();
    const d = await db
      .insertInto('delivery')
      .values({ workspace_id: workspaceId, piece_id: piece.id, channel_id: channelId, occurrence_at: due, prepare_at: due, due_at: due, state })
      .returning('id')
      .executeTakeFirstOrThrow();
    out[channelId] = d.id;
  }
  return out;
}

const setState = (deliveryIds: readonly string[], state: DeliveryState) => tdb().dbs.owner.updateTable('delivery').set({ state }).where('id', 'in', [...deliveryIds]).execute();

async function clipsLeft(cookie: string, id: string): Promise<{ total: number; drafts: number }> {
  const res = await send(cookie, 'GET', `/api/campaign-details/${id}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as CampaignDetailResponse).campaign.clipsLeft;
}

const remind = () => remindNextBatch(tdb().dbs.worker, new Date());
const reminders = (campaignId: string) =>
  tdb().dbs.owner.selectFrom('event').select(['type', 'subject_kind', 'subject_id', 'payload']).where('type', '=', 'campaign.clips_low').where('subject_id', '=', campaignId).execute();

beforeAll(async () => {
  ta = createTestApp(tdb());
  owner = await signUp(ta, { email: 'owner-stock@example.com', name: 'Owner' });
  ws = (await meOf(ta, owner)).workspace.id;
  ig = await addChannel(ws, 'instagram', 'Brand IG');
  yt = await addChannel(ws, 'youtube', 'Brand YT');
  const inv = await makeInvite(ta, owner, 'stock');
  friend = await signUp(ta, { email: 'friend-stock@example.com', name: 'Friend', invite: inv.code });
  friendWs = (await meOf(ta, friend)).workspace.id;
});

describe('clips left to post', () => {
  it('count each video once, until all its posts are out, with drafts apart', async () => {
    const id = await addCampaign(owner, 'Count Campaign');
    expect(await clipsLeft(owner, id)).toEqual({ total: 0, drafts: 0 });
    const a = await addClip(ws, id, { [ig]: 'scheduled', [yt]: 'scheduled' });
    await addClip(ws, id, { [ig]: 'draft', [yt]: 'draft' });
    const c = await addClip(ws, id, { [ig]: 'published', [yt]: 'scheduled' });
    await addClip(ws, id, { [ig]: 'published', [yt]: 'published' });
    await addClip(ws, id, { [ig]: 'cancelled' });
    await addClip(ws, null, { [ig]: 'scheduled' }); // no campaign
    expect(await clipsLeft(owner, id)).toEqual({ total: 3, drafts: 1 });

    await setState([a[ig] ?? '', c[yt] ?? ''], 'published');
    expect(await clipsLeft(owner, id)).toEqual({ total: 2, drafts: 1 });
    await setState([a[yt] ?? ''], 'failed');
    expect(await clipsLeft(owner, id)).toEqual({ total: 1, drafts: 1 });
  });
});

describe('the next-batch reminder', () => {
  it('fires once when the clips left fall to the level, and is armed again by the next batch', async () => {
    const id = await addCampaign(owner, 'Remind Campaign', 3);
    const clips = [];
    for (let i = 0; i < 5; i++) clips.push(await addClip(ws, id, { [ig]: 'scheduled', [yt]: 'scheduled' }));
    await remind();
    expect(await reminders(id)).toHaveLength(0);

    // One clip out on Instagram only: still five left.
    await setState([clips[0]?.[ig] ?? ''], 'published');
    await remind();
    expect(await reminders(id)).toHaveLength(0);

    // Two clips fully out: three left, the reminder.
    await setState([clips[0]?.[yt] ?? '', clips[1]?.[ig] ?? '', clips[1]?.[yt] ?? ''], 'published');
    await remind();
    const written = await reminders(id);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ subject_kind: 'campaign', subject_id: id });
    expect(typeof written[0]?.payload === 'string' ? JSON.parse(written[0].payload) : written[0]?.payload).toEqual({ campaignId: id, campaignName: 'Remind Campaign', clipsLeft: 3, remindAt: 3 });

    // Once only, also when the count falls further.
    await setState([clips[2]?.[ig] ?? '', clips[2]?.[yt] ?? ''], 'published');
    await remind();
    expect(await reminders(id)).toHaveLength(1);

    // The bell.
    await projectPendingEvents(tdb().dbs.worker, { gapWaitMs: 0 });
    const res = await send(owner, 'GET', '/api/notifications');
    const list = (await res.json()) as ListNotificationsResponse;
    const note = list.items.find((n) => n.subject?.kind === 'campaign' && n.subject.id === id);
    expect(note).toMatchObject({ title: 'Remind Campaign: 3 clips left to post', level: 'warning', readAt: null });

    // The next batch lifts the count above the level: armed again, and reminded at 3 again.
    for (let i = 0; i < 4; i++) clips.push(await addClip(ws, id, { [ig]: 'scheduled', [yt]: 'scheduled' }));
    await remind();
    expect(await reminders(id)).toHaveLength(1);
    await setState(clips.slice(3, 6).flatMap((c) => [c[ig] ?? '', c[yt] ?? '']), 'published');
    expect(await clipsLeft(owner, id)).toEqual({ total: 3, drafts: 0 });
    await remind();
    expect(await reminders(id)).toHaveLength(2);
  });

  it('leaves campaigns switched off, with level 0, or never filled in alone', async () => {
    const stopped = await addCampaign(owner, 'Stopped Campaign', 3);
    const off = await addCampaign(owner, 'No Reminder Campaign', 0);
    const made = await send(owner, 'POST', '/api/campaigns', { name: 'Label Only' });
    const label = ((await made.json()) as { campaign: { id: string } }).campaign.id;
    const batch: Record<string, Record<string, string>[]> = { [stopped]: [], [off]: [], [label]: [] };
    for (const id of [stopped, off, label]) for (let i = 0; i < 4; i++) batch[id]?.push(await addClip(ws, id, { [ig]: 'scheduled' }));
    await remind();
    expect((await send(owner, 'PUT', `/api/campaign-details/${stopped}/active`, { active: false })).status).toBe(200);
    for (const id of [stopped, off, label]) await setState((batch[id] ?? []).map((c) => c[ig] ?? ''), 'published');
    await remind();
    for (const id of [stopped, off, label]) expect(await reminders(id)).toHaveLength(0);

    // Switched back on with nothing left: the reminder that was armed fires now.
    expect((await send(owner, 'PUT', `/api/campaign-details/${stopped}/active`, { active: true })).status).toBe(200);
    await remind();
    expect(await reminders(stopped)).toHaveLength(1);
    await projectPendingEvents(tdb().dbs.worker, { gapWaitMs: 0 });
    const list = (await (await send(owner, 'GET', '/api/notifications')).json()) as ListNotificationsResponse;
    expect(list.items.find((n) => n.subject?.id === stopped)?.title).toBe('Stopped Campaign: no clips left to post');
  });

  it('counts and reminds each workspace on its own', async () => {
    expect((await send(owner, 'PUT', `/api/users/${(await meOf(ta, friend)).user.id}/campaign-tools`, { on: true })).status).toBe(204);
    const fig = await addChannel(friendWs, 'instagram', 'Friend IG');
    const theirs = await addCampaign(friend, 'Friend Campaign', 3, [fig]);
    const mine = await addCampaign(owner, 'Owner Twin', 3, [ig]);
    for (let i = 0; i < 5; i++) await addClip(friendWs, theirs, { [fig]: 'scheduled' });
    await addClip(ws, mine, { [ig]: 'scheduled' });
    expect(await clipsLeft(friend, theirs)).toEqual({ total: 5, drafts: 0 });
    expect(await clipsLeft(owner, mine)).toEqual({ total: 1, drafts: 0 });
    await remind();
    expect(await reminders(theirs)).toHaveLength(0);
    expect(await reminders(mine)).toHaveLength(0);
    expect((await send(owner, 'GET', `/api/campaign-details/${theirs}`)).status).toBe(404);
  });
});
