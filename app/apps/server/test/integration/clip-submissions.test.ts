/**
 * Content Rewards submissions (ADR 0013, docs/spec/clip-submissions.md), in the database and
 * through the HTTP app, without a browser (the runs are in submit-run.test.ts):
 *
 * - who may use it (Campaign tools; keys by scope), and the "Submit automatically" switch;
 * - which live posts become submissions, one per post ever, and the missed ones;
 * - the states: claims, the sent mark, the attempt limit, the 15-minute alert, Try again;
 * - the Content Rewards session: kept sealed, never answered back, removed;
 * - each delivery carries its submission, with Content Rewards' own id;
 * - posting comes first: what holds Chrome back (never an unknown attempt), and a missed one says why.
 */
import { randomUUID } from 'node:crypto';
import { emptyCampaignDetails, type CampaignDetailResponse, type CampaignDetails, type CreateApiKeyResponse, type DeliveryState, type ListClipSubmissionsResponse, type ListDeliveriesResponse } from '@cloudclipp/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { withWorkspaceOn } from '../../src/db/index';
import { openSession } from '../../src/submissions/session';
import { CHROME_TROUBLE_MESSAGE, HELD_BACK_MESSAGE, claimNext, endAfterError, endTry, makeSubmissions, markSent, noteWaiting, postingBusy, tend } from '../../src/submissions/store';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, jsonInit, signUp, type TestApp } from '../helpers/fixtures';
import { makeInvite, meOf, problemCode } from '../helpers/users';

const tdb = useTestDatabase();
let ta: TestApp;
let owner = '';
let ws = '';
let friend = '';
let ig = '';
let yt = '';
let fb = '';
const CR = 'https://contentrewards.com/c/campaigns/cc01471a-0dd5-471d-95b7-90955b037974';
const MIN = 60_000;

const send = (cookie: string, method: string, path: string, body?: unknown): Promise<Response> => Promise.resolve(ta.app.request(path, jsonInit(ta.deps, method, body, cookie)));
const program = (key: string, method: string, path: string, body?: unknown): Promise<Response> =>
  Promise.resolve(
    ta.app.request(path, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );

async function addChannel(workspaceId: string, connectorId: 'instagram' | 'youtube' | 'facebook' | 'sandbox', displayName: string): Promise<string> {
  const id = randomUUID();
  await tdb().dbs.owner.insertInto('channel').values({ id, workspace_id: workspaceId, connector_id: connectorId, external_id: `ext-${id}`, display_name: displayName, handle: displayName.toLowerCase().replace(/\s+/g, '') }).execute();
  return id;
}

function details(over: Partial<CampaignDetails> = {}): CampaignDetails {
  return {
    ...emptyCampaignDetails(),
    marketplace: 'Content Rewards',
    submitUrl: CR,
    gate: 'submit-after-post',
    submitWithinMinutes: 30,
    platforms: { instagram: 'cloudy', youtube: 'manual' },
    channelIds: [ig],
    ...over,
  };
}

async function campaign(name: string, d: CampaignDetails | null = details()): Promise<string> {
  const res = await send(owner, 'POST', '/api/campaigns', { name });
  expect(res.status, await res.clone().text()).toBe(201);
  const id = ((await res.json()) as { campaign: { id: string } }).campaign.id;
  if (d) {
    const put = await send(owner, 'PUT', `/api/campaign-details/${id}`, { details: d });
    expect(put.status, await put.clone().text()).toBe(200);
  }
  return id;
}

async function switchOn(id: string, on = true, dryRun = false): Promise<CampaignDetailResponse['campaign']> {
  const res = await send(owner, 'PUT', `/api/campaign-details/${id}/auto-submit`, { on, dryRun });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as CampaignDetailResponse).campaign;
}

let postNo = 0;
/** A post on one channel: its piece (with the campaign), delivery and root part. */
async function post(campaignId: string | null, channelId: string, opts: { state?: DeliveryState; verified?: boolean; liveAt?: Date; link?: string | null } = {}): Promise<string> {
  const db = tdb().dbs.owner;
  postNo++;
  const liveAt = opts.liveAt ?? new Date();
  const piece = await db.insertInto('piece').values({ workspace_id: ws, base_text: 'clip', campaign_id: campaignId }).returning('id').executeTakeFirstOrThrow();
  const d = await db
    .insertInto('delivery')
    .values({
      workspace_id: ws,
      piece_id: piece.id,
      channel_id: channelId,
      occurrence_at: liveAt,
      prepare_at: liveAt,
      due_at: liveAt,
      state: opts.state ?? 'published',
      verification: opts.verified === false ? 'pending' : 'verified',
      published_at: (opts.state ?? 'published') === 'published' ? liveAt : null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const defaultLink =
    channelId === yt
      ? `https://youtu.be/Vid${String(postNo).padStart(8, '0')}`
      : channelId === fb
        ? `https://www.facebook.com/reel/${String(1_000_000_000_000 + postNo)}/`
        : `https://www.instagram.com/reel/Reel${String(postNo).padStart(7, '0')}/`;
  const link = opts.link === undefined ? defaultLink : opts.link;
  await db.insertInto('part').values({ workspace_id: ws, delivery_id: d.id, seq: 1, kind: 'root', permalink: link }).execute();
  return d.id;
}

const make = (now = new Date()) => withWorkspaceOn(tdb().dbs.worker, ws, (trx) => makeSubmissions(trx, ws, now));
const submissionOf = (deliveryId: string) => tdb().dbs.owner.selectFrom('clip_submission').selectAll().where('delivery_id', '=', deliveryId).executeTakeFirst();
const eventsOf = (type: string, subjectId: string) => tdb().dbs.owner.selectFrom('event').select(['type', 'payload']).where('type', '=', type).where('subject_id', '=', subjectId).execute();

async function key(scopes: string[]): Promise<string> {
  const res = await send(owner, 'POST', '/api/api-keys', { name: `k-${scopes.join('-')}-${randomUUID().slice(0, 4)}`, scopes, expiresInDays: null });
  expect(res.status, await res.clone().text()).toBe(201);
  return ((await res.json()) as CreateApiKeyResponse).secret;
}

const SESSION = {
  site: 'contentrewards.com',
  state: {
    cookies: [
      { name: '__Host-cr-session', value: 'SECRET-COOKIE-VALUE', domain: 'contentrewards.com', path: '/', expires: Date.UTC(2026, 11, 26, 8, 20, 21) / 1000, httpOnly: true, secure: true, sameSite: 'Lax' },
      { name: '__Host-cr-access-token', value: 'SECRET-ACCESS-VALUE', domain: 'contentrewards.com', path: '/', expires: Date.UTC(2026, 10, 27) / 1000, httpOnly: true, secure: true, sameSite: 'Lax' },
    ],
    origins: [{ origin: 'https://contentrewards.com', localStorage: [{ name: 'auth', value: 'SECRET-STORED-VALUE' }] }],
  },
};

beforeAll(async () => {
  ta = createTestApp(tdb());
  owner = await signUp(ta, { email: 'owner-submit@example.com', name: 'Owner' });
  ws = (await meOf(ta, owner)).workspace.id;
  ig = await addChannel(ws, 'instagram', 'Brand IG');
  yt = await addChannel(ws, 'youtube', 'Brand YT');
  fb = await addChannel(ws, 'facebook', 'Brand FB');
  const inv = await makeInvite(ta, owner, 'submit');
  friend = await signUp(ta, { email: 'friend-submit@example.com', name: 'Friend', invite: inv.code });
});

describe('who may use it', () => {
  it('only users with Campaign tools: anyone else gets 404', async () => {
    expect((await send(friend, 'GET', '/api/clip-submissions')).status).toBe(404);
    expect((await send(friend, 'PUT', '/api/marketplace-session', SESSION)).status).toBe(404);
    const res = await send(owner, 'GET', '/api/clip-submissions');
    expect(res.status).toBe(200);
    expect(((await res.json()) as ListClipSubmissionsResponse).session).toBeNull();
  });

  it('keys: read lists, submissions sends the session; neither switches a campaign on', async () => {
    const reader = await key(['read']);
    expect((await program(reader, 'GET', '/api/clip-submissions')).status).toBe(200);
    const refused = await program(reader, 'PUT', '/api/marketplace-session', SESSION);
    expect(refused.status).toBe(403);
    expect(await problemCode(refused)).toBe('key_scope');
    const sender = await key(['read', 'submissions']);
    const id = await campaign('Key Campaign');
    const sw = await program(sender, 'PUT', `/api/campaign-details/${id}/auto-submit`, { on: true, dryRun: false });
    expect(sw.status).toBe(403);
    expect(await problemCode(sw)).toBe('key_not_allowed');
  });
});

describe('the Content Rewards session', () => {
  it('is kept sealed, answered with its dates only, and opens for the submit job', async () => {
    const sender = await key(['submissions']);
    const res = await program(sender, 'PUT', '/api/marketplace-session', SESSION);
    expect(res.status, await res.clone().text()).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(/SECRET-/);
    expect(JSON.parse(text)).toEqual({ session: expect.objectContaining({ site: 'contentrewards.com', endsAt: '2026-12-26T08:20:21.000Z', signedOutAt: null }) });

    const row = await tdb().dbs.owner.selectFrom('marketplace_session').selectAll().where('workspace_id', '=', ws).executeTakeFirstOrThrow();
    expect(Buffer.from(row.ciphertext).toString('latin1')).not.toMatch(/SECRET-/);
    const opened = await withWorkspaceOn(tdb().dbs.worker, ws, (trx) => openSession(trx, ta.deps.vault, ws));
    expect(opened?.state.cookies[0]?.value).toBe('SECRET-COOKIE-VALUE');

    const list = await send(owner, 'GET', '/api/clip-submissions');
    const body = await list.text();
    expect(body).not.toMatch(/SECRET-/);
    expect((JSON.parse(body) as ListClipSubmissionsResponse).session?.endsAt).toBe('2026-12-26T08:20:21.000Z');
  });

  it('is refused when it is not a browser session, and removed on request', async () => {
    expect((await send(owner, 'PUT', '/api/marketplace-session', { site: 'contentrewards.com', state: { cookies: 'nope' } })).status).toBe(400);
    expect((await send(owner, 'PUT', '/api/marketplace-session', { ...SESSION, site: 'example.com' })).status).toBe(400);
    expect((await send(owner, 'DELETE', '/api/marketplace-session')).status).toBe(204);
    expect(((await (await send(owner, 'GET', '/api/clip-submissions')).json()) as ListClipSubmissionsResponse).session).toBeNull();
    expect((await send(owner, 'PUT', '/api/marketplace-session', SESSION)).status).toBe(200);
  });
});

describe('"Submit automatically"', () => {
  it('is refused until the details allow it, then records when it was switched on', async () => {
    const bare = await campaign('Bare Campaign', null);
    const res = await send(owner, 'PUT', `/api/campaign-details/${bare}/auto-submit`, { on: true, dryRun: false });
    expect(res.status).toBe(422);
    expect(await problemCode(res)).toBe('not_submittable');
    const other = await campaign('Other Market', details({ marketplace: 'Another Market' }));
    expect((await send(owner, 'PUT', `/api/campaign-details/${other}/auto-submit`, { on: true, dryRun: false })).status).toBe(422);

    const id = await campaign('Switch Campaign');
    const before = await send(owner, 'GET', `/api/campaign-details/${id}`);
    expect(((await before.json()) as CampaignDetailResponse).campaign.autoSubmit).toEqual({ on: false, since: null, dryRun: false, possible: true });
    const on = await switchOn(id, true, true);
    expect(on.autoSubmit).toMatchObject({ on: true, dryRun: true, possible: true });
    expect(on.autoSubmit.since).not.toBeNull();
    const again = await switchOn(id, true, false);
    expect(again.autoSubmit.since).toBe(on.autoSubmit.since);
    expect((await switchOn(id, false)).autoSubmit).toMatchObject({ on: false, since: null });
  });
});

describe('which posts become submissions', () => {
  it('live, verified, linked posts on a platform Cloudy posts, live after the switch: one each, ever', async () => {
    const id = await campaign('Rules Campaign');
    const old = await post(id, ig, { liveAt: new Date(Date.now() - 10 * MIN) });
    await switchOn(id);
    const good = await post(id, ig);
    const draft = await post(id, ig, { state: 'scheduled' });
    const unverified = await post(id, ig, { verified: false });
    const noLink = await post(id, ig, { link: null });
    const notRouted = await post(id, yt);
    const noCampaign = await post(null, ig);
    expect(await make()).toBe(1);
    expect(await make()).toBe(0);
    const made = await submissionOf(good);
    expect(made).toMatchObject({ state: 'waiting', platform: 'instagram', campaign_url: CR, dry_run: false, attempts: 0 });
    expect(made?.deadline_at.getTime()).toBe((made?.live_at.getTime() ?? 0) + 30 * MIN);
    for (const d of [old, draft, unverified, noLink, notRouted, noCampaign]) expect(await submissionOf(d)).toBeUndefined();
  });

  it('a Facebook reel too, when its campaign sets Facebook to "Cloudy posts it" (ADR 0017)', async () => {
    const withFb = await campaign('Facebook Campaign', details({ platforms: { instagram: 'cloudy', facebook: 'cloudy' }, channelIds: [ig, fb] }));
    const withoutFb = await campaign('No Facebook Campaign', details({ platforms: { instagram: 'cloudy', facebook: 'manual' } }));
    await switchOn(withFb);
    await switchOn(withoutFb);
    const reel = await post(withFb, fb);
    const sameClipIg = await post(withFb, ig);
    const notRouted = await post(withoutFb, fb);
    const shareLink = await post(withFb, fb, { link: 'https://www.facebook.com/share/r/1AbCdEfGh/' });
    await make();
    expect(await submissionOf(reel)).toMatchObject({ state: 'waiting', platform: 'facebook', campaign_url: CR });
    expect((await submissionOf(reel))?.post_url).toMatch(/^https:\/\/www\.facebook\.com\/reel\/\d+\/$/);
    expect(await submissionOf(sameClipIg)).toMatchObject({ state: 'waiting', platform: 'instagram' });
    expect(await submissionOf(notRouted)).toBeUndefined();
    // Made like any other, it then fails on its run: Cloudy never guesses at a link that names no video.
    expect(await submissionOf(shareLink)).toMatchObject({ state: 'waiting', platform: 'facebook' });

    const list = await send(owner, 'GET', '/api/clip-submissions');
    expect(list.status).toBe(200);
    const item = ((await list.json()) as ListClipSubmissionsResponse).items.find((i) => i.deliveryId === reel);
    expect(item).toMatchObject({ platform: 'facebook', campaign: { name: 'Facebook Campaign' } });
  });

  it('the Facebook reels of the days before the release are never turned into missed alerts (ADR 0017 §6)', async () => {
    // The release: migration 0013 finished a day ago on this install.
    const release = new Date(Date.now() - 24 * 60 * MIN);
    await tdb().dbs.owner.updateTable('schema_migrations').set({ finished_at: release }).where('version', '=', '0013').execute();
    // Submit automatically on for days, Facebook posted by Cloudy all along.
    const id = await campaign('Backlog Campaign', details({ platforms: { instagram: 'cloudy', facebook: 'cloudy' }, channelIds: [ig, fb] }));
    await switchOn(id);
    await tdb().dbs.owner.updateTable('campaign').set({ auto_submit_from: new Date(Date.now() - 3 * 24 * 60 * MIN) }).where('id', '=', id).execute();
    const oldReel = await post(id, fb, { liveAt: new Date(Date.now() - 2 * 24 * 60 * MIN) });
    const oldIg = await post(id, ig, { liveAt: new Date(Date.now() - 2 * 24 * 60 * MIN) });
    // After the release, before the campaign had any Facebook submission (the submit job was down for it).
    const lateReel = await post(id, fb, { liveAt: new Date(Date.now() - 3 * 60 * MIN) });
    const freshReel = await post(id, fb, { liveAt: new Date(Date.now() - 5 * MIN) });
    await make();
    // From before the release: left out, no row and no alert.
    expect(await submissionOf(oldReel)).toBeUndefined();
    expect(await eventsOf('submission.missed', oldReel)).toHaveLength(0);
    // Instagram is as before: a post found after its window is recorded as missed.
    expect(await submissionOf(oldIg)).toMatchObject({ state: 'missed', platform: 'instagram' });
    // From after the release: missed with its alert, like any other post.
    expect(await submissionOf(lateReel)).toMatchObject({ state: 'missed', platform: 'facebook' });
    expect(await eventsOf('submission.missed', lateReel)).toHaveLength(1);
    // A reel still inside its window is submitted.
    expect(await submissionOf(freshReel)).toMatchObject({ state: 'waiting', platform: 'facebook' });
    // The old reel stays left out on later runs.
    await make(new Date(Date.now() + 60 * MIN));
    expect(await submissionOf(oldReel)).toBeUndefined();
  });

  it('a post first seen after its window closed is recorded as missed, with one alert', async () => {
    const id = await campaign('Late Campaign');
    await tdb().dbs.owner.updateTable('campaign').set({ auto_submit_from: new Date(Date.now() - 120 * MIN) }).where('id', '=', id).execute();
    const late = await post(id, ig, { liveAt: new Date(Date.now() - 60 * MIN) });
    await make();
    expect(await submissionOf(late)).toMatchObject({ state: 'missed' });
    expect(await eventsOf('submission.missed', late)).toHaveLength(1);
  });

  it('a dry-run campaign makes dry-run submissions that never alert', async () => {
    const id = await campaign('Dry Campaign');
    await switchOn(id, true, true);
    const d = await post(id, ig, { liveAt: new Date(Date.now() - 20 * MIN) });
    await tdb().dbs.owner.updateTable('campaign').set({ auto_submit_from: new Date(Date.now() - 30 * MIN) }).where('id', '=', id).execute();
    await make();
    expect(await submissionOf(d)).toMatchObject({ dry_run: true, state: 'waiting' });
    await withWorkspaceOn(tdb().dbs.worker, ws, (trx) => tend(trx, ws, new Date()));
    expect(await eventsOf('submission.overdue', d)).toHaveLength(0);
  });

  it('a Stopped campaign still has its posts that go out submitted (owner, 2026-11-26)', async () => {
    const id = await campaign('Stopped Campaign');
    await switchOn(id);
    const stop = await send(owner, 'PUT', `/api/campaign-details/${id}/active`, { active: false });
    expect(stop.status, await stop.clone().text()).toBe(200);
    expect(((await stop.json()) as CampaignDetailResponse).campaign.active).toBe(false);
    const d = await post(id, ig);
    expect(await make()).toBe(1);
    expect(await submissionOf(d)).toMatchObject({ state: 'waiting', campaign_url: CR });
  });
});

describe('states', () => {
  it('claims, the sent mark, never pressing a sent one again, and the attempt limit', async () => {
    const id = await campaign('State Campaign');
    await switchOn(id);
    const d = await post(id, ig);
    await make();
    const s = await submissionOf(d);
    if (!s) throw new Error('no submission');
    const now = new Date(Date.now() + 1000);
    const w = tdb().dbs.worker;

    const claimed = await withWorkspaceOn(w, ws, async (trx) => {
      let c = await claimNext(trx, ws, now);
      while (c && c.id !== s.id) {
        await endTry(trx, ws, c.id, { state: 'needs_you', message: 'not this test' }, now);
        c = await claimNext(trx, ws, now);
      }
      return c;
    });
    expect(claimed).toMatchObject({ id: s.id, state: 'working', attempts: 1 });
    await withWorkspaceOn(w, ws, (trx) => markSent(trx, ws, s.id, now));
    await expect(withWorkspaceOn(w, ws, (trx) => markSent(trx, ws, s.id, now))).rejects.toThrow(/not held/);
    await expect(withWorkspaceOn(w, ws, (trx) => endTry(trx, ws, s.id, { state: 'failed', message: 'x' }, now))).rejects.toThrow(/may not go from sent to failed/);
    // A sent one is claimed only to be checked: it stays sent.
    await withWorkspaceOn(w, ws, (trx) => endTry(trx, ws, s.id, { state: 'sent', nextTryAt: now }, now));
    const again = await withWorkspaceOn(w, ws, (trx) => claimNext(trx, ws, now));
    expect(again).toMatchObject({ id: s.id, state: 'sent', attempts: 1 });
    await withWorkspaceOn(w, ws, (trx) => endTry(trx, ws, s.id, { state: 'done', siteSubmissionId: 'bd5d069d-538d-4fc8-836f-2f778153ee93' }, now));
    expect(await submissionOf(d)).toMatchObject({ state: 'done', site_submission_id: 'bd5d069d-538d-4fc8-836f-2f778153ee93' });

    // A post that keeps failing waits for a person after the fourth try.
    const d2 = await post(id, ig);
    await make();
    const s2 = await submissionOf(d2);
    if (!s2) throw new Error('no submission');
    await tdb().dbs.owner.updateTable('clip_submission').set({ attempts: 4, state: 'working' }).where('id', '=', s2.id).execute();
    await withWorkspaceOn(w, ws, (trx) => endTry(trx, ws, s2.id, { state: 'waiting', message: 'Chrome broke' }, now));
    expect(await submissionOf(d2)).toMatchObject({ state: 'needs_you' });
    expect(await eventsOf('submission.needs_you', d2)).toHaveLength(1);
  });

  it('tending: a waiting one past its window is missed, a lapsed claim waits again, and the 15-minute alert comes once', async () => {
    const id = await campaign('Tend Campaign');
    await tdb().dbs.owner.updateTable('campaign').set({ auto_submit_from: new Date(Date.now() - 60 * MIN) }).where('id', '=', id).execute();
    const overdue = await post(id, ig, { liveAt: new Date(Date.now() - 20 * MIN) });
    const lapsed = await post(id, ig, { liveAt: new Date(Date.now() - 2 * MIN) });
    await make();
    await tdb().dbs.owner.updateTable('clip_submission').set({ state: 'working', claimed_until: new Date(Date.now() - MIN) }).where('delivery_id', '=', lapsed).execute();
    const w = tdb().dbs.worker;
    await withWorkspaceOn(w, ws, (trx) => tend(trx, ws, new Date()));
    await withWorkspaceOn(w, ws, (trx) => tend(trx, ws, new Date()));
    expect(await eventsOf('submission.overdue', overdue)).toHaveLength(1);
    expect((await eventsOf('submission.overdue', overdue))[0]?.payload).toMatchObject({ campaignName: 'Tend Campaign', campaignUrl: CR });
    expect(await submissionOf(lapsed)).toMatchObject({ state: 'waiting', claimed_until: null });
    await withWorkspaceOn(w, ws, (trx) => tend(trx, ws, new Date(Date.now() + 15 * MIN)));
    expect(await submissionOf(overdue)).toMatchObject({ state: 'missed' });
  });
});

describe('Submit now and Try again', () => {
  it('Submit now takes a live post of a set-up campaign within its window, once', async () => {
    const id = await campaign('Hand Campaign');
    const d = await post(id, ig, { liveAt: new Date(Date.now() - 5 * MIN) });
    const res = await send(owner, 'POST', '/api/clip-submissions', { deliveryId: d });
    expect(res.status, await res.clone().text()).toBe(201);
    expect((await send(owner, 'POST', '/api/clip-submissions', { deliveryId: d })).status).toBe(409);
    const late = await post(id, ig, { liveAt: new Date(Date.now() - 45 * MIN) });
    const refused = await send(owner, 'POST', '/api/clip-submissions', { deliveryId: late });
    expect(refused.status).toBe(422);
    expect(await problemCode(refused)).toBe('deadline_passed');
    const yours = await post(id, yt);
    expect(await problemCode(await send(owner, 'POST', '/api/clip-submissions', { deliveryId: yours }))).toBe('not_submittable');
    // Facebook: refused while the campaign does not post it, taken once it does (ADR 0017).
    const reel = await post(id, fb, { liveAt: new Date(Date.now() - 5 * MIN) });
    const notListed = await send(owner, 'POST', '/api/clip-submissions', { deliveryId: reel });
    expect(await problemCode(notListed)).toBe('not_submittable');
    const fbCampaign = await campaign('Hand Facebook Campaign', details({ platforms: { facebook: 'cloudy' }, channelIds: [fb] }));
    const reel2 = await post(fbCampaign, fb, { liveAt: new Date(Date.now() - 5 * MIN) });
    const taken = await send(owner, 'POST', '/api/clip-submissions', { deliveryId: reel2 });
    expect(taken.status, await taken.clone().text()).toBe(201);
    expect(await submissionOf(reel2)).toMatchObject({ platform: 'facebook', state: 'waiting' });
    expect((await send(owner, 'POST', '/api/clip-submissions', { deliveryId: randomUUID() })).status).toBe(404);
  });

  it('Try again: a needs_you one waits again; never one Cloudy already pressed', async () => {
    const id = await campaign('Retry Campaign');
    const d = await post(id, ig);
    const made = await send(owner, 'POST', '/api/clip-submissions', { deliveryId: d });
    const sid = ((await made.json()) as { submission: { id: string } }).submission.id;
    await tdb().dbs.owner.updateTable('clip_submission').set({ state: 'needs_you', attempts: 3, message: 'sign in' }).where('id', '=', sid).execute();
    const ok = await send(owner, 'POST', `/api/clip-submissions/${sid}/retry`);
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(await submissionOf(d)).toMatchObject({ state: 'waiting', attempts: 0 });
    await tdb().dbs.owner.updateTable('clip_submission').set({ state: 'needs_you', sent_at: new Date() }).where('id', '=', sid).execute();
    expect(await problemCode(await send(owner, 'POST', `/api/clip-submissions/${sid}/retry`))).toBe('not_submittable');
  });
});

describe('deliveries carry their submission', () => {
  it('in the list and on a post\'s page, with Content Rewards\' own id', async () => {
    const id = await campaign('Shown Campaign');
    await switchOn(id);
    const d = await post(id, ig);
    await make();
    await tdb().dbs.owner.updateTable('clip_submission').set({ state: 'done', site_submission_id: 'bd5d069d-538d-4fc8-836f-2f778153ee93' }).where('delivery_id', '=', d).execute();
    const from = new Date(Date.now() - 60 * MIN).toISOString();
    const to = new Date(Date.now() + 60 * MIN).toISOString();
    const list = (await (await send(owner, 'GET', `/api/deliveries?from=${from}&to=${to}`)).json()) as ListDeliveriesResponse;
    expect(list.items.find((x) => x.id === d)?.submission).toMatchObject({ state: 'done', siteSubmissionId: 'bd5d069d-538d-4fc8-836f-2f778153ee93' });
    const page = (await (await send(owner, 'GET', `/api/deliveries/${d}`)).json()) as { delivery: { submission: unknown } };
    expect(page.delivery.submission).toMatchObject({ state: 'done' });
    const { piece_id } = await tdb().dbs.owner.selectFrom('delivery').select('piece_id').where('id', '=', d).executeTakeFirstOrThrow();
    const piece = (await (await send(owner, 'GET', `/api/pieces/${piece_id}`)).json()) as { deliveries: { id: string; submission?: unknown }[] };
    expect(piece.deliveries.find((x) => x.id === d)?.submission).toMatchObject({ state: 'done', siteSubmissionId: 'bd5d069d-538d-4fc8-836f-2f778153ee93' });
    const other = list.items.find((x) => x.id !== d && !x.submission);
    if (other) expect(other.submission ?? null).toBeNull();
  });
});

describe('posting comes first (ADR 0013 §6)', () => {
  /** An attempt on a delivery's root part: on its way (dispatching), or sent with no answer (unknown). */
  async function attemptOn(deliveryId: string, outcome: 'dispatching' | 'unknown', dispatchedAt?: Date): Promise<string> {
    const db = tdb().dbs.owner;
    const part = await db.selectFrom('part').select('id').where('workspace_id', '=', ws).where('delivery_id', '=', deliveryId).executeTakeFirstOrThrow();
    const a = await db
      .insertInto('attempt')
      .values({ workspace_id: ws, part_id: part.id, attempt_no: 1, idem_key: `cc:${part.id}`, deadline_at: new Date(Date.now() + 30_000), ...(dispatchedAt ? { dispatched_at: dispatchedAt } : {}) })
      .returning('id')
      .executeTakeFirstOrThrow();
    if (outcome === 'unknown') await settle(a.id);
    return a.id;
  }
  /** Attempts are never deleted: a dispatching one is moved on, so later tests see nothing on its way. */
  const settle = (attemptId: string) => tdb().dbs.owner.updateTable('attempt').set({ outcome: 'unknown', error_kind: 'outcome_unknown' }).where('id', '=', attemptId).where('outcome', '=', 'dispatching').execute();
  const stopPublishing = (deliveryIds: string[]) => tdb().dbs.owner.updateTable('delivery').set({ state: 'cancelled' }).where('id', 'in', deliveryIds).where('state', '=', 'publishing').execute();

  it('an unknown attempt never holds Chrome back, not even on a cancelled post (2026-12-04); a request on its way and a delivery publishing do', async () => {
    const w = tdb().dbs.worker;
    const left: string[] = [];
    const publishing: string[] = [];
    try {
      expect(await postingBusy(w)).toBeNull();
      // The post of 2026-12-04: its publish request got no answer during the proxy outage, it went to
      // needs_review, and the user cancelled it. Its attempt stays unknown for ever.
      const cancelled = await post(null, ig, { state: 'cancelled', verified: false, link: null });
      await attemptOn(cancelled, 'unknown');
      expect(await postingBusy(w)).toBeNull();
      // A request on its way (a send, or an upload at commit time).
      const sending = await post(null, ig, { state: 'ready', verified: false, link: null });
      const a = await attemptOn(sending, 'dispatching');
      left.push(a);
      expect(await postingBusy(w)).toMatchObject({ what: 'sending' });
      await settle(a);
      await tdb().dbs.owner.updateTable('delivery').set({ state: 'needs_review' }).where('id', '=', sending).execute();
      expect(await postingBusy(w)).toBeNull();
      // A delivery publishing.
      const p = await post(null, ig, { state: 'publishing', verified: false, link: null });
      publishing.push(p);
      expect(await postingBusy(w)).toMatchObject({ what: 'publishing' });
      await stopPublishing([p]);
      expect(await postingBusy(w)).toBeNull();
    } finally {
      for (const a of left) await settle(a);
      if (publishing.length) await stopPublishing(publishing);
    }
  });

  it('posts to the pretend platform never hold Chrome back, a real one next to them does (ADR 0023)', async () => {
    const w = tdb().dbs.worker;
    const demo = await addChannel(ws, 'sandbox', 'Demo');
    const left: string[] = [];
    const publishing: string[] = [];
    try {
      expect(await postingBusy(w)).toBeNull();
      // A guest's post in the publisher's hands, and its request on its way, for longer than any other.
      const pretend = await post(null, demo, { state: 'publishing', verified: false, link: null });
      publishing.push(pretend);
      expect(await postingBusy(w)).toBeNull();
      left.push(await attemptOn(pretend, 'dispatching', new Date(Date.now() - 20 * MIN)));
      expect(await postingBusy(w)).toBeNull();
      // A real request on its way still counts, since its own time.
      const real = await post(null, ig, { state: 'ready', verified: false, link: null });
      const sentAt = new Date(Date.now() - 2 * MIN);
      const request = await attemptOn(real, 'dispatching', sentAt);
      left.push(request);
      const sending = await postingBusy(w);
      expect(sending?.what).toBe('sending');
      expect(Math.abs((sending?.since.getTime() ?? 0) - sentAt.getTime())).toBeLessThan(1000);
      await settle(request);
      await tdb().dbs.owner.updateTable('delivery').set({ state: 'needs_review' }).where('id', '=', real).execute();
      expect(await postingBusy(w)).toBeNull();
      // So does a real post publishing.
      const other = await post(null, yt, { state: 'publishing', verified: false, link: null });
      publishing.push(other);
      expect(await postingBusy(w)).toMatchObject({ what: 'publishing' });
    } finally {
      for (const a of left) await settle(a);
      if (publishing.length) await stopPublishing(publishing);
    }
    expect(await postingBusy(w)).toBeNull();
  });

  it('a post publishing that only waits for its recheck (its attempt unknown) does not hold Chrome back; another one publishing still does, and so does the resend (ADR 0021)', async () => {
    const db = tdb().dbs.owner;
    const w = tdb().dbs.worker;
    const left: string[] = [];
    const publishing: string[] = [];
    try {
      expect(await postingBusy(w)).toBeNull();
      // The outage case: the publish request got no answer, the delivery stays publishing while the recheck runs.
      const waits = await post(null, ig, { state: 'publishing', verified: false, link: null });
      publishing.push(waits);
      const t40 = new Date(Date.now() - 40 * MIN);
      await db.insertInto('delivery_state_change').values({ workspace_id: ws, delivery_id: waits, from_state: 'ready', to_state: 'publishing', reason: 'Publishing.', actor: 'engine', at: t40 }).execute();
      expect(await postingBusy(w)).toMatchObject({ what: 'publishing' });
      const unknown = await attemptOn(waits, 'unknown', new Date(Date.now() - 39 * MIN));
      expect(await postingBusy(w)).toBeNull();
      // Its unknown attempt hides only its own delivery: another post publishing still holds Chrome back.
      const other = await post(null, yt, { state: 'publishing', verified: false, link: null });
      publishing.push(other);
      expect(await postingBusy(w)).toMatchObject({ what: 'publishing' });
      await stopPublishing([other]);
      expect(await postingBusy(w)).toBeNull();
      // The recheck finds nothing: the delivery is publishing again in earnest, and holds Chrome back from
      // the end of the recheck, not from its move into publishing 40 minutes ago (the wait held nothing back).
      const t5 = new Date(Date.now() - 5 * MIN);
      await db.updateTable('attempt').set({ outcome: 'reconciled_absent', resolved_at: t5 }).where('id', '=', unknown).where('workspace_id', '=', ws).execute();
      const busy = await postingBusy(w);
      expect(busy?.what).toBe('publishing');
      expect(Math.abs((busy?.since.getTime() ?? 0) - t5.getTime())).toBeLessThan(1000);
      // Its resend is a request on its way.
      const part = await db.selectFrom('part').select('id').where('workspace_id', '=', ws).where('delivery_id', '=', waits).executeTakeFirstOrThrow();
      const resend = await db
        .insertInto('attempt')
        .values({ workspace_id: ws, part_id: part.id, attempt_no: 2, idem_key: `cc:${part.id}`, deadline_at: new Date(Date.now() + 30_000), dispatched_at: new Date(Date.now() - 2 * MIN) })
        .returning('id')
        .executeTakeFirstOrThrow();
      left.push(resend.id);
      expect(await postingBusy(w)).not.toBeNull();
      await stopPublishing([waits]);
      expect(await postingBusy(w)).toMatchObject({ what: 'sending' });
    } finally {
      for (const a of left) await settle(a);
      if (publishing.length) await stopPublishing(publishing);
    }
    expect(await postingBusy(w)).toBeNull();
  });

  it('says since when by the oldest thing holding Chrome back: a delivery by its move into publishing (not its last write), a request by when it left', async () => {
    const db = tdb().dbs.owner;
    const w = tdb().dbs.worker;
    const publishing: string[] = [];
    const left: string[] = [];
    try {
      const recent = await post(null, ig, { state: 'publishing', verified: false, link: null });
      const older = await post(null, ig, { state: 'publishing', verified: false, link: null });
      publishing.push(recent, older);
      const t40 = new Date(Date.now() - 40 * MIN);
      const t20 = new Date(Date.now() - 20 * MIN);
      await db.insertInto('delivery_state_change').values({ workspace_id: ws, delivery_id: older, from_state: 'ready', to_state: 'publishing', reason: 'Publishing.', actor: 'engine', at: t40 }).execute();
      await db.insertInto('delivery_state_change').values({ workspace_id: ws, delivery_id: recent, from_state: 'ready', to_state: 'publishing', reason: 'Publishing.', actor: 'engine', at: t20 }).execute();
      // Engine writes while publishing move updated_at, not the time it went publishing.
      await db.updateTable('delivery').set({ state_reason: 'Checking whether it went through.' }).where('id', 'in', publishing).execute();
      let busy = await postingBusy(w);
      expect(busy?.what).toBe('publishing');
      expect(Math.abs((busy?.since.getTime() ?? 0) - t40.getTime())).toBeLessThan(1000);
      // A request that left earlier still is the oldest.
      const sending = await post(null, ig, { state: 'ready', verified: false, link: null });
      const t60 = new Date(Date.now() - 60 * MIN);
      left.push(await attemptOn(sending, 'dispatching', t60));
      busy = await postingBusy(w);
      expect(busy?.what).toBe('sending');
      expect(Math.abs((busy?.since.getTime() ?? 0) - t60.getTime())).toBeLessThan(1000);
      for (const a of left) await settle(a);
      // A delivery with no history of its move falls back to its own last write.
      await stopPublishing(publishing);
      const bare = await post(null, ig, { state: 'publishing', verified: false, link: null });
      publishing.push(bare);
      const t50 = new Date(Date.now() - 50 * MIN);
      await db.updateTable('delivery').set({ updated_at: t50 }).where('id', '=', bare).execute();
      busy = await postingBusy(w);
      expect(busy?.what).toBe('publishing');
      expect(Math.abs((busy?.since.getTime() ?? 0) - t50.getTime())).toBeLessThan(1000);
    } finally {
      for (const a of left) await settle(a);
      if (publishing.length) await stopPublishing(publishing);
    }
    expect(await postingBusy(w)).toBeNull();
  });

  it('notes go on due waiting submissions only; a newer note replaces an older one, never a message a try left; a missed one keeps the last', async () => {
    const id = await campaign('Held Back Campaign');
    await switchOn(id);
    await tdb().dbs.owner.updateTable('campaign').set({ auto_submit_from: new Date(Date.now() - 60 * MIN) }).where('id', '=', id).execute();
    const held = await post(id, ig, { liveAt: new Date(Date.now() - 5 * MIN) });
    const tried = await post(id, ig, { liveAt: new Date(Date.now() - 5 * MIN) });
    const later = await post(id, ig, { liveAt: new Date(Date.now() - 5 * MIN) });
    const pressed = await post(id, ig, { liveAt: new Date(Date.now() - 5 * MIN) });
    await make();
    const db = tdb().dbs.owner;
    const siteSaid = 'The campaign page did not look as expected: no window.';
    await db.updateTable('clip_submission').set({ message: siteSaid }).where('delivery_id', '=', tried).execute();
    await db.updateTable('clip_submission').set({ next_try_at: new Date(Date.now() + 2 * MIN) }).where('delivery_id', '=', later).execute();
    await db.updateTable('clip_submission').set({ state: 'sent', sent_at: new Date(), message: null }).where('delivery_id', '=', pressed).execute();
    const w = tdb().dbs.worker;
    await withWorkspaceOn(w, ws, (trx) => noteWaiting(trx, ws, HELD_BACK_MESSAGE, new Date()));
    expect((await submissionOf(held))?.message).toBe(HELD_BACK_MESSAGE);
    expect((await submissionOf(tried))?.message).toBe(siteSaid);
    expect((await submissionOf(later))?.message).toBeNull();
    expect((await submissionOf(pressed))?.message).toBeNull();
    // Then Chrome would not start: the newer note replaces the older one.
    await withWorkspaceOn(w, ws, (trx) => noteWaiting(trx, ws, CHROME_TROUBLE_MESSAGE, new Date()));
    expect((await submissionOf(held))?.message).toBe(CHROME_TROUBLE_MESSAGE);
    expect((await submissionOf(tried))?.message).toBe(siteSaid);
    await withWorkspaceOn(w, ws, (trx) => tend(trx, ws, new Date(Date.now() + 30 * MIN)));
    expect(await submissionOf(held)).toMatchObject({ state: 'missed', attempts: 0, message: `The submission window closed before it could go in. Last: ${CHROME_TROUBLE_MESSAGE}` });
    expect((await submissionOf(tried))?.message).toBe(`The submission window closed before it could go in. Last: ${siteSaid}`);
    expect((await submissionOf(pressed))?.state).toBe('sent');
    const alerts = await eventsOf('submission.missed', held);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.payload).toMatchObject({ reason: expect.stringContaining("Cloudy's Chrome could not start") });
    // A sent one is checked until a person is asked; it never goes missed.
    await db.updateTable('clip_submission').set({ state: 'done' }).where('delivery_id', '=', pressed).execute();
  });

  it('a missed one keeps a long last message within the column, cut with an ellipsis', async () => {
    const id = await campaign('Long Message Campaign');
    await switchOn(id);
    await tdb().dbs.owner.updateTable('campaign').set({ auto_submit_from: new Date(Date.now() - 60 * MIN) }).where('id', '=', id).execute();
    const d = await post(id, ig, { liveAt: new Date(Date.now() - 5 * MIN) });
    await make();
    await tdb().dbs.owner.updateTable('clip_submission').set({ message: 'x'.repeat(1000) }).where('delivery_id', '=', d).execute();
    await withWorkspaceOn(tdb().dbs.worker, ws, (trx) => tend(trx, ws, new Date(Date.now() + 30 * MIN)));
    const row = await submissionOf(d);
    expect(row?.state).toBe('missed');
    expect(row?.message).toHaveLength(1000);
    expect(row?.message?.startsWith('The submission window closed before it could go in. Last: xxx')).toBe(true);
    expect(row?.message?.endsWith('…')).toBe(true);
    expect((await eventsOf('submission.missed', d))[0]?.payload).toMatchObject({ reason: row?.message });
  });

  it('a pressed one whose check keeps breaking off is never pressed again: past its check time a person is asked', async () => {
    const id = await campaign('Sent Breaks Campaign');
    await switchOn(id);
    await tdb().dbs.owner.updateTable('campaign').set({ auto_submit_from: new Date(Date.now() - 60 * MIN) }).where('id', '=', id).execute();
    const d = await post(id, ig, { liveAt: new Date(Date.now() - 2 * MIN) });
    await make();
    const sentAt = new Date();
    await tdb().dbs.owner.updateTable('clip_submission').set({ state: 'sent', sent_at: sentAt }).where('delivery_id', '=', d).execute();
    const sid = (await submissionOf(d))?.id ?? '';
    const w = tdb().dbs.worker;
    await withWorkspaceOn(w, ws, (trx) => endAfterError(trx, ws, sid, 'This try broke off: net::ERR_FAILED', new Date(sentAt.getTime() + 3 * MIN), 2 * MIN, 'shot-1.png'));
    expect(await submissionOf(d)).toMatchObject({ state: 'sent', screenshot: 'shot-1.png' });
    await withWorkspaceOn(w, ws, (trx) => endAfterError(trx, ws, sid, 'This try broke off: net::ERR_FAILED', new Date(sentAt.getTime() + 11 * MIN), 2 * MIN, null));
    const row = await submissionOf(d);
    expect(row).toMatchObject({ state: 'needs_you', screenshot: null });
    expect(row?.message).toMatch(/does not press again\. Last: This try broke off: net::ERR_FAILED$/);
    expect(await eventsOf('submission.needs_you', d)).toHaveLength(1);
  });

  it('Try again starts with no old message, so a note can say why it waits', async () => {
    const id = await campaign('Retry Note Campaign');
    const d = await post(id, ig);
    const made = await send(owner, 'POST', '/api/clip-submissions', { deliveryId: d });
    const sid = ((await made.json()) as { submission: { id: string } }).submission.id;
    await tdb().dbs.owner.updateTable('clip_submission').set({ state: 'needs_you', attempts: 4, message: 'Tried 4 times without success. Last: no window.' }).where('id', '=', sid).execute();
    expect((await send(owner, 'POST', `/api/clip-submissions/${sid}/retry`)).status).toBe(200);
    expect(await submissionOf(d)).toMatchObject({ state: 'waiting', attempts: 0, message: null });
  });
});

describe('which link is submitted', () => {
  it("a root part replaced by a new post is history: its link is never submitted (\"It's not there, publish now\")", async () => {
    const id = await campaign('Replaced Part Campaign', details({ platforms: { instagram: 'manual', youtube: 'cloudy' }, channelIds: [yt] }));
    await switchOn(id);
    await tdb().dbs.owner.updateTable('campaign').set({ auto_submit_from: new Date(Date.now() - 60 * MIN) }).where('id', '=', id).execute();
    const db = tdb().dbs.owner;
    const d = await post(id, yt, { link: 'https://youtu.be/OldPrivate1' });
    await db.updateTable('part').set({ state: 'replaced' }).where('workspace_id', '=', ws).where('delivery_id', '=', d).execute();
    // The new post has no link yet: nothing is submitted (the replaced part's link is never taken instead).
    await db.insertInto('part').values({ workspace_id: ws, delivery_id: d, seq: 2, kind: 'root', state: 'live', permalink: null }).execute();
    expect(await make()).toBe(0);
    expect(await submissionOf(d)).toBeUndefined();
    const refused = await send(owner, 'POST', '/api/clip-submissions', { deliveryId: d });
    expect(refused.status).toBe(422);
    expect(((await refused.json()) as { detail?: string }).detail).toBe('This post has no link yet.');
    await db.updateTable('part').set({ permalink: 'https://youtu.be/NewPublic01' }).where('workspace_id', '=', ws).where('delivery_id', '=', d).where('seq', '=', 2).execute();
    await make();
    expect(await submissionOf(d)).toMatchObject({ post_url: 'https://youtu.be/NewPublic01', state: 'waiting' });
  });

  it('Submit now takes the new post\'s link too, never the replaced one', async () => {
    const id = await campaign('Replaced By Hand Campaign', details({ platforms: { instagram: 'manual', youtube: 'cloudy' }, channelIds: [yt] }));
    const db = tdb().dbs.owner;
    const d = await post(id, yt, { link: 'https://youtu.be/OldPrivate2' });
    await db.updateTable('part').set({ state: 'replaced' }).where('workspace_id', '=', ws).where('delivery_id', '=', d).execute();
    await db.insertInto('part').values({ workspace_id: ws, delivery_id: d, seq: 2, kind: 'root', state: 'live', permalink: 'https://youtu.be/NewPublic02' }).execute();
    const made = await send(owner, 'POST', '/api/clip-submissions', { deliveryId: d });
    expect(made.status, await made.clone().text()).toBe(201);
    expect(await submissionOf(d)).toMatchObject({ post_url: 'https://youtu.be/NewPublic02' });
  });
});
