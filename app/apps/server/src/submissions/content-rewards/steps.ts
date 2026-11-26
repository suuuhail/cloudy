/**
 * Steps on Content Rewards' pages, with Playwright. Used now by `cloudy-push cr-map` on the PC
 * (docs/content-rewards-plan.md, step 3) and later by Cloudy's own submit job (step 5).
 *
 * THIS FILE HAS NO STEP THAT SENDS A CLIP. Its one press of a "Submit clip" button is the campaign
 * page's, which only opens the submit window, and only while it is the only such button and no
 * submit window is open: inside the window, the button that sends the clip has the same words.
 * The window is closed with the Escape key or a button that only says "Close". Enter is never
 * pressed.
 *
 * Chrome shows itself as what it is: nothing here hides that a program drives it. A bot check or a
 * sign-in page is reported, never answered.
 */
import type { Browser, BrowserContext, Locator, Page } from 'playwright-core';
import { looksLikeBotCheck } from '../../cli/browser-check';
import { looksSignedOut, reasonFromWindowText, SUBMISSIONS_URL, submissionIdFromName, WORDS } from './site';

export type { Browser, BrowserContext, Page };

/** What a browser context takes as a saved session: the site's cookies and stored data. */
export type SessionState = Exclude<NonNullable<NonNullable<Parameters<Browser['newContext']>[0]>['storageState']>, string>;

/** A page may take this long to load: contentrewards.com's home page took 19.3 s on the server (hosting-facts Q11). */
export const PAGE_LIMIT_MS = 60_000;

export type StepResult = { ok: true } | { ok: false; reason: string };

function message(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '';
}

/** Starts a Chrome installed on this computer (Chrome, Edge or Brave), with a fresh profile of its own. */
export async function launchInstalledChrome(path: string, opts: { headless: boolean; timeoutMs?: number }): Promise<Browser> {
  const { chromium } = await import('playwright-core');
  return chromium.launch({ executablePath: path, headless: opts.headless, timeout: opts.timeoutMs ?? PAGE_LIMIT_MS });
}

/** Closes Chrome, and gives up waiting after `limitMs` (on the server, closing once hung for over 20 s). */
export async function closeBrowser(browser: Browser, limitMs = 10_000): Promise<void> {
  await Promise.race([browser.close().catch(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, limitMs).unref())]);
}

/**
 * Never loads pictures, video or sound: they cost memory and CPU (plan §4), and no step reads them.
 * Everything else falls through to any other route of the context (tests answer with a stand-in).
 */
export async function skipHeavyContent(context: BrowserContext): Promise<void> {
  await context.route('**/*', async (route) => {
    const kind = route.request().resourceType();
    if (kind === 'image' || kind === 'media') await route.abort('blockedbyclient');
    else await route.fallback();
  });
}

export interface PageLook {
  url: string;
  title: string;
  /** The page's first words, as a person reads them. */
  text: string;
  /** The page asks to sign in instead of showing the account. */
  signedOut: boolean;
  /** The page is a bot check ("verify you are human", a captcha). */
  botCheck: boolean;
}

const LOOK_SCRIPT = `(() => ({
  text: document.body ? document.body.innerText.slice(0, 4000) : '',
  password: !!document.querySelector('input[type=password]'),
  email: !!document.querySelector('input[type=email], input[autocomplete=email], input[autocomplete=username], input[name*=email i]'),
}))()`;

function field(raw: unknown, name: string): unknown {
  return typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)[name] : undefined;
}

/** What the page shows now: its address, title, first words, and whether it is a sign-in page or a bot check. */
export async function lookAt(page: Page): Promise<PageLook> {
  const raw: unknown = await page.evaluate(LOOK_SCRIPT).catch(() => null);
  const text = typeof field(raw, 'text') === 'string' ? (field(raw, 'text') as string) : '';
  const title = (await page.title().catch(() => '')).slice(0, 200);
  const url = page.url();
  return {
    url,
    title,
    text,
    signedOut: looksSignedOut(url, { password: field(raw, 'password') === true, email: field(raw, 'email') === true }, text),
    botCheck: looksLikeBotCheck(title, text, page.frames().map((f) => f.url())),
  };
}

/** Waits until the page has stopped fetching for a moment (at most `maxMs`): the site fills its pages in after they load. */
export async function settle(page: Page, maxMs = 15_000): Promise<void> {
  await page.waitForLoadState('networkidle', { timeout: maxMs }).catch(() => undefined);
  await page.waitForTimeout(1_000);
}

/** Opens an address and waits for the page to fill in. */
export async function openPage(page: Page, url: string): Promise<PageLook> {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: PAGE_LIMIT_MS });
  await settle(page);
  return lookAt(page);
}

async function visible(l: Locator): Promise<Locator[]> {
  const out: Locator[] = [];
  for (const one of await l.all()) if (await one.isVisible().catch(() => false)) out.push(one);
  return out;
}

/** The submit window's link field. */
export function linkField(page: Page): Locator {
  return page.getByPlaceholder(WORDS.pasteLink);
}

/** True while a submit window is open (its link field shows). */
export async function submitWindowOpen(page: Page): Promise<boolean> {
  return (await visible(linkField(page))).length > 0;
}

/** Controls that say "Submit clip": a button, or a link made to look like one. */
function submitClipControls(scope: Page | Locator): Locator {
  return scope.getByRole('button', { name: WORDS.submitClip }).or(scope.getByRole('link', { name: WORDS.submitClip }));
}

/** The open submit window: the dialog holding the link field, or the whole page when the site marks no dialog. */
export async function submitWindow(page: Page): Promise<{ scope: Locator; isDialog: boolean }> {
  const dialogs = page.getByRole('dialog').or(page.getByRole('alertdialog')).filter({ has: linkField(page) });
  if ((await dialogs.count()) > 0) return { scope: dialogs.last(), isDialog: true };
  return { scope: page.locator('body'), isDialog: false };
}

/**
 * Opens the submit window with the campaign page's "Submit clip" button. Refuses while a submit
 * window is open, and unless exactly one "Submit clip" control shows: the window's own button,
 * which sends the clip, has the same words.
 */
export async function openSubmitWindow(page: Page): Promise<StepResult> {
  if (await submitWindowOpen(page)) return { ok: false, reason: 'a submit window is already open, so its own "Submit clip" button could be the one pressed; not pressing anything' };
  const shown = await visible(submitClipControls(page));
  const only = shown[0];
  if (shown.length !== 1 || !only) return { ok: false, reason: `expected exactly one "Submit clip" button on the campaign page, found ${shown.length}` };
  await only.click({ timeout: 10_000 });
  try {
    await linkField(page).first().waitFor({ state: 'visible', timeout: 15_000 });
  } catch {
    return { ok: false, reason: 'the submit window did not show its "Paste a link" field within 15 s' };
  }
  await settle(page, 8_000);
  return { ok: true };
}

/** Types a post's link into the submit window's field (Enter is never pressed) and waits while the window checks it. */
export async function pasteLink(page: Page, link: string): Promise<StepResult> {
  const fieldShown = (await visible(linkField(page)))[0];
  if (!fieldShown) return { ok: false, reason: 'the "Paste a link" field is not showing' };
  await fieldShown.fill(link, { timeout: 10_000 });
  await settle(page, 10_000);
  await page.waitForTimeout(2_000);
  return { ok: true };
}

export type CheckName = 'linked' | 'notSubmitted' | 'recent';

export interface SubmitWindowState {
  /** Whether the site marks the window as a dialog. */
  isDialog: boolean;
  /** The window's words, as a person reads them. */
  text: string;
  /** Which of the three checks of a pasted link show their words. */
  checks: { name: CheckName; shown: boolean }[];
  /** The window's red reason why a pasted link cannot go in; null when it shows none. */
  reason: string | null;
  /** The agreement box: ticked or not; null when none was found. */
  agreementTicked: boolean | null;
  /** Whether the window's own "Submit clip" button can be pressed (it is never pressed here); null when not exactly one was found in the window. */
  sendEnabled: boolean | null;
  /** The window's accessibility outline (YAML): the structure a screen reader gets. */
  outline: string;
}

const CHECKS: readonly (readonly [CheckName, RegExp])[] = [
  ['linked', WORDS.checkLinked],
  ['notSubmitted', WORDS.checkNotSubmitted],
  ['recent', WORDS.checkRecent],
];

/** Reads the open submit window. Presses nothing. */
export async function readSubmitWindow(page: Page): Promise<SubmitWindowState> {
  const { scope, isDialog } = await submitWindow(page);
  const text = (await scope.innerText({ timeout: 10_000 }).catch(() => '')).slice(0, 4000);
  const box = await agreementBox(scope, isDialog);
  const agreementTicked = box ? await box.isChecked().catch(() => null) : null;
  let sendEnabled: boolean | null = null;
  if (isDialog) {
    const send = submitClipControls(scope);
    if ((await send.count()) === 1) sendEnabled = await send.first().isEnabled().catch(() => null);
  }
  const outline = await scope.ariaSnapshot({ timeout: 10_000 }).catch((err: unknown) => `(no outline: ${message(err)})`);
  return { isDialog, text, checks: CHECKS.map(([name, re]) => ({ name, shown: re.test(text) })), reason: reasonFromWindowText(text), agreementTicked, sendEnabled, outline };
}

/** The agreement box: the checkbox named by the agreement sentence, or the only checkbox of a dialog. */
async function agreementBox(scope: Locator, isDialog: boolean): Promise<Locator | null> {
  const named = scope.getByRole('checkbox', { name: WORDS.agreement });
  if ((await named.count()) > 0) return named.first();
  if (!isDialog) return null;
  const boxes = scope.getByRole('checkbox');
  return (await boxes.count()) === 1 ? boxes.first() : null;
}

/** Ticks the agreement box (or clicks its sentence). Presses nothing else. */
export async function tickAgreement(page: Page): Promise<StepResult> {
  const { scope, isDialog } = await submitWindow(page);
  const box = await agreementBox(scope, isDialog);
  if (box && (await box.isChecked().catch(() => false))) return { ok: true };
  if (box) await box.check({ timeout: 5_000 }).catch(() => undefined);
  if (!box || !(await box.isChecked().catch(() => false))) {
    const sentence = scope.getByText(WORDS.agreement).first();
    if ((await sentence.count()) === 0) return { ok: false, reason: 'no agreement box and no agreement sentence in the submit window' };
    await sentence.click({ timeout: 5_000 });
  }
  await page.waitForTimeout(500);
  const after = await agreementBox(scope, isDialog);
  if (!after) return { ok: true };
  return (await after.isChecked().catch(() => false)) ? { ok: true } : { ok: false, reason: 'the agreement box did not tick' };
}

async function waitClosed(page: Page, limitMs: number): Promise<boolean> {
  const until = Date.now() + limitMs;
  while (Date.now() < until) {
    if (!(await submitWindowOpen(page))) return true;
    await page.waitForTimeout(250);
  }
  return !(await submitWindowOpen(page));
}

/** Closes the submit window with the Escape key, or else a button that only says "Close". */
export async function closeSubmitWindow(page: Page): Promise<StepResult & { how?: string }> {
  if (!(await submitWindowOpen(page))) return { ok: true, how: 'it was not open' };
  await page.keyboard.press('Escape');
  if (await waitClosed(page, 5_000)) return { ok: true, how: 'the Escape key' };
  const { scope } = await submitWindow(page);
  const close = (await visible(scope.getByRole('button', { name: WORDS.close })))[0];
  if (close) {
    await close.click({ timeout: 5_000 }).catch(() => undefined);
    if (await waitClosed(page, 5_000)) return { ok: true, how: 'its "Close" button' };
  }
  return { ok: false, reason: 'the submit window stayed open after the Escape key' + (close ? ' and its "Close" button' : '') };
}

/** Opens the window's list of the account's posts it will not take ("N posts can't be submitted"). */
export async function openCantSubmitList(page: Page): Promise<StepResult> {
  const { scope } = await submitWindow(page);
  const opener = (await visible(scope.getByText(WORDS.cantSubmit)))[0];
  if (!opener) return { ok: false, reason: 'no "posts can\'t be submitted" line in the submit window' };
  await opener.click({ timeout: 5_000 });
  await settle(page, 8_000);
  return { ok: true };
}

/** The topmost window the page shows (a dialog, menu or list), or the whole page: for reading what a click opened. */
export async function topmost(page: Page): Promise<Locator> {
  const layers = page.getByRole('dialog').or(page.getByRole('alertdialog')).or(page.getByRole('menu')).or(page.getByRole('listbox'));
  const shown = await visible(layers);
  return shown[shown.length - 1] ?? page.locator('body');
}

export interface PostTraces {
  /** Links to Instagram, YouTube or TikTok posts anywhere in the page (in attributes or words), each once. */
  postLinks: string[];
  /** For each post id asked about: where the page holds it (`tag[attribute]` or `text`), if anywhere. */
  found: { id: string; where: string[] }[];
}

const TRACE_SCRIPT = (ids: readonly string[]) => `((ids) => {
  const re = /(?:https?:\\/\\/)?(?:www\\.|m\\.)?(?:instagram\\.com|youtube\\.com|youtu\\.be|tiktok\\.com)\\/[^\\s"'<>)]+/gi;
  const links = new Set();
  const found = ids.map(() => new Set());
  for (const el of document.querySelectorAll('*')) {
    for (const a of el.attributes) {
      const v = a.value;
      if (!v) continue;
      for (const m of v.matchAll(re)) links.add(m[0]);
      ids.forEach((id, i) => { if (v.includes(id)) found[i].add(el.tagName.toLowerCase() + '[' + a.name + ']'); });
    }
  }
  const text = document.body ? document.body.innerText : '';
  for (const m of text.matchAll(re)) links.add(m[0]);
  ids.forEach((id, i) => { if (text.includes(id)) found[i].add('text'); });
  return { postLinks: [...links].slice(0, 300), found: ids.map((id, i) => ({ id, where: [...found[i]].slice(0, 20) })) };
})(${JSON.stringify(ids)})`;

/** Where the page holds links to posts, and the given post ids. Reads only. */
export async function postTraces(page: Page, ids: readonly string[]): Promise<PostTraces> {
  const raw: unknown = await page.evaluate(TRACE_SCRIPT(ids)).catch(() => null);
  const links = field(raw, 'postLinks');
  const found = field(raw, 'found');
  return {
    postLinks: Array.isArray(links) ? links.filter((l): l is string => typeof l === 'string') : [],
    found: Array.isArray(found)
      ? found.flatMap((f) => {
          const id = field(f, 'id');
          const where = field(f, 'where');
          return typeof id === 'string' && Array.isArray(where) ? [{ id, where: where.filter((w): w is string => typeof w === 'string') }] : [];
        })
      : ids.map((id) => ({ id, where: [] })),
  };
}

/** The "View details" controls of the Submissions page, roughly one per submission shown. */
export function viewDetailsControls(page: Page): Locator {
  return page.getByRole('button', { name: WORDS.viewDetails }).or(page.getByRole('link', { name: WORDS.viewDetails }));
}

/** Opens the first submission's details. */
export async function openFirstSubmissionDetails(page: Page): Promise<StepResult> {
  const first = (await visible(viewDetailsControls(page)))[0];
  if (!first) return { ok: false, reason: 'no "View details" on the Submissions page' };
  await first.click({ timeout: 10_000 });
  await settle(page, 8_000);
  return { ok: true };
}

/** Opens the Submissions page's campaign filter ("All campaigns"). */
export async function openCampaignFilter(page: Page): Promise<StepResult> {
  const opener = (await visible(page.getByRole('button', { name: WORDS.allCampaigns }).or(page.getByRole('combobox', { name: WORDS.allCampaigns }))))[0] ?? (await visible(page.getByText(WORDS.allCampaigns)))[0];
  if (!opener) return { ok: false, reason: 'no "All campaigns" filter on the Submissions page' };
  await opener.click({ timeout: 5_000 });
  await settle(page, 5_000);
  return { ok: true };
}

/** A post's id inside a CSS attribute selector: only the characters a post id is made of. */
function safeId(postId: string): string {
  if (!/^[A-Za-z0-9_-]{5,64}$/.test(postId)) throw new Error('not a post id');
  return postId;
}

export interface SubmissionsLook {
  look: PageLook;
  /** "View details" controls: about one per submission shown. */
  cards: number;
  /** A link on the page holds the post's id: the post is submitted (the owner's own test). */
  found: boolean;
}

/** Opens the Submissions page and looks for a link to the post. Reads only. */
export async function findPostOnSubmissions(page: Page, postId: string): Promise<SubmissionsLook> {
  const look = await openPage(page, SUBMISSIONS_URL);
  if (look.signedOut || look.botCheck) return { look, cards: 0, found: false };
  await viewDetailsControls(page).first().waitFor({ state: 'visible', timeout: 20_000 }).catch(() => undefined);
  const cards = await viewDetailsControls(page).count();
  const found = (await page.locator(`a[href*="${safeId(postId)}"]`).count()) > 0;
  return { look, cards, found };
}

/**
 * The site's own id of the post's submission: opens the details of the card that links to the
 * post ("View details", then "Payout details") and reads its "Copy Submission ID <id>" button.
 * Closes the details again. Null when it cannot tell. Reads only.
 */
export async function siteSubmissionIdFor(page: Page, postId: string): Promise<string | null> {
  const link = page.locator(`a[href*="${safeId(postId)}"]`).first();
  if ((await link.count()) === 0) return null;
  const card = link.locator('xpath=ancestor::*[.//button[normalize-space()="View details"]][1]');
  const details = card.getByRole('button', { name: WORDS.viewDetails }).first();
  if ((await details.count()) === 0) return null;
  await details.click({ timeout: 10_000 });
  try {
    const sheet = page.getByRole('dialog', { name: WORDS.payoutDetails }).first();
    await sheet.waitFor({ state: 'visible', timeout: 10_000 });
    const outline = await sheet.ariaSnapshot({ timeout: 10_000 });
    return submissionIdFromName(outline);
  } catch {
    return null;
  } finally {
    await page.keyboard.press('Escape').catch(() => undefined);
  }
}
