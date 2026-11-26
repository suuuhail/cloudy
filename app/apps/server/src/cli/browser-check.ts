/**
 * `node dist/browser-check.js` (`npm run browser-check` in app/): the hosting test for running
 * Chrome inside Cloudy on Hostinger (option A of the Content Rewards browser plans). Run it once
 * from a temporary cron job, like migrate.js (docs/browser-test.md). It finds out, on the real plan:
 *
 *   1. whether the Chrome that `@sparticuz/chromium` brings unpacks and starts here, and whether
 *      it needs the system libraries packed with it;
 *   2. how long that takes, and how much memory Chrome uses;
 *   3. whether a plain page loads, and whether contentrewards.com (where clips are submitted) loads or
 *      shows a bot check to a headless Chrome on this server.
 *
 * It prints a short report (Hostinger keeps a cron job's last output) and writes the details, and
 * a picture of contentrewards.com as Chrome saw it, into the data folder (DATA_DIR). It signs in nowhere and
 * fills in nothing. It never prints a folder path: on Hostinger those hold the account name.
 *
 *   --clean   only deletes the unpacked Chrome from the data folder
 *
 * On a PC, set BROWSER_EXECUTABLE_PATH to an installed Chrome to run the same steps with it.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { chromeSourceFrom, chromeVersion, connectChrome, isMissingLibrary, isNotRunnable, launchChrome, unpackBundledChrome, useBundledLibraries } from '../browser/chrome';
import { isMainModule } from './is-main';

/** Under the data folder: where the bundled Chrome is unpacked, and what the check leaves behind. */
/** The bundled Chrome's folder inside the data folder (also used by the submit job, cron/submitter.ts). */
export const CHROME_FOLDER = 'browser';
const REPORT_FILE = 'browser-check.json';
const PICTURE_FILE = 'browser-check-contentrewards.png';

const UNPACK_LIMIT_MS = 180_000;
const START_LIMIT_MS = 60_000;
const PAGE_LIMIT_MS = 45_000;
/** The whole run; a cron job that hangs would keep Chrome's memory. */
const RUN_LIMIT_MS = 8 * 60_000;

const SITES = [
  { name: 'example.com', url: 'https://example.com/', settleMs: 0, picture: false },
  // Where clips are submitted. Only its public home page is opened; a bot check shows within seconds.
  { name: 'contentrewards.com', url: 'https://contentrewards.com/', settleMs: 5_000, picture: true },
] as const;
type Site = (typeof SITES)[number];

// ================================================================================================
// facts about the machine (exported for the tests)
// ================================================================================================

/** A soft limit from the text of /proc/self/limits ("Max processes" → "1400" or "unlimited"). */
export function limitFrom(limitsText: string, name: string): string | null {
  for (const line of limitsText.split('\n')) {
    if (!line.startsWith(name)) continue;
    return line.slice(name.length).trim().split(/\s+/)[0] ?? null;
  }
  return null;
}

/** The files that hold this process's memory limit, from the text of /proc/self/cgroup (v2, then v1). */
export function memoryLimitFiles(cgroupText: string): string[] {
  const files: string[] = [];
  for (const line of cgroupText.split('\n')) {
    const m = /^\d+:([^:]*):(.*)$/.exec(line.trim());
    if (!m) continue;
    const [, controllers = '', path = '/'] = m;
    const sub = path === '/' ? '' : path;
    if (controllers === '') files.push(`/sys/fs/cgroup${sub}/memory.max`);
    else if (controllers.split(',').includes('memory')) files.push(`/sys/fs/cgroup/memory${sub}/memory.limit_in_bytes`);
  }
  return files;
}

/** Megabytes from a memory limit file; null for "no limit" ("max", or the huge number cgroup v1 uses). */
export function memoryLimitMbFrom(value: string): number | null {
  const v = value.trim();
  if (v === '' || v === 'max') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n >= 2 ** 60) return null;
  return Math.round(n / 2 ** 20);
}

export interface MachineFacts {
  node: string;
  platform: string;
  arch: string;
  glibc: string | null;
  cpus: number;
  totalMemoryMb: number;
  freeMemoryMb: number;
  memoryLimitMb: number | null;
  /** The limit in words: "1024 MB", "none set", or "not readable". */
  memoryLimit: string;
  maxProcesses: string | null;
  maxAddressSpace: string | null;
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function machineFacts(): MachineFacts {
  const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: unknown } } | undefined)?.header;
  const limits = readText('/proc/self/limits') ?? '';
  let memoryLimitMb: number | null = null;
  let memoryLimit = 'not readable';
  for (const file of memoryLimitFiles(readText('/proc/self/cgroup') ?? '')) {
    const value = readText(file);
    if (value === null) continue;
    memoryLimitMb = memoryLimitMbFrom(value);
    memoryLimit = memoryLimitMb === null ? 'none set' : `${memoryLimitMb} MB`;
    break;
  }
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    glibc: typeof header?.glibcVersionRuntime === 'string' ? header.glibcVersionRuntime : null,
    cpus: os.cpus().length,
    totalMemoryMb: Math.round(os.totalmem() / 2 ** 20),
    freeMemoryMb: Math.round(os.freemem() / 2 ** 20),
    memoryLimitMb,
    memoryLimit,
    maxProcesses: limitFrom(limits, 'Max processes'),
    maxAddressSpace: limitFrom(limits, 'Max address space'),
  };
}

// ================================================================================================
// what a page showed (exported for the tests)
// ================================================================================================

const BOT_CHECK_WORDS = /just a moment|attention required|verify (?:that )?you are (?:a )?human|are you a robot|checking your browser|unusual traffic|access denied|captcha/i;
const CHALLENGE_FRAMES = /challenges\.cloudflare\.com|hcaptcha\.com|google\.com\/recaptcha|recaptcha\.net|arkoselabs\.com|captcha-delivery\.com/i;

/**
 * True when a page looks like a bot check rather than the site: its title or first words ask the
 * visitor to prove they are human, or an almost empty page carries a challenge frame.
 */
export function looksLikeBotCheck(title: string, text: string, frameUrls: readonly string[]): boolean {
  if (BOT_CHECK_WORDS.test(title) || BOT_CHECK_WORDS.test(text.slice(0, 2000))) return true;
  return text.trim().length < 200 && frameUrls.some((u) => CHALLENGE_FRAMES.test(u));
}

/** The text with the given folders, and any other home folder, replaced by labels. */
export function hidePaths(text: string, known: readonly (readonly [string, string])[]): string {
  let out = text;
  for (const [path, label] of [...known].sort((a, b) => b[0].length - a[0].length)) {
    if (path.length > 3) out = out.split(path).join(label);
  }
  return out.replace(/\/home\/[^/\s'":]+/g, '/home/<account>').replace(/\b[A-Za-z]:\\Users\\[^\\\s'":]+/g, 'C:\\Users\\<you>');
}

// ================================================================================================
// Chrome's processes and memory (Linux)
// ================================================================================================

/** The processes started from `exe`, and their resident memory; null where /proc is missing. */
function chromeProcesses(exe: string): { pids: number[]; mb: number } | null {
  if (process.platform !== 'linux') return null;
  const pids: number[] = [];
  let kb = 0;
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const cmd = readText(`/proc/${entry}/cmdline`);
    if (cmd === null || !cmd.startsWith(exe)) continue;
    const rss = /^VmRSS:\s+(\d+)\s+kB/m.exec(readText(`/proc/${entry}/status`) ?? '');
    pids.push(Number(entry));
    if (rss?.[1]) kb += Number(rss[1]);
  }
  return { pids, mb: Math.round(kb / 1024) };
}

interface MemoryPeaks {
  chromePeakMb: number;
  chromePeakProcesses: number;
  nodePeakMb: number;
}

/** Samples Chrome's memory four times a second until stopped; keeps the highest values. */
function startSampling(exe: string | null): { stop(): MemoryPeaks } {
  const peaks: MemoryPeaks = { chromePeakMb: 0, chromePeakProcesses: 0, nodePeakMb: 0 };
  const tick = (): void => {
    peaks.nodePeakMb = Math.max(peaks.nodePeakMb, Math.round(process.memoryUsage().rss / 2 ** 20));
    const now = exe ? chromeProcesses(exe) : null;
    if (!now) return;
    peaks.chromePeakMb = Math.max(peaks.chromePeakMb, now.mb);
    peaks.chromePeakProcesses = Math.max(peaks.chromePeakProcesses, now.pids.length);
  };
  tick();
  const timer = setInterval(tick, 250);
  return {
    stop: () => {
      clearInterval(timer);
      tick();
      return { ...peaks };
    },
  };
}

/** Stops whatever Chrome left running. Returns how many it stopped. */
/** Stops every process started from `exe` that is still running (Linux). Returns how many. */
export function stopLeftovers(exe: string | null): number {
  const left = exe ? chromeProcesses(exe) : null;
  if (!left) return 0;
  for (const pid of left.pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  return left.pids.length;
}

// ================================================================================================
// the run
// ================================================================================================

export interface PageVisit {
  name: string;
  ok: boolean;
  status: number | null;
  title: string | null;
  seconds: number;
  /** The page looked like a bot check instead of the site. Null when the page did not load. */
  botCheck: boolean | null;
  error: string | null;
}

export interface StartAttempt {
  folder: string;
  libraries: 'server' | 'bundled' | null;
  step: string;
  outcome: string;
}

export interface BrowserCheckReport {
  version: 1;
  startedAt: string;
  seconds: number;
  machine: MachineFacts;
  source: 'bundled' | 'local' | 'remote' | 'none';
  attempts: StartAttempt[];
  chrome: { started: boolean; version: string | null; startSeconds: number | null; libraries: 'server' | 'bundled' | null; unpackedMb: number | null };
  pages: PageVisit[];
  memory: MemoryPeaks | null;
  leftoverProcesses: number;
  result: 'ok' | 'failed';
  conclusion: string;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The first line of an error, without Playwright's call log. */
function firstLine(text: string | null): string {
  return (text ?? '').split('\n').find((l) => l.trim() !== '')?.trim().slice(0, 300) ?? 'no reason given';
}

function secondsSince(t: number): number {
  return Math.round((Date.now() - t) / 100) / 10;
}

async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

function sizeMb(path: string): number {
  let bytes = 0;
  const walk = (p: string): void => {
    let s;
    try {
      s = lstatSync(p);
    } catch {
      return;
    }
    if (s.isDirectory()) for (const e of readdirSync(p)) walk(join(p, e));
    else bytes += s.size;
  };
  walk(path);
  return Math.round(bytes / 2 ** 20);
}

async function visit(page: Page, site: Site, pictureFolder: string): Promise<PageVisit> {
  const t = Date.now();
  try {
    const res = await page.goto(site.url, { waitUntil: 'domcontentloaded', timeout: PAGE_LIMIT_MS });
    if (site.settleMs > 0) await page.waitForTimeout(site.settleMs);
    const title = (await page.title()).slice(0, 200);
    const text: unknown = await page.evaluate('document.body ? document.body.innerText.slice(0, 3000) : ""');
    const botCheck = looksLikeBotCheck(title, typeof text === 'string' ? text : '', page.frames().map((f) => f.url()));
    if (site.picture) await page.screenshot({ path: join(pictureFolder, PICTURE_FILE), timeout: 20_000 }).catch(() => undefined);
    return { name: site.name, ok: true, status: res?.status() ?? null, title, seconds: secondsSince(t), botCheck, error: null };
  } catch (err) {
    return { name: site.name, ok: false, status: null, title: null, seconds: secondsSince(t), botCheck: null, error: firstLine(message(err)) };
  }
}

function describeVisit(v: PageVisit): string {
  if (!v.ok) return `${v.name}: did not load (${v.error ?? 'no reason given'})`;
  const answer = v.status === null ? '' : `, answer ${v.status}`;
  const check = v.botCheck ? ': it showed a bot check' : ', no bot check seen';
  return `${v.name}: "${v.title ?? ''}" in ${v.seconds} s${answer}${check}`;
}

/** The one-line verdict, from what was measured. */
export function conclusionOf(r: Pick<BrowserCheckReport, 'chrome' | 'pages' | 'memory' | 'attempts'>): { result: 'ok' | 'failed'; conclusion: string } {
  if (!r.chrome.started) {
    const last = r.attempts.at(-1);
    return { result: 'failed', conclusion: `Chrome did not start on this server${last ? ` (${last.step}: ${last.outcome})` : ''}, so Chrome inside Cloudy (option A) does not work here as it is.` };
  }
  const plain = r.pages.find((p) => p.name === 'example.com');
  if (!plain?.ok) return { result: 'failed', conclusion: `Chrome started but could not load a plain page (${plain?.error ?? 'not tried'}).` };
  const memory = r.memory && r.memory.chromePeakMb > 0 ? `, using at most ${r.memory.chromePeakMb} MB` : '';
  const target = r.pages.find((p) => p.name === 'contentrewards.com');
  if (!target?.ok) return { result: 'ok', conclusion: `Chrome runs on this server${memory}, but contentrewards.com did not load (${target?.error ?? 'not tried'}).` };
  if (target.botCheck) return { result: 'ok', conclusion: `Chrome runs on this server${memory}, but contentrewards.com showed it a bot check: submitting from this server is unlikely to work.` };
  return { result: 'ok', conclusion: `Chrome runs on this server${memory}, and contentrewards.com loaded without a bot check.` };
}

/** The bundled Chrome this run unpacked: the only program whose processes it measures and stops. */
let runningExe: string | null = null;

export async function runBrowserCheck(argv: readonly string[], env: Readonly<Record<string, string | undefined>> = process.env): Promise<number> {
  const started = Date.now();
  const systemTemp = os.tmpdir(); // before the bundled Chrome changes TMPDIR
  const dataFolder = env.DATA_DIR?.trim() || join(systemTemp, 'cloudy-browser-check');
  mkdirSync(dataFolder, { recursive: true });
  const hide = (text: string): string =>
    hidePaths(text, [
      [dataFolder, '<data>'],
      [systemTemp, '<temp>'],
      [os.homedir(), '<home>'],
      [process.cwd(), '<app>'],
    ]);
  const say = (line: string): void => console.log(`browser-check: ${hide(line)}`);
  const chromeFolder = join(dataFolder, CHROME_FOLDER);

  if (argv.includes('--clean')) {
    const mb = existsSync(chromeFolder) ? sizeMb(chromeFolder) : 0;
    rmSync(chromeFolder, { recursive: true, force: true });
    say(mb > 0 ? `deleted the unpacked Chrome (${mb} MB)` : 'no unpacked Chrome to delete');
    return 0;
  }

  const machine = machineFacts();
  say(`started: Node ${machine.node}, ${machine.platform} ${machine.arch}${machine.glibc ? `, glibc ${machine.glibc}` : ''}, ${machine.cpus} CPUs`);
  say(
    `memory: ${machine.totalMemoryMb} MB in the machine, ${machine.freeMemoryMb} MB free, limit for this account ${machine.memoryLimit}; processes allowed: ${machine.maxProcesses ?? 'not readable'}; address space: ${machine.maxAddressSpace ?? 'not readable'}`,
  );

  const source = chromeSourceFrom(env);
  const attempts: StartAttempt[] = [];
  const chrome: BrowserCheckReport['chrome'] = { started: false, version: null, startSeconds: null, libraries: null, unpackedMb: null };
  let browser: Browser | null = null;
  let sampler: { stop(): MemoryPeaks } | null = null;

  if (source.kind === 'none') {
    attempts.push({ folder: '-', libraries: null, step: 'choosing a Chrome', outcome: source.reason });
    say(source.reason);
  } else if (source.kind === 'remote') {
    say('connecting to the Chrome at BROWSER_CDP_URL');
    const t = Date.now();
    try {
      browser = await within(START_LIMIT_MS + 5_000, 'connecting', connectChrome(source.url, START_LIMIT_MS));
      chrome.startSeconds = secondsSince(t);
      attempts.push({ folder: '-', libraries: null, step: 'connecting', outcome: `ok in ${chrome.startSeconds} s` });
    } catch (err) {
      attempts.push({ folder: '-', libraries: null, step: 'connecting', outcome: `failed: ${firstLine(message(err))}` });
      say(`connecting failed: ${firstLine(message(err))}`);
    }
  } else if (source.kind === 'local') {
    // An installed Chrome shares its program with the owner's own windows: its memory is not
    // measured, and nothing of it is ever stopped.
    const t = Date.now();
    try {
      browser = await within(START_LIMIT_MS + 5_000, 'starting Chrome', launchChrome('local', source.path, START_LIMIT_MS));
      chrome.startSeconds = secondsSince(t);
      attempts.push({ folder: '-', libraries: null, step: 'starting the installed Chrome', outcome: `ok in ${chrome.startSeconds} s` });
    } catch (err) {
      attempts.push({ folder: '-', libraries: null, step: 'starting the installed Chrome', outcome: `failed: ${firstLine(message(err))}` });
      say(`starting the installed Chrome failed: ${firstLine(message(err))}`);
    }
  } else {
    // The bundled Chrome: unpacked into the data folder, or the temporary folder if programs cannot run from there.
    const folders = [
      { path: chromeFolder, label: 'data folder' },
      { path: join(systemTemp, 'cloudy-chrome'), label: 'temporary folder' },
    ];
    folders: for (const folder of folders) {
      let exe: string;
      const t = Date.now();
      try {
        exe = await within(UNPACK_LIMIT_MS, 'unpacking Chrome', unpackBundledChrome(folder.path));
      } catch (err) {
        attempts.push({ folder: folder.label, libraries: null, step: 'unpacking', outcome: `failed: ${firstLine(message(err))}` });
        say(`unpacking Chrome into the ${folder.label} failed: ${firstLine(message(err))}`);
        continue;
      }
      chrome.unpackedMb = sizeMb(folder.path);
      attempts.push({ folder: folder.label, libraries: null, step: 'unpacking', outcome: `ok in ${secondsSince(t)} s (${chrome.unpackedMb} MB)` });
      say(`Chrome unpacked into the ${folder.label} in ${secondsSince(t)} s (${chrome.unpackedMb} MB on disk)`);
      runningExe = exe;
      sampler ??= startSampling(exe);
      for (const libraries of ['server', 'bundled'] as const) {
        const words = libraries === 'server' ? "the server's own libraries" : 'the libraries packed with it';
        if (libraries === 'bundled') {
          try {
            await useBundledLibraries(folder.path);
          } catch (err) {
            attempts.push({ folder: folder.label, libraries, step: 'unpacking the libraries', outcome: `failed: ${firstLine(message(err))}` });
            say(`unpacking the libraries packed with Chrome failed: ${firstLine(message(err))}`);
            break;
          }
        }
        const answer = chromeVersion(exe);
        attempts.push({ folder: folder.label, libraries, step: 'quick start (--version)', outcome: answer.ok ? `ok: ${answer.version ?? ''}` : `failed: ${firstLine(answer.error)}` });
        say(answer.ok ? `with ${words}, Chrome answers: ${answer.version ?? ''}` : `with ${words}, Chrome does not start: ${firstLine(answer.error)}`);
        if (!answer.ok && isNotRunnable(answer.error)) continue folders;
        if (!answer.ok && isMissingLibrary(answer.error) && libraries === 'server') continue;
        const t2 = Date.now();
        try {
          browser = await within(START_LIMIT_MS + 5_000, 'starting Chrome', launchChrome('bundled', exe, START_LIMIT_MS));
          chrome.startSeconds = secondsSince(t2);
          chrome.libraries = libraries;
          attempts.push({ folder: folder.label, libraries, step: 'starting through Playwright', outcome: `ok in ${chrome.startSeconds} s` });
          break folders;
        } catch (err) {
          const why = message(err);
          attempts.push({ folder: folder.label, libraries, step: 'starting through Playwright', outcome: `failed: ${firstLine(why)}` });
          say(`starting Chrome through Playwright with ${words} failed: ${firstLine(why)}`);
          if (isMissingLibrary(why) && libraries === 'server') continue;
          if (isNotRunnable(why)) continue folders;
          break folders;
        }
      }
    }
  }

  const pages: PageVisit[] = [];
  if (browser) {
    chrome.started = true;
    chrome.version = browser.version();
    say(`Chrome ${chrome.version} started in ${chrome.startSeconds ?? '?'} s${chrome.libraries ? ` with ${chrome.libraries === 'server' ? "the server's own libraries" : 'the libraries packed with it'}` : ''}`);
    try {
      const context = await within(START_LIMIT_MS, 'opening a tab', browser.newContext({ viewport: { width: 1280, height: 900 } }));
      const page = await within(START_LIMIT_MS, 'opening a tab', context.newPage());
      for (const site of SITES) {
        const v = await visit(page, site, dataFolder);
        pages.push(v);
        say(describeVisit(v));
      }
      await within(15_000, 'closing the tab', context.close()).catch(() => undefined);
    } catch (err) {
      say(`opening a tab failed: ${firstLine(message(err))}`);
    }
    await within(20_000, 'closing Chrome', browser.close()).catch((err: unknown) => say(`closing Chrome failed: ${firstLine(message(err))}`));
  }

  const memory = sampler?.stop() ?? null;
  if (memory && memory.chromePeakMb > 0) say(`memory: Chrome used at most ${memory.chromePeakMb} MB in ${memory.chromePeakProcesses} process(es); this program at most ${memory.nodePeakMb} MB`);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const leftoverProcesses = stopLeftovers(runningExe);
  if (leftoverProcesses > 0) say(`stopped ${leftoverProcesses} Chrome process(es) that were still running after it closed`);

  const verdict = conclusionOf({ chrome, pages, memory, attempts });
  const report: BrowserCheckReport = {
    version: 1,
    startedAt: new Date(started).toISOString(),
    seconds: secondsSince(started),
    machine,
    source: source.kind,
    attempts,
    chrome,
    pages,
    memory,
    leftoverProcesses,
    ...verdict,
  };
  try {
    writeFileSync(join(dataFolder, REPORT_FILE), hide(JSON.stringify(report, null, 2)));
  } catch (err) {
    say(`could not save ${REPORT_FILE}: ${firstLine(message(err))}`);
  }
  say(`${verdict.result === 'ok' ? 'RESULT OK' : 'RESULT FAILED'}: ${verdict.conclusion}`);
  say(`took ${report.seconds} s. Details: ${REPORT_FILE}${pages.some((p) => p.name === 'contentrewards.com' && p.ok) ? ` and ${PICTURE_FILE}` : ''} in the data folder.`);
  return verdict.result === 'ok' ? 0 : 1;
}

if (isMainModule(import.meta.url, 'browser-check')) {
  // A cron job that hangs keeps Chrome's memory: stop everything after the run limit.
  setTimeout(() => {
    console.log(`browser-check: RESULT FAILED: stopped after ${RUN_LIMIT_MS / 60_000} minutes without finishing`);
    stopLeftovers(runningExe);
    process.exit(1);
  }, RUN_LIMIT_MS).unref();
  runBrowserCheck(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(`browser-check: RESULT FAILED: ${hidePaths(firstLine(message(err)), [[os.homedir(), '<home>']])}`);
      stopLeftovers(runningExe);
      process.exit(1);
    });
}
