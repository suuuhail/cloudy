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
  pasteLinkNoting,
  postTraces,
  readSubmitWindow,
  submitWindowOpen,
  tickAgreement,
  topmost,
  viewDetailsControls,
  waitForSendEnabled,
  type Browser,
  type BrowserContext,
  type Page,
  findPostOnSubmissions,
  siteSubmissionIdFor,
  clickWhy,
} from '../../src/submissions/content-rewards/steps';
import { pressSend } from '../../src/submissions/content-rewards/send';
import { soundsLikeRefusal } from '../../src/submissions/content-rewards/site';
import { STANDIN_CAMPAIGN_ID, STANDIN_CHROME_PATHS, StandinSite, type StandinWindow } from '../helpers/content-rewards-standin';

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

  async function fresh(path: string, window: StandinWindow = 'paste-a-link'): Promise<void> {
    site = new StandinSite();
    site.windows = [window];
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

  it("a post on Submissions whose details cannot be opened is still found; its site id is then unknown, never an error", { timeout: 30_000 }, async () => {
    await fresh('/c/submissions');
    expect(await findPostOnSubmissions(page, 'DRabc123')).toMatchObject({ found: true });
    await page.evaluate("document.querySelectorAll('button.details').forEach((b) => b.setAttribute('disabled', ''))");
    expect(await siteSubmissionIdFor(page, 'DRabc123')).toBeNull();
  });

  it('finds a Facebook reel on Submissions by its video id, and no other reel (ADR 0017)', async () => {
    await fresh('/c/submissions');
    site.submitted.push({ link: 'https://www.facebook.com/reel/1234567890123/', id: 'c3a1f0b2-7d4e-4f5a-9b6c-0d1e2f3a4b5c' });
    expect(await findPostOnSubmissions(page, '1234567890123')).toMatchObject({ found: true, cards: 2 });
    expect(await siteSubmissionIdFor(page, '1234567890123')).toBe('c3a1f0b2-7d4e-4f5a-9b6c-0d1e2f3a4b5c');
    expect(await findPostOnSubmissions(page, '9876543210987')).toMatchObject({ found: false });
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

  // ADR 0016: other kinds of submit window. The window of 2026-11-26 above is found the first way.

  it('finds the link field of the window of 2026-11-26 the first way, as before', async () => {
    await fresh(`/c/campaigns/${ID}`);
    expect(await openSubmitWindow(page)).toEqual({ ok: true });
    const pasted = await pasteLinkNoting(page, 'https://www.instagram.com/reel/FRESH12345/');
    expect(pasted).toMatchObject({ ok: true, way: 'its "Paste a link" hint' });
    expect(await sent()).toBe(0);
  });

  it('finds the window of 2026-11-27 (no "Paste a link" hint) and never takes its campaign card for a reason', async () => {
    await fresh(`/c/campaigns/${ID}`, 'clip-link');
    expect(await submitWindowOpen(page)).toBe(false);
    expect(await openSubmitWindow(page)).toEqual({ ok: true });
    expect(await submitWindowOpen(page)).toBe(true);
    // Its own button says "Submit clip" too: the page's is not pressed while the window is open.
    expect(await openSubmitWindow(page)).toMatchObject({ ok: false, reason: expect.stringContaining('already open') });

    const pasted = await pasteLinkNoting(page, 'https://www.instagram.com/reel/FRESH12345/');
    if (!pasted.ok) throw new Error(pasted.reason);
    expect(pasted.way).toBe('a hint that is a link');
    // Read without the lines from before the link, the campaign card above the checks looks like a reason.
    expect((await readSubmitWindow(page)).reason).toContain('$3.00 per 1K views');
    const read = await readSubmitWindow(page, { before: pasted.before });
    expect(read).toMatchObject({ isDialog: true, agreementTicked: false, sendEnabled: false, reason: '@brand.ig · Instagram reel · 2 minutes ago' });
    expect(read.checks.every((c) => c.shown)).toBe(true);
    expect(soundsLikeRefusal(read.reason ?? '')).toBe(false);

    expect(await tickAgreement(page)).toEqual({ ok: true });
    expect(await readSubmitWindow(page, { before: pasted.before })).toMatchObject({ agreementTicked: true, sendEnabled: true });
    expect(await closeSubmitWindow(page)).toMatchObject({ ok: true, how: 'the Escape key' });
    expect(await submitWindowOpen(page)).toBe(false);
    expect(site.sends).toEqual([]);
  });

  it("reads the 2026-11-27 window's reasons word for word, and presses its send button exactly once when it may", async () => {
    await fresh(`/c/campaigns/${ID}`, 'clip-link');
    const cases = [
      ['https://www.instagram.com/reel/ELSEWHERE1/', 'This clip is already in Another Campaign. A clip can only earn once.'],
      ['https://www.instagram.com/reel/HERE123456/', 'This clip is already in GTA 6 Clipping Campaign - Tokyo Girl. A clip can only earn once.'],
      ['https://www.instagram.com/reel/OLD1234567/', 'Posted yesterday. Clips can be submitted for 30 minutes after posting.'],
    ] as const;
    for (const [link, reason] of cases) {
      await openPage(page, `${base}/c/campaigns/${ID}`);
      expect(await openSubmitWindow(page)).toEqual({ ok: true });
      const pasted = await pasteLinkNoting(page, link);
      if (!pasted.ok) throw new Error(pasted.reason);
      expect((await readSubmitWindow(page, { before: pasted.before })).reason).toBe(reason);
    }
    await openPage(page, `${base}/c/campaigns/${ID}`);
    expect(await openSubmitWindow(page)).toEqual({ ok: true });
    expect(await pasteLink(page, 'https://www.instagram.com/reel/FRESH12345/')).toEqual({ ok: true });
    expect(await pressSend(page)).toMatchObject({ ok: false, pressed: false, reason: expect.stringContaining('agreement') });
    expect(await tickAgreement(page)).toEqual({ ok: true });
    expect(await pressSend(page)).toEqual({ ok: true, pressed: true });
    expect(await pressSend(page)).toMatchObject({ ok: false, pressed: false });
    expect(site.sends).toEqual(['https://www.instagram.com/reel/FRESH12345/']);
  });

  it('finds a field named like "Video URL", a page button that says "Submit a clip", and a send button that says "Submit"', async () => {
    await fresh(`/c/campaigns/${ID}`, 'bare');
    expect(await openSubmitWindow(page)).toEqual({ ok: true });
    const pasted = await pasteLinkNoting(page, 'https://www.instagram.com/reel/FRESH12345/');
    if (!pasted.ok) throw new Error(pasted.reason);
    expect(pasted.way).toBe('its name');
    expect(await tickAgreement(page)).toEqual({ ok: true });
    expect(await readSubmitWindow(page, { before: pasted.before })).toMatchObject({ isDialog: true, agreementTicked: true, sendEnabled: true, reason: null });
    expect(await pressSend(page)).toEqual({ ok: true, pressed: true });
    expect(site.sends).toEqual(['https://www.instagram.com/reel/FRESH12345/']);
  });

  it("finds a field with no name and no hint as the window's only text box, and its only submit-type button", async () => {
    await fresh(`/c/campaigns/${ID}`, 'plain');
    expect(await openSubmitWindow(page)).toEqual({ ok: true });
    const old = await pasteLinkNoting(page, 'https://www.instagram.com/reel/OLD1234567/');
    if (!old.ok) throw new Error(old.reason);
    expect(old.way).toBe("the window's only text box");
    expect(await tickAgreement(page)).toEqual({ ok: true });
    expect(await readSubmitWindow(page, { before: old.before })).toMatchObject({ sendEnabled: false, reason: 'Posted yesterday. Clips can be submitted for 30 minutes after posting.' });
    expect(await pressSend(page)).toMatchObject({ ok: false, pressed: false });

    await openPage(page, `${base}/c/campaigns/${ID}`);
    expect(await openSubmitWindow(page)).toEqual({ ok: true });
    expect(await pasteLink(page, 'https://www.instagram.com/reel/FRESH12345/')).toEqual({ ok: true });
    expect(await tickAgreement(page)).toEqual({ ok: true });
    expect(await pressSend(page)).toEqual({ ok: true, pressed: true });
    expect(site.sends).toEqual(['https://www.instagram.com/reel/FRESH12345/']);
  });

  it('says what a window with no link field showed, and presses nothing', async () => {
    await fresh(`/c/campaigns/${ID}`, 'broken');
    expect(await openSubmitWindow(page)).toMatchObject({ ok: false, reason: expect.stringContaining('Something went wrong') });
    expect(await pasteLink(page, 'https://www.instagram.com/reel/FRESH12345/')).toMatchObject({ ok: false });
    expect(await pressSend(page)).toMatchObject({ ok: false, pressed: false });
    expect(site.sends).toEqual([]);
  });

  it('waits for a send button the site makes pressable a few seconds after the box is ticked', async () => {
    await fresh(`/c/campaigns/${ID}`, 'slow');
    expect(await openSubmitWindow(page)).toEqual({ ok: true });
    const pasted = await pasteLinkNoting(page, 'https://www.instagram.com/reel/FRESH12345/');
    if (!pasted.ok) throw new Error(pasted.reason);
    expect(await tickAgreement(page)).toEqual({ ok: true });
    expect((await readSubmitWindow(page, { before: pasted.before })).sendEnabled).toBe(false);
    expect((await waitForSendEnabled(page, { before: pasted.before, limitMs: 10_000 })).sendEnabled).toBe(true);
    expect(site.sends).toEqual([]);
  });
});

describe('why a click failed (clickWhy)', () => {
  it("keeps Playwright's first line and the call-log line that says what was in the way, on one line", () => {
    const err = new Error(
      'locator.click: Timeout 10000ms exceeded.\nCall log:\n  - waiting for getByRole(\'button\', { name: \'Submit clip\' })\n  - locator resolved to <button id="open" disabled>Submit clip</button>\n  - attempting click action\n    - waiting for element to be visible, enabled and stable\n    - element is not enabled\n  - retrying click action',
    );
    expect(clickWhy(err)).toBe('locator.click: Timeout 10000ms exceeded. element is not enabled');
    expect(clickWhy(new Error('locator.click: Timeout 10000ms exceeded.\nCall log:\n  - <div class="notice">Before you submit</div> intercepts pointer events'))).toBe(
      'locator.click: Timeout 10000ms exceeded. <div class="notice">Before you submit</div> intercepts pointer events',
    );
    expect(clickWhy(new Error('Target page, context or browser has been closed'))).toBe('Target page, context or browser has been closed');
    expect(clickWhy('x'.repeat(500))).toHaveLength(300);
  });

  it('reads only the call log: a first line that matches is not repeated, and Chrome output after "Browser logs:" never shows', () => {
    expect(clickWhy(new Error('element is not enabled'))).toBe('element is not enabled');
    expect(clickWhy('locator.click: Target crashed\r\nCall log:\r\n  - attempting click action\r\nBrowser logs:\r\n/home/u000/cloudy-data/browser/chromium: element detached')).toBe('locator.click: Target crashed');
    expect(clickWhy('locator.click: Timeout 10000ms exceeded.\nCall log:\n  - element is not stable\nBrowser logs:\n[pid=1] disabled GPU in /home/u000')).toBe('locator.click: Timeout 10000ms exceeded. element is not stable');
  });
});
