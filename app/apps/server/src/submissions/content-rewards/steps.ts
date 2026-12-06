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
 *
 * Each part of the submit window can be found in more than one way (ADR 0016: on 2026-11-27 the
 * site showed a second kind of window, whose link field had no "Paste a link" hint). The way of
 * 2026-11-26 is always tried first, exactly as before; the other ways are tried only when it finds
 * nothing, look only inside the window (never at the page behind it), and take a part only when
 * exactly one matches.
 */
import type { Browser, BrowserContext, Locator, Page } from 'playwright-core';
import { looksLikeBotCheck } from '../../cli/browser-check';
import { looksSignedOut, postFromLink, reasonFromWindowText, SUBMISSIONS_URL, submissionIdFromName, windowLines, wordsAddedSince, WORDS } from './site';

export type { Browser, BrowserContext, Locator, Page };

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

/** The submit window's link field as the window of 2026-11-26 shows it: its "Paste a link" hint. */
export function linkField(page: Page): Locator {
  return page.getByPlaceholder(WORDS.pasteLink);
}

/** The windows the page shows: dialogs, as the site marks them. */
function dialogs(page: Page): Locator {
  return page.getByRole('dialog').or(page.getByRole('alertdialog'));
}

/** True when a window is a submit window by its other parts: the agreement sentence or box, or a "Submit clip" button shows in it. */
async function looksLikeSubmitWindow(dialog: Locator): Promise<boolean> {
  if ((await visible(dialog.getByText(WORDS.agreement))).length > 0) return true;
  if ((await visible(dialog.getByRole('checkbox', { name: WORDS.agreement }))).length > 0) return true;
  return (await visible(dialog.getByRole('button', { name: WORDS.submitClip }))).length > 0;
}

/** How the link field was found (ADR 0016), in the order the ways are tried. */
export const LINK_FIELD_WAYS = ['its "Paste a link" hint', 'its name', 'a hint that is a link', "the window's only text box"] as const;
export type LinkFieldWay = (typeof LINK_FIELD_WAYS)[number];

/** Ways 2 and 3 inside one window: the one text box named like "Clip link", or else the one whose hint is a link. */
async function linkFieldIn(dialog: Locator): Promise<{ field: Locator; way: LinkFieldWay } | null> {
  const named = await visible(dialog.getByRole('textbox', { name: WORDS.linkFieldName }));
  if (named.length === 1 && named[0]) return { field: named[0], way: LINK_FIELD_WAYS[1] };
  const hinted = await visible(dialog.getByPlaceholder(WORDS.linkHint));
  if (hinted.length === 1 && hinted[0]) return { field: hinted[0], way: LINK_FIELD_WAYS[2] };
  return null;
}

/**
 * The submit window's link field, found in one of four ways, in this order (ADR 0016):
 *  1. its hint "Paste a link", anywhere on the page (the window of 2026-11-26; as before);
 *  2. inside a window: the one text box named like "Clip link" or "Video URL";
 *  3. inside a window: the one text box whose hint is itself a link ("https://www.tiktok.com/...",
 *     the window of 2026-11-27);
 *  4. the only text box of a window that shows the agreement sentence or a "Submit clip" button.
 * Null when no way finds one.
 */
export async function findLinkField(page: Page): Promise<{ field: Locator; way: LinkFieldWay } | null> {
  const first = (await visible(linkField(page)))[0];
  if (first) return { field: first, way: LINK_FIELD_WAYS[0] };
  const windows = (await visible(dialogs(page))).reverse(); // the topmost first
  for (const w of windows) {
    const found = await linkFieldIn(w);
    if (found) return found;
  }
  for (const w of windows) {
    if (!(await looksLikeSubmitWindow(w))) continue;
    const boxes = await visible(w.getByRole('textbox'));
    if (boxes.length === 1 && boxes[0]) return { field: boxes[0], way: LINK_FIELD_WAYS[3] };
  }
  return null;
}

/** Looks for the link field every quarter second for up to `limitMs`. */
async function waitForLinkField(page: Page, limitMs: number): Promise<{ field: Locator; way: LinkFieldWay } | null> {
  const until = Date.now() + limitMs;
  for (;;) {
    const found = await findLinkField(page);
    if (found || Date.now() >= until) return found;
    await page.waitForTimeout(250);
  }
}

/**
 * True while a submit window is open: its "Paste a link" field shows (as before), or a window shows
 * the agreement sentence or box or a "Submit clip" button (ADR 0016).
 */
export async function submitWindowOpen(page: Page): Promise<boolean> {
  if ((await visible(linkField(page))).length > 0) return true;
  for (const w of await visible(dialogs(page))) if (await looksLikeSubmitWindow(w)) return true;
  return false;
}

/** Controls that say "Submit clip": a button, or a link made to look like one. */
function submitClipControls(scope: Page | Locator): Locator {
  return scope.getByRole('button', { name: WORDS.submitClip }).or(scope.getByRole('link', { name: WORDS.submitClip }));
}

/**
 * The open submit window: the dialog holding the "Paste a link" field (as before); else the
 * topmost dialog holding a link field found another way, the agreement or a "Submit clip" button
 * (ADR 0016); else the whole page, when the site marks no dialog.
 */
export async function submitWindow(page: Page): Promise<{ scope: Locator; isDialog: boolean }> {
  const holding = dialogs(page).filter({ has: linkField(page) });
  if ((await holding.count()) > 0) return { scope: holding.last(), isDialog: true };
  for (const w of (await visible(dialogs(page))).reverse()) {
    if ((await linkFieldIn(w)) || (await looksLikeSubmitWindow(w))) return { scope: w, isDialog: true };
  }
  return { scope: page.locator('body'), isDialog: false };
}

/**
 * Why a click failed, in one line: Playwright's first line, and the last line of its call log that
 * says what stood in the way ("element is not enabled", "... intercepts pointer events"). Only the
 * call log is read: a crash adds Chrome's own output after "Browser logs:", which may name the
 * server's folders.
 */
export function clickWhy(err: unknown): string {
  const lines = (err instanceof Error ? err.message : String(err)).split(/\r?\n/);
  const first = (lines[0] ?? '').trim() || 'the click failed';
  const from = lines.findIndex((l) => /^\s*Call log:/i.test(l));
  const until = lines.findIndex((l) => /^\s*Browser logs:/i.test(l));
  const log = from < 0 ? [] : lines.slice(from + 1, until > from ? until : undefined);
  const why = log
    .map((l) => l.replace(/^\s*-\s*/, '').trim())
    .reverse()
    .find((l) => /not enabled|disabled|intercepts pointer events|not visible|not stable|detached/i.test(l));
  return (why ? `${first} ${why}` : first).replace(/\s+/g, ' ').slice(0, 300);
}

/** The words of the topmost window, for a message. */
async function openWindowWords(page: Page): Promise<string> {
  const top = (await visible(dialogs(page))).pop();
  if (!top) return '';
  return (await top.innerText({ timeout: 5_000 }).catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * The campaign page's control that opens the submit window: exactly one control that says "Submit
 * clip" (as before); only when none does, exactly one named like "Submit a clip" or "Submit
 * content" (ADR 0016).
 */
async function pageSubmitControl(page: Page): Promise<{ ok: true; control: Locator } | { ok: false; reason: string }> {
  const shown = await visible(submitClipControls(page));
  if (shown.length === 1 && shown[0]) return { ok: true, control: shown[0] };
  if (shown.length === 0) {
    const other = await visible(page.getByRole('button', { name: WORDS.submitClipOther }).or(page.getByRole('link', { name: WORDS.submitClipOther })));
    if (other.length === 1 && other[0]) return { ok: true, control: other[0] };
  }
  return { ok: false, reason: `expected exactly one "Submit clip" button on the campaign page, found ${shown.length}` };
}

/**
 * Opens the submit window with the campaign page's "Submit clip" button. Refuses while a submit
 * window is open, and unless exactly one "Submit clip" control shows: the window's own button,
 * which sends the clip, has the same words. Then waits up to 15 s for the window's link field,
 * found in any of its four ways (findLinkField).
 */
export async function openSubmitWindow(page: Page): Promise<StepResult> {
  if (await submitWindowOpen(page)) return { ok: false, reason: 'a submit window is already open, so its own "Submit clip" button could be the one pressed; not pressing anything' };
  const opener = await pageSubmitControl(page);
  if (!opener.ok) return opener;
  // This button only opens the window, so a click that fails is a page Cloudy does not
  // recognise (tried again, with a screenshot), never a try that broke off.
  try {
    await opener.control.click({ timeout: 10_000 });
  } catch (err) {
    // Chrome or the page died: a try that broke off, not a page Cloudy does not recognise.
    if (page.isClosed()) throw err;
    return { ok: false, reason: `the campaign page's "Submit clip" button could not be pressed (${clickWhy(err)})` };
  }
  if (!(await waitForLinkField(page, 15_000))) {
    const said = await openWindowWords(page);
    return {
      ok: false,
      reason: `the submit window did not show a link field within 15 s (Cloudy looks for its "Paste a link" hint, a box named like "Clip link", a hint that is a link, and the window's only text box)${said ? `; the window said: "${said}"` : ''}`,
    };
  }
  await settle(page, 8_000);
  return { ok: true };
}

/** True when the field holds the link, or at least its post id; true too when that cannot be read. */
async function holdsLink(field: Locator, link: string): Promise<boolean> {
  let value: string;
  try {
    value = await field.inputValue({ timeout: 2_000 });
  } catch {
    return true;
  }
  const id = postFromLink(link)?.id;
  return value.includes(link.trim()) || (id !== undefined && value.includes(id));
}

export type PasteResult =
  /** `before`: the window's lines before the link went in. `way`: how the link field was found. */
  | { ok: true; before: string[]; way: LinkFieldWay }
  | { ok: false; reason: string };

/** Types a post's link into the submit window's field (Enter is never pressed) and waits while the window checks it. */
export async function pasteLink(page: Page, link: string): Promise<StepResult> {
  const pasted = await pasteLinkNoting(page, link);
  return pasted.ok ? { ok: true } : pasted;
}

/**
 * pasteLink, noting the window's lines from before the link went in (`before`), so the site's
 * answer can be told from what the window shows anyway, and how the field was found (ADR 0016).
 * When the field does not hold the link once it is filled in, the link is typed key by key, once
 * (still no Enter).
 */
export async function pasteLinkNoting(page: Page, link: string): Promise<PasteResult> {
  const found = await findLinkField(page);
  if (!found) return { ok: false, reason: 'the link field is not showing' };
  const { scope } = await submitWindow(page);
  const before = windowLines(await scope.innerText({ timeout: 10_000 }).catch(() => ''));
  await found.field.fill(link, { timeout: 10_000 });
  if (!(await holdsLink(found.field, link))) {
    await found.field.fill('', { timeout: 5_000 }).catch(() => undefined);
    await found.field.pressSequentially(link, { delay: 20, timeout: 30_000 });
  }
  await settle(page, 10_000);
  await page.waitForTimeout(2_000);
  return { ok: true, before, way: found.way };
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
  /**
   * What the window shows that it did not show before the link was pasted, anywhere in it (its
   * checks and agreement left out): null when nothing, or when the lines from before were not given.
   */
  added: string | null;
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

/**
 * The window's own send button when nothing in it says "Submit clip" (ADR 0016): exactly one button
 * named like "Submit" or "Submit link", or else the window's only submit-type button. Null when
 * neither way finds exactly one: Cloudy never guesses between several. Never pressed here.
 */
export async function otherSendButton(scope: Locator): Promise<Locator | null> {
  const named = await visible(scope.getByRole('button', { name: WORDS.sendOther }));
  if (named.length === 1 && named[0]) return named[0];
  if (named.length > 1) return null;
  const typed = await visible(scope.locator('button[type="submit"], input[type="submit"]'));
  return typed.length === 1 && typed[0] ? typed[0] : null;
}

/**
 * The window's own send control: exactly one control in it that says "Submit clip" (as before);
 * only when none does, the button found another way (otherSendButton). Never pressed here.
 */
async function sendControl(scope: Locator): Promise<Locator | null> {
  const exact = submitClipControls(scope);
  const n = await exact.count();
  if (n === 1) return exact.first();
  if (n > 1) return null;
  return otherSendButton(scope);
}

/**
 * Reads the open submit window. Presses nothing. `before`: the window's lines before the link was
 * pasted (pasteLink), so that what it showed anyway is never taken for its reason.
 */
export async function readSubmitWindow(page: Page, opts: { before?: readonly string[] } = {}): Promise<SubmitWindowState> {
  const { scope, isDialog } = await submitWindow(page);
  const text = (await scope.innerText({ timeout: 10_000 }).catch(() => '')).slice(0, 4000);
  const box = await agreementBox(scope, isDialog);
  const agreementTicked = box ? await box.isChecked().catch(() => null) : null;
  let sendEnabled: boolean | null = null;
  if (isDialog) {
    const send = await sendControl(scope);
    if (send) sendEnabled = await send.isEnabled().catch(() => null);
  }
  const outline = await scope.ariaSnapshot({ timeout: 10_000 }).catch((err: unknown) => `(no outline: ${message(err)})`);
  return {
    isDialog,
    text,
    checks: CHECKS.map(([name, re]) => ({ name, shown: re.test(text) })),
    reason: reasonFromWindowText(text, opts.before),
    added: opts.before ? wordsAddedSince(text, opts.before) : null,
    agreementTicked,
    sendEnabled,
    outline,
  };
}

/**
 * Reads the window again once a second, for up to `limitMs`, until its send button can be pressed:
 * the site may still be checking the link (ADR 0016). Presses nothing. Returns the last reading.
 */
export async function waitForSendEnabled(page: Page, opts: { before?: readonly string[]; limitMs: number }): Promise<SubmitWindowState> {
  const until = Date.now() + opts.limitMs;
  let state = await readSubmitWindow(page, { before: opts.before });
  while (state.sendEnabled !== true && Date.now() < until) {
    await page.waitForTimeout(1_000);
    state = await readSubmitWindow(page, { before: opts.before });
  }
  return state;
}

/**
 * The agreement box: the checkbox named by the agreement sentence, or the only checkbox of a
 * dialog; else, in a dialog, the one checkbox named with the agreement's other words
 * ("requirements", "I agree", "terms"; ADR 0016).
 */
async function agreementBox(scope: Locator, isDialog: boolean): Promise<Locator | null> {
  const named = scope.getByRole('checkbox', { name: WORDS.agreement });
  if ((await named.count()) > 0) return named.first();
  if (!isDialog) return null;
  const boxes = scope.getByRole('checkbox');
  if ((await boxes.count()) === 1) return boxes.first();
  const other = await visible(scope.getByRole('checkbox', { name: WORDS.agreementOther }));
  return other.length === 1 && other[0] ? other[0] : null;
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
  /** Links to Instagram, YouTube, TikTok or Facebook posts anywhere in the page (in attributes or words), each once. */
  postLinks: string[];
  /** For each post id asked about: where the page holds it (`tag[attribute]` or `text`), if anywhere. */
  found: { id: string; where: string[] }[];
}

const TRACE_SCRIPT = (ids: readonly string[]) => `((ids) => {
  const re = /(?:https?:\\/\\/)?(?:www\\.|m\\.|web\\.)?(?:instagram\\.com|youtube\\.com|youtu\\.be|tiktok\\.com|facebook\\.com|fb\\.watch)\\/[^\\s"'<>)]+/gi;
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
  try {
    // The id is a nice-to-have: a post on the Submissions page is in, whether or not its details open.
    await details.click({ timeout: 10_000 });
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
