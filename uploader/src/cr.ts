/**
 * Content Rewards from the PC (docs/content-rewards-plan.md, step 3). NEITHER COMMAND SENDS A CLIP.
 *
 * - `cr-session`: opens Content Rewards in a Chrome window with a fresh profile of its own (never
 *   your everyday browser). You sign in yourself, in that window: cloudy-push never sees or keeps
 *   your password. The session the site gives (its cookies and stored data) is kept encrypted for
 *   your Windows account in `%APPDATA%\cloudy-push\cr-session.bin`, and sent to Cloudy (key scope
 *   `submissions`), which keeps it encrypted for its submit job (ADR 0013). `--send` sends the saved one again.
 * - `cr-map <campaign> [post link …]`: with that session, a Chrome without a window opens the
 *   campaign's page, its submit window with old post links pasted (so its checks show), and the
 *   Submissions page, and saves screenshots, page outlines and a report to
 *   `%APPDATA%\cloudy-push\cr-map\<time>\`, for the site map (docs/spec/content-rewards-site.md).
 *
 * Chrome shows itself as what it is; a bot check or a sign-in page stops the map, never answered.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface, type Interface } from 'node:readline/promises';
import {
  CAMPAIGNS_URL,
  SUBMISSIONS_URL,
  WORDS,
  campaignIdFromUrl,
  campaignUrl,
  linkForms,
  postFromLink,
  scrubHtml,
} from '../../app/apps/server/src/submissions/content-rewards/site';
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
  skipHeavyContent,
  submitWindowOpen,
  tickAgreement,
  topmost,
  viewDetailsControls,
  type BrowserContext,
  type Page,
  type PostTraces,
  type StepResult,
  type SubmitWindowState,
} from '../../app/apps/server/src/submissions/content-rewards/steps';
import { CloudyApi, CloudyError } from './api';
import { homeDir, loadConfig, protectFile, readKey, unprotectFile, type Config } from './keystore';
import { loadProfile } from './profile';
import { z } from './zod';

const DAY = 86_400_000;

function message(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '';
}

// ================================================================================================
// which browser
// ================================================================================================

export interface PcBrowser {
  name: string;
  path: string;
}

/** Chromium browsers this PC may have, in the order they are tried: BROWSER_EXECUTABLE_PATH, Chrome, Edge, Brave. */
export function pcBrowserCandidates(env: Readonly<Record<string, string | undefined>>): PcBrowser[] {
  const own = env.BROWSER_EXECUTABLE_PATH?.trim();
  const pf = env.ProgramFiles ?? 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const local = env.LOCALAPPDATA;
  const list: PcBrowser[] = [];
  if (own) list.push({ name: 'the browser in BROWSER_EXECUTABLE_PATH', path: own });
  list.push({ name: 'Chrome', path: join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe') });
  if (local) list.push({ name: 'Chrome', path: join(local, 'Google', 'Chrome', 'Application', 'chrome.exe') });
  list.push({ name: 'Chrome', path: join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe') });
  list.push({ name: 'Edge', path: join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe') });
  list.push({ name: 'Edge', path: join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe') });
  list.push({ name: 'Brave', path: join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') });
  if (local) list.push({ name: 'Brave', path: join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') });
  return list;
}

export function findPcBrowser(env: Readonly<Record<string, string | undefined>>, exists: (path: string) => boolean = existsSync): PcBrowser | null {
  return pcBrowserCandidates(env).find((b) => exists(b.path)) ?? null;
}

function pcBrowserOrThrow(): PcBrowser {
  const pc = findPcBrowser(process.env);
  if (!pc) throw new Error('No Chrome, Edge or Brave found on this PC. Install Chrome, or set BROWSER_EXECUTABLE_PATH to a Chromium browser');
  return pc;
}

// ================================================================================================
// the saved session
// ================================================================================================

export const SESSION_FILE = (): string => join(homeDir(), 'cr-session.bin');

const cookieSchema = z.object({
  name: z.string(),
  value: z.string(),
  domain: z.string(),
  path: z.string(),
  expires: z.number(),
  httpOnly: z.boolean(),
  secure: z.boolean(),
  sameSite: z.enum(['Strict', 'Lax', 'None']),
  partitionKey: z.string().optional(),
});

/** The site's cookies and stored data, as a browser context takes them. */
export const sessionStateSchema = z.object({
  cookies: z.array(cookieSchema),
  origins: z.array(z.object({ origin: z.string(), localStorage: z.array(z.object({ name: z.string(), value: z.string() })) })),
});

export const savedSessionSchema = z.object({
  version: z.literal(1),
  site: z.literal('contentrewards.com'),
  savedAt: z.string(),
  /** The browser it was made in. */
  browser: z.string(),
  /** The country the PC's connection showed when it was made (US with the VPN), null when unchecked. */
  country: z.string().nullable(),
  state: sessionStateSchema,
});
export type SavedSession = z.output<typeof savedSessionSchema>;

export function loadCrSession(): SavedSession {
  if (!existsSync(SESSION_FILE())) throw new Error('No Content Rewards session on this PC yet. Run `cloudy-push cr-session` in your own terminal first');
  let raw: unknown;
  try {
    raw = JSON.parse(unprotectFile(SESSION_FILE()));
  } catch (err) {
    throw new Error(`The saved Content Rewards session is not readable (${message(err)}). Run \`cloudy-push cr-session\` again`);
  }
  const parsed = savedSessionSchema.safeParse(raw);
  if (!parsed.success) throw new Error('The saved Content Rewards session is not readable. Run `cloudy-push cr-session` again');
  return parsed.data;
}

function saveCrSession(s: SavedSession): void {
  protectFile(SESSION_FILE(), JSON.stringify(s));
}

/** A browser context's session, checked and stripped to what a context takes back. */
async function sessionOf(context: BrowserContext): Promise<SavedSession['state']> {
  return sessionStateSchema.parse(await context.storageState());
}

export interface CookieLine {
  domain: string;
  name: string;
  /** The date it ends (UTC), or "when the browser closes". */
  ends: string;
}

/** The session's cookies by name and end date: never their values. */
export function cookieLines(state: SavedSession['state']): CookieLine[] {
  return state.cookies
    .map((c) => ({ domain: c.domain.replace(/^\./, ''), name: c.name, ends: c.expires > 0 ? new Date(c.expires * 1000).toISOString().slice(0, 10) : 'when the browser closes' }))
    .sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name));
}

/** One line per site: how many cookies, and the latest date one of them ends. */
export function sessionSummary(state: SavedSession['state']): string[] {
  const by = new Map<string, { n: number; latest: string | null; browserOnly: boolean }>();
  for (const c of cookieLines(state)) {
    const e = by.get(c.domain) ?? { n: 0, latest: null, browserOnly: false };
    e.n++;
    if (c.ends === 'when the browser closes') e.browserOnly = true;
    else if (e.latest === null || c.ends > e.latest) e.latest = c.ends;
    by.set(c.domain, e);
  }
  const lines = [...by].map(([domain, e]) => `${domain}: ${e.n} cookie${e.n === 1 ? '' : 's'}${e.latest ? `, the longest until ${e.latest}` : ''}${e.browserOnly ? (e.latest ? ', some only until the browser closes' : ', all only until the browser closes') : ''}`);
  for (const o of state.origins) lines.push(`${o.origin}: ${o.localStorage.length} stored item${o.localStorage.length === 1 ? '' : 's'}`);
  return lines;
}

// ================================================================================================
// cr-session
// ================================================================================================

/** The country the PC's connection shows (ipinfo.io), or null when it cannot tell. */
async function connectionCountry(): Promise<string | null> {
  try {
    const res = await fetch('https://ipinfo.io/country', { signal: AbortSignal.timeout(6_000) });
    if (!res.ok) return null;
    const code = (await res.text()).trim().toUpperCase();
    return /^[A-Z]{2}$/.test(code) ? code : null;
  } catch {
    return null;
  }
}

async function ask(rl: Interface, prompt: string): Promise<string> {
  const stop = new AbortController();
  const onInterrupt = () => stop.abort();
  rl.once('SIGINT', onInterrupt);
  try {
    return await rl.question(prompt, { signal: stop.signal });
  } catch {
    throw new Error('Stopped. Nothing was saved');
  } finally {
    rl.off('SIGINT', onInterrupt);
  }
}

/** Opens Submissions in a new tab of the same window: it shows only to someone signed in. */
async function signedInCheck(context: BrowserContext): Promise<StepResult> {
  const page = await context.newPage();
  try {
    const look = await openPage(page, SUBMISSIONS_URL);
    if (look.botCheck) return { ok: false, reason: 'Content Rewards is showing a check that you are human; finish it in the window' };
    if (look.signedOut) return { ok: false, reason: 'Content Rewards still shows its sign-in page' };
    const path = new URL(look.url).pathname;
    if (!path.startsWith('/c/submissions')) return { ok: false, reason: `opening Submissions led to ${path} instead` };
    if (!WORDS.submissionsHeading.test(look.text)) return { ok: false, reason: 'the Submissions page did not show "Your submissions"' };
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: message(err) };
  } finally {
    await page.close().catch(() => undefined);
  }
}

/**
 * Sends the saved session to Cloudy (ADR 0013). Never throws: says what to do instead, since the
 * session stays saved on the PC either way.
 */
async function sendToCloudy(saved: SavedSession): Promise<boolean> {
  let key: string;
  try {
    key = readKey();
  } catch {
    console.log('Not sent to Cloudy: cloudy-push has no key yet. Run `cloudy-push login`, then `cloudy-push cr-session --send`.');
    return false;
  }
  try {
    const { session } = await new CloudyApi(loadConfig().baseUrl, key).putMarketplaceSession(saved.state);
    console.log(`Sent to Cloudy. It keeps the session encrypted${session.endsAt ? ` and reminds you before it ends (${session.endsAt.slice(0, 10)})` : ''}.`);
    return true;
  } catch (err) {
    if (err instanceof CloudyError && err.status === 403) {
      console.log('Not sent to Cloudy: this key may not send it. In Cloudy, Settings → API keys, make a key with Read, Media, Drafts, Schedule, Campaigns and Submissions, run `cloudy-push login` with it, then `cloudy-push cr-session --send`.');
    } else if (err instanceof CloudyError && err.status === 404) {
      console.log('Not sent to Cloudy: it does not take a Content Rewards session yet (upload folder 21 and run migrate first), or your user has no Campaign tools. Then run `cloudy-push cr-session --send`.');
    } else {
      console.log(`Not sent to Cloudy: ${message(err)}. Run \`cloudy-push cr-session --send\` to try again.`);
    }
    return false;
  }
}

export async function cmdCrSession(flags: ReadonlyMap<string, string | true>): Promise<void> {
  if (process.platform !== 'win32') throw new Error('cr-session keeps the session with Windows DPAPI: run it on Windows');
  if (flags.has('--forget')) {
    rmSync(SESSION_FILE(), { force: true });
    console.log('The saved Content Rewards session is gone from this PC. (Cloudy keeps its own copy until you remove it on its Submissions page.)');
    return;
  }
  if (flags.has('--send')) {
    if (!(await sendToCloudy(loadCrSession()))) process.exitCode = 1;
    return;
  }
  if (!process.stdin.isTTY) throw new Error('Run cr-session in your own terminal: it waits for you to sign in and press Enter');

  let country: string | null = null;
  if (!flags.has('--any-country')) {
    country = await connectionCountry();
    if (country === null) console.log('Could not tell which country your connection shows (ipinfo.io did not answer). Make sure your US VPN is on.');
    else if (country !== 'US')
      throw new Error(`Your connection shows ${country}. Turn your US VPN on first: Cloudy's server is in the US, so Content Rewards should see your sign-in from there too. (--any-country skips this check.)`);
    else console.log('Your connection shows the US.');
  }

  const pc = pcBrowserOrThrow();
  console.log(`Opening ${pc.name} with a fresh profile of its own (not your everyday one)…`);
  const browser = await launchInstalledChrome(pc.path, { headless: false });
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const context = await browser.newContext({ viewport: null });
    const page = await context.newPage();
    await page.goto(CAMPAIGNS_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => undefined);
    console.log('');
    console.log('In that window, sign in to Content Rewards with your e-mail and password.');
    console.log('Type them in the window, never here. Chrome may say a program controls it: that is cloudy-push.');
    console.log('');
    for (;;) {
      await ask(rl, 'Press Enter here once the window shows your campaigns (Ctrl+C stops): ');
      if (!browser.isConnected()) throw new Error('The browser closed before the session was saved. Nothing was saved');
      const verdict = await signedInCheck(context);
      if (verdict.ok) break;
      console.log(`Not signed in yet: ${verdict.reason}. Finish in the window, then press Enter again.`);
    }
    const state = await sessionOf(context);
    const saved: SavedSession = { version: 1, site: 'contentrewards.com', savedAt: new Date().toISOString(), browser: pc.name, country, state };
    saveCrSession(saved);
    console.log('');
    console.log('Signed in. The session is saved, encrypted for your Windows account (not your password):');
    for (const line of sessionSummary(state)) console.log(`  ${line}`);
    await sendToCloudy(saved);
  } finally {
    rl.close();
    await closeBrowser(browser);
  }
}

// ================================================================================================
// cr-map
// ================================================================================================

export interface MapCampaign {
  name: string;
  link: string;
  /** The Cloudy campaign, when it was named by its Cloudy name or folder. */
  cloudyId: string | null;
}

async function resolveCampaign(target: string, cfg: Config): Promise<MapCampaign> {
  const direct = campaignIdFromUrl(target);
  if (direct) return { name: target, link: campaignUrl(direct), cloudyId: null };
  let name = target;
  try {
    name = loadProfile(target).post.cloudy_campaign;
  } catch {
    /* not a campaign folder: a campaign name */
  }
  const { items } = await new CloudyApi(cfg.baseUrl, readKey()).campaigns();
  const c = items.find((x) => x.name.toLowerCase() === name.replace(/\s+/g, ' ').trim().toLowerCase());
  if (!c) throw new Error(`Cloudy has no campaign named "${name}": ${items.map((x) => x.name).join(', ') || 'none yet'}. Or give the Content Rewards campaign link itself`);
  const id = c.details.submitUrl ? campaignIdFromUrl(c.details.submitUrl) : null;
  if (!id) throw new Error(`${c.name} has no Content Rewards campaign link in Cloudy (its Campaigns page, Marketplace). Or give the link itself`);
  return { name: c.name, link: campaignUrl(id), cloudyId: c.id };
}

/** The newest live Instagram, YouTube and Facebook post Cloudy made (one of each), this campaign's first. */
async function recentPostLinks(cfg: Config, cloudyId: string | null): Promise<string[]> {
  const now = Date.now();
  const { items } = await new CloudyApi(cfg.baseUrl, readKey()).deliveries({ from: new Date(now - 30 * DAY).toISOString(), to: new Date(now).toISOString() });
  const live = items
    .filter((d) => d.state === 'published' && d.permalink !== null && postFromLink(d.permalink) !== null)
    .sort((a, b) => (b.publishedAt ?? '').localeCompare(a.publishedAt ?? ''));
  const picked: string[] = [];
  for (const platform of ['instagram', 'youtube', 'facebook'] as const) {
    const d = live.find((x) => x.channel.connectorId === platform && cloudyId !== null && x.campaign?.id === cloudyId) ?? live.find((x) => x.channel.connectorId === platform);
    if (d?.permalink) picked.push(d.permalink);
  }
  return picked;
}

interface StepRecord {
  name: string;
  ok: boolean;
  note: string;
  url: string;
  files: string[];
}

interface LinkRecord {
  link: string;
  afterPaste: SubmitWindowState | null;
  afterTick: SubmitWindowState | null;
  closedBy: string;
}

interface NetCall {
  method: string;
  url: string;
  type: string;
  statuses: Set<number>;
  count: number;
}

/** The site's own requests (pages and data calls): method, address without its query, answers. Never bodies. */
function watchNetwork(page: Page, calls: Map<string, NetCall>): void {
  page.on('response', (res) => {
    const req = res.request();
    const type = req.resourceType();
    if (type !== 'xhr' && type !== 'fetch' && type !== 'document') return;
    let u: URL;
    try {
      u = new URL(req.url());
    } catch {
      return;
    }
    const url = `${u.origin}${u.pathname}`;
    const key = `${req.method()} ${url}`;
    const e = calls.get(key) ?? { method: req.method(), url, type, statuses: new Set<number>(), count: 0 };
    e.count++;
    e.statuses.add(res.status());
    calls.set(key, e);
  });
}

function stamp(d: Date): string {
  return d.toISOString().slice(0, 19).replace(/[:T]/g, '-');
}

/** Saves what the page (or one layer of it) shows: a screenshot, its outline, its words, and its HTML without scripts. */
async function capture(page: Page, dir: string, base: string, layer?: Awaited<ReturnType<typeof topmost>>): Promise<string[]> {
  const files: string[] = [];
  if (await page.screenshot({ path: join(dir, `${base}.png`), timeout: 20_000 }).then(() => true, () => false)) files.push(`${base}.png`);
  const scope = layer ?? page.locator('body');
  const outline = await scope.ariaSnapshot({ timeout: 15_000 }).catch((err: unknown) => `(no outline: ${message(err)})`);
  writeFileSync(join(dir, `${base}.outline.yml`), outline);
  files.push(`${base}.outline.yml`);
  const words = await scope.innerText({ timeout: 10_000 }).catch(() => '');
  writeFileSync(join(dir, `${base}.txt`), words.slice(0, 20_000));
  files.push(`${base}.txt`);
  const html = await page.content().catch(() => '');
  writeFileSync(join(dir, `${base}.html`), scrubHtml(html));
  files.push(`${base}.html`);
  return files;
}

export class MapRun {
  readonly steps: StepRecord[] = [];
  readonly links: LinkRecord[] = [];
  readonly calls = new Map<string, NetCall>();
  submissions: { cards: number; traces: PostTraces } | null = null;
  details: PostTraces | null = null;
  /** Set when the map cannot go on (signed out, a bot check). */
  stopped: string | null = null;

  constructor(
    readonly page: Page,
    readonly dir: string,
  ) {}

  /** Runs one step, records how it went and what the page showed after it. Never throws. */
  async step(name: string, fn: () => Promise<string>, layer = false): Promise<boolean> {
    const n = String(this.steps.length + 1).padStart(2, '0');
    const base = `${n}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
    let ok = true;
    let note: string;
    try {
      note = await fn();
    } catch (err) {
      ok = false;
      note = message(err);
    }
    const files = await capture(this.page, this.dir, base, layer ? await topmost(this.page) : undefined).catch(() => []);
    this.steps.push({ name, ok, note, url: this.page.url(), files });
    console.log(`  ${ok ? 'ok    ' : 'FAILED'} ${name}${note ? `: ${note}` : ''}`);
    return ok;
  }
}

function must(r: StepResult): string {
  if (!r.ok) throw new Error(r.reason);
  return '';
}

/** Opens the campaign page; stops the whole map on a sign-in page or a bot check. */
async function openCampaign(run: MapRun, link: string): Promise<string> {
  const look = await openPage(run.page, link);
  if (look.signedOut) {
    run.stopped = 'Content Rewards showed its sign-in page: the saved session was not accepted. Run `cloudy-push cr-session` again';
    throw new Error(run.stopped);
  }
  if (look.botCheck) {
    run.stopped = 'Content Rewards showed a check that you are human. Nothing was answered';
    throw new Error(run.stopped);
  }
  if (await submitWindowOpen(run.page)) throw new Error('a submit window is open on a freshly opened page');
  return `"${look.title}"`;
}

function stateLine(s: SubmitWindowState | null): string {
  if (!s) return 'not read';
  const checks = s.checks.map((c) => `${c.name} ${c.shown ? 'shown' : 'not shown'}`).join(', ');
  const tick = s.agreementTicked === null ? 'agreement box not found' : s.agreementTicked ? 'agreement box ticked' : 'agreement box not ticked';
  const send = s.sendEnabled === null ? 'its Submit clip button not found' : s.sendEnabled ? 'its Submit clip button CAN be pressed (never pressed here)' : 'its Submit clip button is greyed out';
  return `${s.isDialog ? 'a dialog' : 'not marked as a dialog'}; checks: ${checks}; ${tick}; ${send}`;
}

export function writeReport(run: MapRun, info: { campaign: MapCampaign; forms: string[]; browser: string; images: boolean; session: SavedSession; started: Date }): string {
  const out: string[] = [];
  out.push('# Content Rewards site map run', '');
  out.push(`- When: ${info.started.toISOString()} (UTC)`);
  out.push(`- Browser: ${info.browser}, without a window; pictures and video ${info.images ? 'loaded' : 'not loaded (as on the server)'}`);
  out.push(`- Campaign: ${info.campaign.name} (${info.campaign.link})`);
  out.push(`- Links pasted (never submitted): ${info.forms.join(', ')}`);
  out.push(`- Session: saved ${info.session.savedAt} in ${info.session.browser}, connection country ${info.session.country ?? 'not checked'}`);
  if (run.stopped) out.push('', `**Stopped:** ${run.stopped}`);
  out.push('', '## Steps', '', '| # | Step | Result | Note | Page | Files |', '|---|---|---|---|---|---|');
  run.steps.forEach((s, i) => out.push(`| ${i + 1} | ${s.name} | ${s.ok ? 'ok' : 'FAILED'} | ${s.note.replace(/\|/g, '/')} | ${s.url} | ${s.files.join(' ')} |`));
  out.push('', '## The submit window, per link');
  for (const l of run.links) {
    out.push('', `### ${l.link}`, '', `- After pasting: ${stateLine(l.afterPaste)}`, `- After ticking the box: ${stateLine(l.afterTick)}`, `- Closed by: ${l.closedBy}`);
    if (l.afterPaste) out.push('', 'Its words after pasting:', '', '```text', l.afterPaste.text, '```');
    if (l.afterTick) out.push('', 'Its outline after ticking the box:', '', '```yaml', l.afterTick.outline, '```');
  }
  out.push('', '## Submissions page', '');
  if (run.submissions) {
    out.push(`- "View details" controls: ${run.submissions.cards}`);
    out.push(`- Post links on the page: ${run.submissions.traces.postLinks.length ? run.submissions.traces.postLinks.join(', ') : 'none'}`);
    for (const f of run.submissions.traces.found) out.push(`- Post id ${f.id}: ${f.where.length ? `found in ${f.where.join(', ')}` : 'not on the page'}`);
  } else out.push('- Not read.');
  if (run.details) {
    out.push('', 'In the first submission\'s details:', '');
    out.push(`- Post links: ${run.details.postLinks.length ? run.details.postLinks.join(', ') : 'none'}`);
    for (const f of run.details.found) out.push(`- Post id ${f.id}: ${f.where.length ? `found in ${f.where.join(', ')}` : 'not there'}`);
  }
  out.push('', '## The site\'s own requests (no query strings, no bodies)', '', '| Method | Address | Type | Answers | Times |', '|---|---|---|---|---|');
  for (const c of [...run.calls.values()].sort((a, b) => a.url.localeCompare(b.url))) out.push(`| ${c.method} | ${c.url} | ${c.type} | ${[...c.statuses].join(' ')} | ${c.count} |`);
  out.push('', '## Session cookies (names and end dates only, never values)', '', '| Site | Cookie | Ends |', '|---|---|---|');
  for (const c of cookieLines(info.session.state)) out.push(`| ${c.domain} | ${c.name} | ${c.ends} |`);
  const file = join(run.dir, 'report.md');
  writeFileSync(file, `${out.join('\n')}\n`);
  return file;
}

/** What one map run walks: the campaign page, the links to paste, and where its files go. */
export interface MapPlan {
  campaign: MapCampaign;
  /** The post links to paste, each in every form worth trying (never submitted). */
  forms: string[];
}

/**
 * Walks Content Rewards' pages for the site map, signed in through `run.page`'s browser context:
 * the campaign page, its submit window empty and with each link pasted and the box ticked, the
 * window's list of refused posts, then Submissions, a submission's details and the campaign
 * filter. Each step is recorded with what the page showed after it. Sends nothing.
 */
export async function mapSite(run: MapRun, plan: MapPlan): Promise<void> {
  const { page } = run;
  watchNetwork(page, run.calls);
  const opened = await run.step('Campaign page', () => openCampaign(run, plan.campaign.link));
  if (opened) {
    await run.step('Submit window, nothing pasted', async () => {
      must(await openSubmitWindow(page));
      return stateLine(await readSubmitWindow(page));
    });
    await run.step("Posts it won't take", async () => must(await openCantSubmitList(page)), true);

    for (const link of plan.forms) {
      if (run.stopped) break;
      const rec: LinkRecord = { link, afterPaste: null, afterTick: null, closedBy: 'not closed' };
      run.links.push(rec);
      if (!(await run.step(`Fresh campaign page for ${link}`, () => openCampaign(run, plan.campaign.link)))) continue;
      if (!(await run.step(`Submit window for ${link}`, async () => must(await openSubmitWindow(page))))) continue;
      await run.step(`Pasted ${link}`, async () => {
        must(await pasteLink(page, link));
        rec.afterPaste = await readSubmitWindow(page);
        return stateLine(rec.afterPaste);
      });
      await run.step(`Agreement box ticked for ${link}`, async () => {
        must(await tickAgreement(page));
        rec.afterTick = await readSubmitWindow(page);
        return stateLine(rec.afterTick);
      });
      await run.step(`Submit window closed for ${link}`, async () => {
        const c = await closeSubmitWindow(page);
        rec.closedBy = c.ok ? (c.how ?? 'closed') : `not closed: ${c.reason}`;
        if (!c.ok) throw new Error(c.reason);
        return `by ${c.how ?? 'closing'}`;
      });
    }
  }
  if (run.stopped) return;

  const ids = [...new Set(plan.forms.map((l) => postFromLink(l)?.id).filter((id): id is string => id !== undefined))];
  const gotSubmissions = await run.step('Submissions page', async () => {
    const look = await openPage(page, SUBMISSIONS_URL);
    if (look.signedOut) {
      run.stopped = 'Content Rewards showed its sign-in page on Submissions: the saved session was not accepted. Run `cloudy-push cr-session` again';
      throw new Error(run.stopped);
    }
    if (look.botCheck) {
      run.stopped = 'Content Rewards showed a check that you are human on Submissions. Nothing was answered';
      throw new Error(run.stopped);
    }
    await viewDetailsControls(page).first().waitFor({ state: 'visible', timeout: 20_000 }).catch(() => undefined);
    const cards = await viewDetailsControls(page).count();
    run.submissions = { cards, traces: await postTraces(page, ids) };
    return `${cards} "View details"; ${run.submissions.traces.postLinks.length} post links on the page`;
  });
  if (!gotSubmissions) return;
  await run.step(
    "First submission's details",
    async () => {
      must(await openFirstSubmissionDetails(page));
      run.details = await postTraces(page, ids);
      return `${run.details.postLinks.length} post links shown`;
    },
    true,
  );
  await page.keyboard.press('Escape').catch(() => undefined);
  if (!new URL(page.url()).pathname.startsWith('/c/submissions')) await page.goBack({ timeout: 30_000 }).catch(() => undefined);
  await run.step('Campaign filter', async () => must(await openCampaignFilter(page)), true);
  await page.keyboard.press('Escape').catch(() => undefined);
}

export async function cmdCrMap(target: string, givenLinks: readonly string[], flags: ReadonlyMap<string, string | true>): Promise<void> {
  const session = loadCrSession();
  const cfg = loadConfig();
  const campaign = await resolveCampaign(target, cfg);
  let links = givenLinks.map((l) => l.trim()).filter((l) => l !== '');
  for (const l of links) if (!postFromLink(l)) throw new Error(`Not a link to one Instagram, YouTube, TikTok or Facebook post (for Facebook, the reel's own link: facebook.com/reel/<number>, not a share link): ${l}`);
  if (links.length === 0) {
    links = await recentPostLinks(cfg, campaign.cloudyId);
    if (links.length === 0) throw new Error('No post link to paste. Give one or more after the campaign, e.g. an old Instagram post (cr-map never submits)');
  }
  const forms = [...new Set(links.flatMap(linkForms))].slice(0, 4);
  const pc = pcBrowserOrThrow();
  const started = new Date();
  const dir = join(homeDir(), 'cr-map', stamp(started));
  mkdirSync(dir, { recursive: true });
  const images = flags.has('--images');
  console.log(`Mapping ${campaign.name} with ${pc.name}${flags.has('--show') ? '' : ' (no window)'}. Nothing is submitted.`);

  const browser = await launchInstalledChrome(pc.path, { headless: !flags.has('--show') });
  let run: MapRun | null = null;
  try {
    const context = await browser.newContext({ storageState: session.state, viewport: { width: 1440, height: 900 } });
    if (!images) await skipHeavyContent(context);
    run = new MapRun(await context.newPage(), dir);
    await mapSite(run, { campaign, forms });
    // The site may renew its session as it is used: keep the newest, as Cloudy will.
    const last = run.stopped ? null : await lookAt(run.page).catch(() => null);
    if (last && !last.signedOut) saveCrSession({ ...session, state: await sessionOf(context) });
  } finally {
    await closeBrowser(browser);
    if (run) {
      const file = writeReport(run, { campaign, forms, browser: pc.name, images, session, started });
      console.log('');
      console.log(run.stopped ? `Stopped: ${run.stopped}` : `Done: ${run.steps.filter((s) => s.ok).length} of ${run.steps.length} steps worked. Nothing was submitted.`);
      console.log(`Report and screenshots: ${file}`);
      if (run.stopped) process.exitCode = 1;
    }
  }
}
