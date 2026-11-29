/**
 * Whole runs of the submit job (src/submissions/run.ts, ADR 0013) with a real Chrome, against the
 * local stand-in of Content Rewards (test/helpers/content-rewards-standin.ts) and a real database.
 * Every request to contentrewards.com is answered by the stand-in; every other one is refused.
 *
 * - a fresh post is sent exactly once, seen on Submissions, and keeps the site's submission id;
 * - a post already on Submissions is done without sending; the site's reasons fail or miss;
 * - a dry run never sends; a sent post that never shows is checked, never pressed again;
 * - a signed-out session stops the workspace and says so; Chrome waits while a post is publishing.
 *
 * Skipped where no Chrome is installed (set BROWSER_EXECUTABLE_PATH to use another browser).
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyCampaignDetails, type CampaignDetails } from '@cloudclipp/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { launchInstalledChrome, type BrowserContext } from '../../src/submissions/content-rewards/steps';
import { runSubmitter, type SubmitterResult } from '../../src/submissions/run';
import { STANDIN_CAMPAIGN_ID, STANDIN_CHROME_PATHS, StandinSite } from '../helpers/content-rewards-standin';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, jsonInit, signUp, silentLogger, type TestApp } from '../helpers/fixtures';
import { meOf } from '../helpers/users';

const CHROME = process.env.BROWSER_EXECUTABLE_PATH ?? STANDIN_CHROME_PATHS.find((p) => existsSync(p));
const CR = `https://contentrewards.com/c/campaigns/${STANDIN_CAMPAIGN_ID}`;
const MIN = 60_000;

const tdb = useTestDatabase();
let ta: TestApp;
let owner = '';
let ws = '';
let ig = '';
let fb = '';
const dataDir = mkdtempSync(join(tmpdir(), 'cloudy-submit-'));

const send = (method: string, path: string, body?: unknown): Promise<Response> => Promise.resolve(ta.app.request(path, jsonInit(ta.deps, method, body, owner)));

async function addChannel(connectorId: 'instagram' | 'youtube' | 'facebook', name: string): Promise<string> {
  const id = randomUUID();
  await tdb().dbs.owner.insertInto('channel').values({ id, workspace_id: ws, connector_id: connectorId, external_id: `ext-${id}`, display_name: name, handle: name.toLowerCase().replace(/\s+/g, '') }).execute();
  return id;
}

async function campaign(name: string, dryRun = false, over: Partial<CampaignDetails> = {}): Promise<string> {
  const made = await send('POST', '/api/campaigns', { name });
  expect(made.status).toBe(201);
  const id = ((await made.json()) as { campaign: { id: string } }).campaign.id;
  const d: CampaignDetails = { ...emptyCampaignDetails(), marketplace: 'Content Rewards', submitUrl: CR, gate: 'submit-after-post', submitWithinMinutes: 30, platforms: { instagram: 'cloudy' }, channelIds: [ig], ...over };
  expect((await send('PUT', `/api/campaign-details/${id}`, { details: d })).status).toBe(200);
  expect((await send('PUT', `/api/campaign-details/${id}/auto-submit`, { on: true, dryRun })).status).toBe(200);
  // Switched on a while ago, so the posts below count as live after it.
  await tdb().dbs.owner.updateTable('campaign').set({ auto_submit_from: new Date(Date.now() - 10 * MIN) }).where('id', '=', id).execute();
  return id;
}

/** A live post of the campaign (Instagram unless `channel` says); the word in its link tells the stand-in what to answer. */
async function post(campaignId: string, link: string, opts: { state?: 'published' | 'publishing'; channel?: string } = {}): Promise<string> {
  const db = tdb().dbs.owner;
  const live = new Date(Date.now() - 3 * MIN);
  const piece = await db.insertInto('piece').values({ workspace_id: ws, base_text: 'clip', campaign_id: campaignId }).returning('id').executeTakeFirstOrThrow();
  const state = opts.state ?? 'published';
  const d = await db
    .insertInto('delivery')
    .values({ workspace_id: ws, piece_id: piece.id, channel_id: opts.channel ?? ig, occurrence_at: live, prepare_at: live, due_at: live, state, verification: state === 'published' ? 'verified' : 'pending', published_at: state === 'published' ? live : null })
    .returning('id')
    .executeTakeFirstOrThrow();
  await db.insertInto('part').values({ workspace_id: ws, delivery_id: d.id, seq: 1, kind: 'root', permalink: link }).execute();
  return d.id;
}

const submissionOf = (deliveryId: string) => tdb().dbs.owner.selectFrom('clip_submission').selectAll().where('delivery_id', '=', deliveryId).executeTakeFirstOrThrow();
const events = (type: string) => tdb().dbs.owner.selectFrom('event').select(['subject_id', 'payload']).where('type', '=', type).where('workspace_id', '=', ws).execute();

async function run(site: StandinSite, now: () => Date = () => new Date()): Promise<SubmitterResult> {
  return runSubmitter(
    {
      dbs: tdb().dbs,
      vault: ta.deps.vault,
      log: silentLogger(),
      authSecret: 'test-secret-for-the-submit-lock',
      dataDir,
      now,
      launch: () => launchInstalledChrome(CHROME as string, { headless: true }),
      prepareContext: async (context: BrowserContext) => {
        await context.route('**/*', (route) => (new URL(route.request().url()).hostname === 'contentrewards.com' ? site.handle(route) : route.abort()));
      },
    },
    { confirmTries: 2, confirmWaitMs: 300 },
  );
}

/** Saves the stand-in sign-in again: the signed-out test leaves the workspace's session signed out. */
async function signInAgain(): Promise<void> {
  const session = {
    site: 'contentrewards.com',
    state: { cookies: [{ name: '__Host-cr-session', value: 'stand-in', domain: 'contentrewards.com', path: '/', expires: Date.UTC(2027, 0, 1) / 1000, httpOnly: true, secure: true, sameSite: 'Lax' }], origins: [] },
  };
  expect((await send('PUT', '/api/marketplace-session', session)).status).toBe(200);
}

/** Takes every submission of earlier tests out of the way, so each run sees only its own. */
async function clearSubmissions(): Promise<void> {
  await tdb().dbs.owner.updateTable('clip_submission').set({ state: 'done', next_try_at: new Date(Date.now() + 60 * MIN) }).where('workspace_id', '=', ws).where('state', 'in', ['waiting', 'working', 'sent']).execute();
}

describe.skipIf(!CHROME)('the submit job on a local stand-in of Content Rewards', () => {
  beforeAll(async () => {
    ta = createTestApp(tdb());
    owner = await signUp(ta, { email: 'owner-run@example.com', name: 'Owner' });
    ws = (await meOf(ta, owner)).workspace.id;
    ig = await addChannel('instagram', 'Brand IG');
    fb = await addChannel('facebook', 'Brand FB');
    const session = {
      site: 'contentrewards.com',
      state: { cookies: [{ name: '__Host-cr-session', value: 'stand-in', domain: 'contentrewards.com', path: '/', expires: Date.UTC(2027, 0, 1) / 1000, httpOnly: true, secure: true, sameSite: 'Lax' }], origins: [] },
    };
    expect((await send('PUT', '/api/marketplace-session', session)).status).toBe(200);
  });

  it('sends a fresh post once and confirms it; does not send what is already in; follows the site\'s reasons', { timeout: 300_000 }, async () => {
    const id = await campaign('Run Campaign');
    const fresh = await post(id, 'https://www.instagram.com/reel/FRESH00001/');
    const already = await post(id, 'https://www.instagram.com/reel/DRabc123/');
    const old = await post(id, 'https://www.instagram.com/reel/OLD0000001/');
    const elsewhere = await post(id, 'https://www.instagram.com/reel/ELSEWHERE1/');
    const here = await post(id, 'https://www.instagram.com/reel/HERE000001/');
    const site = new StandinSite();

    const result = await run(site);
    expect(result).toMatchObject({ ran: true, summary: { made: 5, chrome: true, stopped: null } });
    expect(site.sends).toEqual(['https://www.instagram.com/reel/FRESH00001/']);

    expect(await submissionOf(fresh)).toMatchObject({ state: 'done', site_submission_id: '00000001-1111-4222-8333-444455556666' });
    expect((await submissionOf(fresh)).sent_at).not.toBeNull();
    expect(await submissionOf(already)).toMatchObject({ state: 'done', site_submission_id: 'bd5d069d-538d-4fc8-836f-2f778153ee93', sent_at: null });
    expect(await submissionOf(old)).toMatchObject({ state: 'missed', message: 'Posted yesterday. Clips can be submitted for 30 minutes after posting.' });
    expect(await submissionOf(elsewhere)).toMatchObject({ state: 'failed', message: 'This clip is already in Another Campaign. A clip can only earn once.' });
    expect((await submissionOf(elsewhere)).screenshot).toMatch(/\.png$/);
    expect(await submissionOf(here)).toMatchObject({ state: 'done', sent_at: null });
    expect((await events('submission.failed')).map((e) => e.subject_id)).toContain(elsewhere);
    expect((await events('submission.missed')).map((e) => e.subject_id)).toContain(old);

    // A second run finds nothing to do and starts no Chrome.
    const again = await run(site);
    expect(again).toMatchObject({ ran: true, summary: { chrome: false, tried: 0 } });
    expect(site.sends).toHaveLength(1);

    // The session the site renewed is saved, and its use is shown.
    const list = await send('GET', '/api/clip-submissions');
    expect(((await list.json()) as { lastRunAt: string | null }).lastRunAt).not.toBeNull();
  });

  it('sends a Facebook reel once and confirms it by its video id; a Facebook link that names no video is never pasted (ADR 0017)', { timeout: 300_000 }, async () => {
    await clearSubmissions();
    const id = await campaign('Facebook Run Campaign', false, { platforms: { facebook: 'cloudy' }, channelIds: [fb] });
    // `FRESH` in the link tells the stand-in to take it; Cloudy reads the video id from the path.
    const reel = await post(id, 'https://www.facebook.com/reel/1000000000017/?FRESH', { channel: fb });
    const share = await post(id, 'https://www.facebook.com/share/r/1AbCdEfGh/', { channel: fb });
    const site = new StandinSite();

    await run(site);
    expect(site.sends).toEqual(['https://www.facebook.com/reel/1000000000017/?FRESH']);
    expect(await submissionOf(reel)).toMatchObject({ state: 'done', platform: 'facebook' });
    expect((await submissionOf(reel)).sent_at).not.toBeNull();
    expect(await submissionOf(share)).toMatchObject({ state: 'failed', message: "Cloudy cannot read the post's link: https://www.facebook.com/share/r/1AbCdEfGh/" });
    expect((await events('submission.failed')).map((e) => e.subject_id)).toContain(share);

    // Nothing is pressed again.
    await run(site);
    expect(site.sends).toHaveLength(1);
  });

  it('a dry run goes through every step but never sends', { timeout: 300_000 }, async () => {
    await clearSubmissions();
    const id = await campaign('Dry Run Campaign', true);
    const d = await post(id, 'https://www.instagram.com/reel/FRESH00002/');
    const site = new StandinSite();
    await run(site);
    expect(site.sends).toEqual([]);
    expect(await submissionOf(d)).toMatchObject({ state: 'rehearsed', dry_run: true, sent_at: null });
    expect((await submissionOf(d)).screenshot).toMatch(/\.png$/);
  });

  it('a sent post that never shows is checked, never pressed again, then waits for a person', { timeout: 300_000 }, async () => {
    await clearSubmissions();
    const id = await campaign('Hidden Campaign');
    const d = await post(id, 'https://www.instagram.com/reel/FRESH00003/');
    const site = new StandinSite();
    site.hideNewSubmissions = true;
    await run(site);
    expect(site.sends).toEqual(['https://www.instagram.com/reel/FRESH00003/']);
    expect(await submissionOf(d)).toMatchObject({ state: 'sent' });

    const later = () => new Date(Date.now() + 2 * MIN);
    await run(site, later);
    expect(site.sends).toHaveLength(1);
    expect(await submissionOf(d)).toMatchObject({ state: 'sent' });

    const muchLater = () => new Date(Date.now() + 12 * MIN);
    await run(site, muchLater);
    expect(site.sends).toHaveLength(1);
    expect(await submissionOf(d)).toMatchObject({ state: 'needs_you' });
    expect((await submissionOf(d)).message).toMatch(/does not press again/);
  });

  it('posting comes first: no Chrome while a post is being published', { timeout: 300_000 }, async () => {
    await clearSubmissions();
    const id = await campaign('Busy Campaign');
    await post(id, 'https://www.instagram.com/reel/FRESH00004/');
    const busy = await post(id, 'https://www.instagram.com/reel/FRESH00005/', { state: 'publishing' });
    const site = new StandinSite();
    expect(await run(site)).toMatchObject({ ran: true, summary: { waited: true, chrome: false } });
    expect(site.sends).toEqual([]);
    await tdb().dbs.owner.updateTable('delivery').set({ state: 'cancelled' }).where('id', '=', busy).execute();
  });

  it('a signed-out session stops the workspace, says so once, and holds its submissions for a person', { timeout: 300_000 }, async () => {
    await clearSubmissions();
    const id = await campaign('Signed Out Campaign');
    const d = await post(id, 'https://www.instagram.com/reel/FRESH00006/');
    const site = new StandinSite();
    site.signedIn = false;
    await run(site);
    expect(site.sends).toEqual([]);
    expect(await submissionOf(d)).toMatchObject({ state: 'needs_you' });
    expect((await submissionOf(d)).message).toMatch(/cr-session/);
    expect(await events('submission.signed_out')).toHaveLength(1);
    const session = await tdb().dbs.owner.selectFrom('marketplace_session').select('signed_out_at').where('workspace_id', '=', ws).executeTakeFirstOrThrow();
    expect(session.signed_out_at).not.toBeNull();
  });

  // ADR 0016: the submit window of 2026-11-27, and windows Cloudy does not recognise.

  it("the window of 2026-11-27: sends a fresh post once and confirms it, and follows the site's reasons", { timeout: 300_000 }, async () => {
    await clearSubmissions();
    await signInAgain();
    const id = await campaign('New Window Campaign');
    const fresh = await post(id, 'https://www.instagram.com/reel/FRESH00011/');
    const old = await post(id, 'https://www.instagram.com/reel/OLD0000011/');
    const elsewhere = await post(id, 'https://www.instagram.com/reel/ELSEWHERE11/');
    const here = await post(id, 'https://www.instagram.com/reel/HERE000011/');
    const site = new StandinSite();
    site.windows = ['clip-link'];

    expect(await run(site)).toMatchObject({ ran: true, summary: { made: 4, chrome: true, stopped: null } });
    expect(site.sends).toEqual(['https://www.instagram.com/reel/FRESH00011/']);
    expect(await submissionOf(fresh)).toMatchObject({ state: 'done', attempts: 1 });
    expect((await submissionOf(fresh)).sent_at).not.toBeNull();
    expect(await submissionOf(old)).toMatchObject({ state: 'missed', message: 'Posted yesterday. Clips can be submitted for 30 minutes after posting.' });
    expect(await submissionOf(elsewhere)).toMatchObject({ state: 'failed', message: 'This clip is already in Another Campaign. A clip can only earn once.' });
    expect(await submissionOf(here)).toMatchObject({ state: 'done', sent_at: null });
  });

  it('a window Cloudy does not recognise is tried again on a later run, and nothing is pressed meanwhile', { timeout: 300_000 }, async () => {
    await clearSubmissions();
    await signInAgain();
    const id = await campaign('Changing Window Campaign');
    const d = await post(id, 'https://www.instagram.com/reel/FRESH00012/');
    const site = new StandinSite();
    site.windows = ['broken', 'paste-a-link'];

    await run(site);
    expect(site.sends).toEqual([]);
    const waiting = await submissionOf(d);
    expect(waiting).toMatchObject({ state: 'waiting', attempts: 1, sent_at: null });
    expect(waiting.message).toMatch(/did not look as expected.*Something went wrong/);
    expect(waiting.screenshot).toMatch(/\.png$/);
    expect((await events('submission.needs_you')).map((e) => e.subject_id)).not.toContain(d);

    // The next run, past its retry time, gets the usual window.
    await run(site, () => new Date(Date.now() + 3 * MIN));
    expect(site.sends).toEqual(['https://www.instagram.com/reel/FRESH00012/']);
    expect(await submissionOf(d)).toMatchObject({ state: 'done', attempts: 2 });
  });

  it('a window that stays unrecognised waits for a person after 4 tries, and is never pressed', { timeout: 300_000 }, async () => {
    await clearSubmissions();
    await signInAgain();
    const id = await campaign('Broken Window Campaign');
    const d = await post(id, 'https://www.instagram.com/reel/FRESH00013/');
    const site = new StandinSite();
    site.windows = ['broken'];
    for (let i = 0; i < 4; i++) await run(site, () => new Date(Date.now() + i * 3 * MIN));
    expect(site.sends).toEqual([]);
    expect(site.campaignLoads).toBe(4);
    const row = await submissionOf(d);
    expect(row).toMatchObject({ state: 'needs_you', attempts: 4 });
    expect(row.message).toMatch(/^Tried 4 times without success\. Last: The campaign page did not look as expected/);
    expect((await events('submission.needs_you')).map((e) => e.subject_id)).toContain(d);
  });

  it('a send button the site makes pressable a few seconds after the box is ticked is waited for', { timeout: 300_000 }, async () => {
    await clearSubmissions();
    await signInAgain();
    const id = await campaign('Slow Button Campaign');
    const d = await post(id, 'https://www.instagram.com/reel/FRESH00014/');
    const site = new StandinSite();
    site.windows = ['slow'];
    await run(site);
    expect(site.sends).toEqual(['https://www.instagram.com/reel/FRESH00014/']);
    expect(await submissionOf(d)).toMatchObject({ state: 'done' });
  });
});
