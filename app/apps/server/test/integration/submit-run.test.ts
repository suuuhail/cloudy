/**
 * Whole runs of the submit job (src/submissions/run.ts, ADR 0013) with a real Chrome, against the
 * local stand-in of Content Rewards (test/helpers/content-rewards-standin.ts) and a real database.
 * Every request to contentrewards.com is answered by the stand-in; every other one is refused.
 *
 * - a fresh post is sent exactly once, seen on Submissions, and keeps the site's submission id;
 * - a post already on Submissions is done without sending; the site's reasons fail or miss;
 * - a dry run never sends; a sent post that never shows is checked, never pressed again;
 * - a signed-out session stops the workspace and says so; Chrome waits while a post is publishing
 *   or a request is on its way, never for an unknown attempt (the cancelled post of 2026-12-04),
 *   nor for a post only waiting for its recheck (ADR 0021).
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
import { CHROME_TROUBLE_MESSAGE, HELD_BACK_MESSAGE, NOT_REACHED_MESSAGE } from '../../src/submissions/store';
import { STANDIN_CAMPAIGN_ID, STANDIN_CHROME_PATHS, StandinSite } from '../helpers/content-rewards-standin';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, jsonInit, signUp, silentLogger, type TestApp } from '../helpers/fixtures';
import { makeInvite, meOf } from '../helpers/users';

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
    try {
      const site = new StandinSite();
      expect(await run(site)).toMatchObject({ ran: true, summary: { waited: true, waitedFor: 'publishing', chrome: false } });
      expect(site.sends).toEqual([]);
    } finally {
      // Left publishing, it would hold Chrome back in every later test.
      await tdb().dbs.owner.updateTable('delivery').set({ state: 'cancelled' }).where('id', '=', busy).execute();
    }
  });

  it('an unknown attempt never holds Chrome back, not even on a post cancelled after it (2026-12-04); a request on its way does, and says so', { timeout: 300_000 }, async () => {
    await clearSubmissions();
    const db = tdb().dbs.owner;
    const id = await campaign('Outage Campaign');
    const attemptOn = async (deliveryId: string): Promise<string> => {
      const part = await db.selectFrom('part').select('id').where('workspace_id', '=', ws).where('delivery_id', '=', deliveryId).executeTakeFirstOrThrow();
      const a = await db.insertInto('attempt').values({ workspace_id: ws, part_id: part.id, attempt_no: 1, idem_key: `cc:${part.id}`, deadline_at: new Date(Date.now() + 30_000) }).returning('id').executeTakeFirstOrThrow();
      return a.id;
    };
    // The post of 2026-12-04: its publish request got no answer during the proxy outage (unknown),
    // it went to needs_review, and the user cancelled it. Its attempt stays unknown for ever.
    const outage = await post(id, 'https://www.instagram.com/reel/OUTAGE0001/', { state: 'publishing' });
    const lost = await attemptOn(outage);
    await db.updateTable('attempt').set({ outcome: 'unknown', error_kind: 'outcome_unknown' }).where('id', '=', lost).execute();
    await db.updateTable('delivery').set({ state: 'cancelled' }).where('id', '=', outage).execute();
    // Another post's request on its way (an upload or a send) does hold Chrome back.
    const other = await post(id, 'https://www.instagram.com/reel/OUTAGE0002/', { state: 'publishing' });
    await db.updateTable('delivery').set({ state: 'ready' }).where('id', '=', other).execute();
    const onItsWay = await attemptOn(other);
    // Its request comes back without an answer: unknown, so nothing is on its way any more. Attempts
    // are never deleted, so this also runs if an assertion fails (else every later test would wait).
    const settle = async () => {
      await db.updateTable('attempt').set({ outcome: 'unknown', error_kind: 'outcome_unknown' }).where('id', '=', onItsWay).where('outcome', '=', 'dispatching').execute();
      await db.updateTable('delivery').set({ state: 'cancelled' }).where('id', '=', other).execute();
    };
    const d = await post(id, 'https://www.instagram.com/reel/FRESH00010/');
    const site = new StandinSite();
    try {
      expect(await run(site)).toMatchObject({ ran: true, summary: { waited: true, waitedFor: 'sending', chrome: false } });
      expect(site.sends).toEqual([]);
      expect(await submissionOf(d)).toMatchObject({ state: 'waiting', attempts: 0, message: HELD_BACK_MESSAGE });
    } finally {
      await settle();
    }
    expect(await run(site)).toMatchObject({ ran: true, summary: { waited: false, chrome: true, done: 1 } });
    expect(site.sends).toHaveLength(1);
    expect(await submissionOf(d)).toMatchObject({ state: 'done', message: null });
  });

  it('a post still publishing that only waits for its recheck (its attempt unknown) does not hold Chrome back: the submission goes in (ADR 0021)', { timeout: 300_000 }, async () => {
    await clearSubmissions();
    const db = tdb().dbs.owner;
    const id = await campaign('Recheck Campaign');
    // A publish request with no answer during an outage: the delivery stays publishing while the engine rechecks.
    const waits = await post(id, 'https://www.instagram.com/reel/RECHECK001/', { state: 'publishing' });
    const part = await db.selectFrom('part').select('id').where('workspace_id', '=', ws).where('delivery_id', '=', waits).executeTakeFirstOrThrow();
    const d = await post(id, 'https://www.instagram.com/reel/FRESH00011/');
    const site = new StandinSite();
    try {
      // An attempt starts dispatching (I1); its request then comes back without an answer.
      const a = await db.insertInto('attempt').values({ workspace_id: ws, part_id: part.id, attempt_no: 1, idem_key: `cc:${part.id}`, deadline_at: new Date(Date.now() + 30_000) }).returning('id').executeTakeFirstOrThrow();
      await db.updateTable('attempt').set({ outcome: 'unknown', error_kind: 'outcome_unknown' }).where('id', '=', a.id).where('workspace_id', '=', ws).execute();
      expect(await run(site)).toMatchObject({ ran: true, summary: { waited: false, chrome: true, done: 1 } });
      expect(site.sends).toEqual(['https://www.instagram.com/reel/FRESH00011/']);
      expect(await submissionOf(d)).toMatchObject({ state: 'done', message: null });
    } finally {
      // Nothing left on its way or publishing: either would hold Chrome back in every later test.
      await db.updateTable('attempt').set({ outcome: 'unknown', error_kind: 'outcome_unknown' }).where('part_id', '=', part.id).where('workspace_id', '=', ws).where('outcome', '=', 'dispatching').execute();
      await db.updateTable('delivery').set({ state: 'cancelled' }).where('id', '=', waits).execute();
    }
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

  it("a campaign page whose Submit clip is greyed out is a page Cloudy does not recognise: tried again later, with its reason and a screenshot, never pressed (2026-12-02/03)", { timeout: 300_000 }, async () => {
    await clearSubmissions();
    const id = await campaign('Greyed Campaign');
    const d = await post(id, 'https://www.instagram.com/reel/FRESH00011/');
    const site = new StandinSite();
    site.windows = ['greyed'];
    await run(site);
    expect(site.sends).toEqual([]);
    const row = await submissionOf(d);
    expect(row).toMatchObject({ state: 'waiting', attempts: 1 });
    expect(row.message).toMatch(/Submit clip" button could not be pressed/);
    expect(row.message).toMatch(/not enabled|disabled/);
    expect(row.screenshot).toMatch(/\.png$/);
  });

  it("Chrome that cannot start leaves a note on the due submissions, naming no folder of the server; the run still fails", { timeout: 300_000 }, async () => {
    await clearSubmissions();
    const id = await campaign('No Chrome Campaign');
    const d = await post(id, 'https://www.instagram.com/reel/FRESH00012/');
    let cleaned = 0;
    const failing = runSubmitter({
      dbs: tdb().dbs,
      vault: ta.deps.vault,
      log: silentLogger(),
      authSecret: 'test-secret-for-the-submit-lock',
      dataDir,
      launch: () => Promise.reject(new Error('/home/u000/cloudy-data/browser/chromium: error while loading shared libraries: libnss3.so')),
      afterClose: () => void cleaned++,
    });
    await expect(failing).rejects.toThrow(/libnss3/);
    expect(cleaned).toBe(1);
    const row = await submissionOf(d);
    expect(row).toMatchObject({ state: 'waiting', attempts: 0, message: CHROME_TROUBLE_MESSAGE });
    expect(row.message).not.toMatch(/home|libnss3/);
  });

  it('a run that stops before it gets to a submission says so on it, and a missed one keeps it', { timeout: 300_000 }, async () => {
    await clearSubmissions();
    const id = await campaign('Not Reached Campaign');
    const d = await post(id, 'https://www.instagram.com/reel/FRESH00013/');
    const site = new StandinSite();
    const result = await runSubmitter(
      { dbs: tdb().dbs, vault: ta.deps.vault, log: silentLogger(), authSecret: 'test-secret-for-the-submit-lock', dataDir, launch: () => launchInstalledChrome(CHROME as string, { headless: true }) },
      { budgetMs: 0 },
    );
    expect(result).toMatchObject({ ran: true, summary: { chrome: true, tried: 0 } });
    expect(site.sends).toEqual([]);
    expect(await submissionOf(d)).toMatchObject({ state: 'waiting', attempts: 0, message: NOT_REACHED_MESSAGE });
  });

  it('a try that breaks off keeps a screenshot and the first line of the error; it is tried again', { timeout: 300_000 }, async () => {
    await clearSubmissions();
    const id = await campaign('Broke Off Campaign');
    const d = await post(id, 'https://www.instagram.com/reel/FRESH00014/');
    const site = new StandinSite();
    const result = await runSubmitter(
      {
        dbs: tdb().dbs,
        vault: ta.deps.vault,
        log: silentLogger(),
        authSecret: 'test-secret-for-the-submit-lock',
        dataDir,
        launch: () => launchInstalledChrome(CHROME as string, { headless: true }),
        // The Submissions page cannot be loaded at all: the check first breaks off.
        prepareContext: async (context: BrowserContext) => {
          await context.route('**/*', (route) => {
            const url = new URL(route.request().url());
            if (url.hostname !== 'contentrewards.com' || url.pathname.startsWith('/c/submissions')) return route.abort();
            return site.handle(route);
          });
        },
      },
      { confirmTries: 1, confirmWaitMs: 100 },
    );
    // Said first, so a failure shows which part went wrong: the run held the lock, started Chrome and tried it once.
    expect(result).toMatchObject({ ran: true, summary: { chrome: true, tried: 1 } });
    expect(site.sends).toEqual([]);
    const row = await submissionOf(d);
    expect(row).toMatchObject({ state: 'waiting', attempts: 1 });
    expect(row.message).toMatch(/^This try broke off: /);
    expect(row.screenshot).toMatch(/\.png$/);
  });

  it("one user's workspace whose page Chrome cannot open says so, and the other users' submissions still go in", { timeout: 300_000 }, async () => {
    await clearSubmissions();
    // A second user, with their own channel, campaign, session and a due post.
    const inv = await makeInvite(ta, owner, 'second-run');
    const other = await signUp(ta, { email: 'second-run@example.com', name: 'Second', invite: inv.code });
    const otherMe = await meOf(ta, other);
    const ws2 = otherMe.workspace.id;
    const db = tdb().dbs.owner;
    expect((await send('PUT', `/api/users/${otherMe.user.id}/campaign-tools`, { on: true })).status).toBe(204);
    const ig2 = randomUUID();
    await db.insertInto('channel').values({ id: ig2, workspace_id: ws2, connector_id: 'instagram', external_id: `ext-${ig2}`, display_name: 'Second IG', handle: 'secondig' }).execute();
    const as2 = (method: string, path: string, body?: unknown): Promise<Response> => Promise.resolve(ta.app.request(path, jsonInit(ta.deps, method, body, other)));
    const session2 = {
      site: 'contentrewards.com',
      state: { cookies: [{ name: '__Host-cr-session', value: 'stand-in-second', domain: 'contentrewards.com', path: '/', expires: Date.UTC(2027, 0, 1) / 1000, httpOnly: true, secure: true, sameSite: 'Lax' }], origins: [] },
    };
    expect((await as2('PUT', '/api/marketplace-session', session2)).status).toBe(200);
    const made = await as2('POST', '/api/campaigns', { name: 'Second Campaign' });
    expect(made.status, await made.clone().text()).toBe(201);
    const c2 = ((await made.json()) as { campaign: { id: string } }).campaign.id;
    const d2: CampaignDetails = { ...emptyCampaignDetails(), marketplace: 'Content Rewards', submitUrl: CR, gate: 'submit-after-post', submitWithinMinutes: 30, platforms: { instagram: 'cloudy' }, channelIds: [ig2] };
    expect((await as2('PUT', `/api/campaign-details/${c2}`, { details: d2 })).status).toBe(200);
    expect((await as2('PUT', `/api/campaign-details/${c2}/auto-submit`, { on: true, dryRun: false })).status).toBe(200);
    await db.updateTable('campaign').set({ auto_submit_from: new Date(Date.now() - 10 * MIN) }).where('id', '=', c2).execute();
    const live = new Date(Date.now() - 3 * MIN);
    const piece2 = await db.insertInto('piece').values({ workspace_id: ws2, base_text: 'clip', campaign_id: c2 }).returning('id').executeTakeFirstOrThrow();
    const del2 = await db
      .insertInto('delivery')
      .values({ workspace_id: ws2, piece_id: piece2.id, channel_id: ig2, occurrence_at: live, prepare_at: live, due_at: live, state: 'published', verification: 'verified', published_at: live })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db.insertInto('part').values({ workspace_id: ws2, delivery_id: del2.id, seq: 1, kind: 'root', permalink: 'https://www.instagram.com/reel/FRESH00016/' }).execute();
    // And the owner's own due post.
    const id = await campaign('Owner Next To Second Campaign');
    const mine = await post(id, 'https://www.instagram.com/reel/FRESH00015/');

    const site = new StandinSite();
    const result = await runSubmitter({
      dbs: tdb().dbs,
      vault: ta.deps.vault,
      log: silentLogger(),
      authSecret: 'test-secret-for-the-submit-lock',
      dataDir,
      launch: () => launchInstalledChrome(CHROME as string, { headless: true }),
      // Chrome cannot open a page for the second user's session only.
      prepareContext: async (context: BrowserContext) => {
        if ((await context.storageState()).cookies.some((c) => c.value === 'stand-in-second')) throw new Error('/home/u000/cloudy-data/browser: Target page, context or browser has been closed');
        await context.route('**/*', (route) => (new URL(route.request().url()).hostname === 'contentrewards.com' ? site.handle(route) : route.abort()));
      },
    }, { confirmTries: 2, confirmWaitMs: 300 });
    expect(result).toMatchObject({ ran: true, summary: { chrome: true } });
    expect(site.sends).toEqual(['https://www.instagram.com/reel/FRESH00015/']);
    expect(await submissionOf(mine)).toMatchObject({ state: 'done' });
    const theirs = await submissionOf(del2.id);
    expect(theirs).toMatchObject({ state: 'waiting', attempts: 0, message: CHROME_TROUBLE_MESSAGE });
    expect(theirs.message).not.toMatch(/home/);
    // Its session was not touched: no page ever opened for it.
    const s2 = await db.selectFrom('marketplace_session').select('last_used_at').where('workspace_id', '=', ws2).executeTakeFirstOrThrow();
    expect(s2.last_used_at).toBeNull();
    await db.updateTable('clip_submission').set({ state: 'done' }).where('workspace_id', '=', ws2).execute();
  });
});
