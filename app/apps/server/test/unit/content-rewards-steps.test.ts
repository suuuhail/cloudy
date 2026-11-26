/**
 * The steps on Content Rewards' pages (src/submissions/content-rewards/steps.ts), tried with a real
 * Chrome against a local stand-in built from the owner's recording: the campaign page, its submit
 * window and the Submissions page. The stand-in counts presses of the window's sending button;
 * every test ends with that count at 0. Skipped where no Chrome is installed (set
 * BROWSER_EXECUTABLE_PATH to use another Chromium browser).
 */
import { existsSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  closeBrowser,
  closeSubmitWindow,
  launchInstalledChrome,
  lookAt,
  openCampaignFilter,
  openCantSubmitList,
  openFirstSubmissionDetails,
  openPage,
  openSubmitWindow,
  pasteLink,
  postTraces,
  readSubmitWindow,
  submitWindowOpen,
  tickAgreement,
  topmost,
  viewDetailsControls,
  type Browser,
  type BrowserContext,
  type Page,
  findPostOnSubmissions,
  siteSubmissionIdFor,
} from '../../src/submissions/content-rewards/steps';
import { pressSend } from '../../src/submissions/content-rewards/send';
import { STANDIN_CAMPAIGN_ID, STANDIN_CHROME_PATHS, StandinSite } from '../helpers/content-rewards-standin';

const ID = STANDIN_CAMPAIGN_ID;

const CHROME = process.env.BROWSER_EXECUTABLE_PATH ?? STANDIN_CHROME_PATHS.find((p) => existsSync(p));

describe.skipIf(!CHROME)('Content Rewards steps on a local stand-in', () => {
  // Every request to contentrewards.com is answered by the stand-in, and every other one is
  // refused: these tests never reach the real site.
  const base = 'https://contentrewards.com';
  let site: StandinSite;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;

  beforeAll(async () => {
    browser = await launchInstalledChrome(CHROME as string, { headless: true });
  });

  afterAll(async () => {
    await closeBrowser(browser);
  });

  async function fresh(path: string): Promise<void> {
    site = new StandinSite();
    context = await browser.newContext();
    await context.route('**/*', (route) => (new URL(route.request().url()).hostname === 'contentrewards.com' ? site.handle(route) : route.abort()));
    page = await context.newPage();
    await openPage(page, `${base}${path}`);
  }

  afterEach(async () => {
    await context.close().catch(() => undefined);
  });

  const sent = async (): Promise<unknown> => page.evaluate('window.sent');

  it('opens the window with the page\'s button only, pastes, ticks, reads and closes it, and never sends', async () => {
    await fresh(`/c/campaigns/${ID}`);
    expect(await lookAt(page)).toMatchObject({ signedOut: false, botCheck: false, title: expect.stringContaining('Tokyo Girl') });
    expect(await submitWindowOpen(page)).toBe(false);
    expect(await openSubmitWindow(page)).toEqual({ ok: true });
    expect(await submitWindowOpen(page)).toBe(true);
    // Pressing "Submit clip" again is refused while the window is open: its own button has the same words.
    expect(await openSubmitWindow(page)).toMatchObject({ ok: false, reason: expect.stringContaining('already open') });

    expect(await pasteLink(page, 'https://www.instagram.com/reel/DRabc123/')).toEqual({ ok: true });
    const pasted = await readSubmitWindow(page);
    expect(pasted).toMatchObject({ isDialog: true, agreementTicked: false, sendEnabled: false });
    expect(pasted.checks).toEqual([
      { name: 'linked', shown: true },
      { name: 'notSubmitted', shown: true },
      { name: 'recent', shown: true },
    ]);
    expect(pasted.outline).toContain('Paste a link');

    expect(await tickAgreement(page)).toEqual({ ok: true });
    expect(await readSubmitWindow(page)).toMatchObject({ agreementTicked: true, sendEnabled: false });
    expect(await closeSubmitWindow(page)).toMatchObject({ ok: true, how: 'the Escape key' });
    expect(await submitWindowOpen(page)).toBe(false);
    expect(await sent()).toBe(0);
  });

  it('reports a window that would take the link, and still never sends', async () => {
    await fresh(`/c/campaigns/${ID}`);
    expect(await openSubmitWindow(page)).toEqual({ ok: true });
    expect(await pasteLink(page, 'https://www.instagram.com/reel/FRESH12345/')).toEqual({ ok: true });
    expect(await tickAgreement(page)).toEqual({ ok: true });
    expect(await readSubmitWindow(page)).toMatchObject({ agreementTicked: true, sendEnabled: true });
    expect(await closeSubmitWindow(page)).toMatchObject({ ok: true });
    expect(await sent()).toBe(0);
  });

  it('opens the list of posts the window will not take', async () => {
    await fresh(`/c/campaigns/${ID}`);
    expect(await openSubmitWindow(page)).toEqual({ ok: true });
    expect(await openCantSubmitList(page)).toEqual({ ok: true });
    expect(await (await topmost(page)).innerText()).toContain('Posted more than 30 minutes ago');
    expect(await sent()).toBe(0);
  });

  it('finds post links and post ids on the Submissions page, in a submission\'s details and in the campaign filter', async () => {
    await fresh('/c/submissions');
    expect(await viewDetailsControls(page).count()).toBe(1);
    const traces = await postTraces(page, ['DRabc123', 'NOTTHERE12']);
    expect(traces.postLinks).toContain('https://www.instagram.com/reel/DRabc123/');
    expect(traces.found).toEqual([
      { id: 'DRabc123', where: ['a[href]'] },
      { id: 'NOTTHERE12', where: [] },
    ]);

    expect(await openFirstSubmissionDetails(page)).toEqual({ ok: true });
    expect(await (await topmost(page)).innerText()).toContain('https://www.instagram.com/reel/DRabc123/');
    expect((await postTraces(page, ['DRabc123'])).found[0]?.where).toContain('text');
    await page.keyboard.press('Escape');

    expect(await openCampaignFilter(page)).toEqual({ ok: true });
    expect(await (await topmost(page)).innerText()).toContain('Tokyo Girl');
  });

  it('knows a sign-in page, and finds no submit window there', async () => {
    await fresh('/login');
    expect(await lookAt(page)).toMatchObject({ signedOut: true, botCheck: false });
    expect(await openSubmitWindow(page)).toMatchObject({ ok: false, reason: expect.stringContaining('found 0') });
  });

  it("reads the window's red reason: already in this campaign, or posted too long ago", async () => {
    await fresh(`/c/campaigns/${ID}`);
    expect(await openSubmitWindow(page)).toEqual({ ok: true });
    expect(await pasteLink(page, 'https://www.instagram.com/reel/HERE123456/')).toEqual({ ok: true });
    expect((await readSubmitWindow(page)).reason).toBe('This clip is already in GTA 6 Clipping Campaign - Tokyo Girl. A clip can only earn once.');
    await closeSubmitWindow(page);
    await openPage(page, `${base}/c/campaigns/${ID}`);
    expect(await openSubmitWindow(page)).toEqual({ ok: true });
    expect(await pasteLink(page, 'https://www.instagram.com/reel/OLD1234567/')).toEqual({ ok: true });
    expect((await readSubmitWindow(page)).reason).toBe('Posted yesterday. Clips can be submitted for 30 minutes after posting.');
    expect(await sent()).toBe(0);
  });

  it('finds a submitted post on Submissions, and reads its submission id from its details', async () => {
    await fresh('/c/submissions');
    expect(await findPostOnSubmissions(page, 'DRabc123')).toMatchObject({ found: true, cards: 1 });
    expect(await siteSubmissionIdFor(page, 'DRabc123')).toBe('bd5d069d-538d-4fc8-836f-2f778153ee93');
    expect(await findPostOnSubmissions(page, 'NOTTHERE12')).toMatchObject({ found: false });
    expect(await siteSubmissionIdFor(page, 'NOTTHERE12')).toBeNull();
  });

  it('pressSend refuses before the box is ticked or while the button is greyed out, and presses exactly once when it may', async () => {
    await fresh(`/c/campaigns/${ID}`);
    expect(await pressSend(page)).toMatchObject({ ok: false, pressed: false });
    expect(await openSubmitWindow(page)).toEqual({ ok: true });
    expect(await pasteLink(page, 'https://www.instagram.com/reel/FRESH12345/')).toEqual({ ok: true });
    expect(await pressSend(page)).toMatchObject({ ok: false, pressed: false, reason: expect.stringContaining('agreement') });
    expect(await sent()).toBe(0);
    expect(await tickAgreement(page)).toEqual({ ok: true });
    expect(await pressSend(page)).toEqual({ ok: true, pressed: true });
    expect(await sent()).toBe(1);
    // The window now shows "Clip submitted": there is no send button to press a second time.
    expect(await pressSend(page)).toMatchObject({ ok: false, pressed: false });
    expect(await sent()).toBe(1);
  });

  it('pressSend refuses a link the window does not take', async () => {
    await fresh(`/c/campaigns/${ID}`);
    expect(await openSubmitWindow(page)).toEqual({ ok: true });
    expect(await pasteLink(page, 'https://www.instagram.com/reel/OLD1234567/')).toEqual({ ok: true });
    expect(await tickAgreement(page)).toEqual({ ok: true });
    expect(await pressSend(page)).toMatchObject({ ok: false, pressed: false, reason: expect.stringContaining('cannot be pressed') });
    expect(await sent()).toBe(0);
  });
});
