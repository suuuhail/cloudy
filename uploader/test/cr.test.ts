import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { closeBrowser, launchInstalledChrome } from '../../app/apps/server/src/submissions/content-rewards/steps';
import { STANDIN_CAMPAIGN_ID, STANDIN_CHROME_PATHS, STANDIN_SENT_PATH, standinPage } from '../../app/apps/server/test/helpers/content-rewards-standin';
import { cookieLines, findPcBrowser, mapSite, MapRun, pcBrowserCandidates, savedSessionSchema, sessionSummary, writeReport, type SavedSession } from '../src/cr';
import { protectFile, unprotectFile } from '../src/keystore';

const ENV = { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' };

describe('which browser', () => {
  it('tries BROWSER_EXECUTABLE_PATH, then Chrome, Edge and Brave', () => {
    const names = pcBrowserCandidates({ ...ENV, BROWSER_EXECUTABLE_PATH: ' D:\\Tools\\chrome.exe ' }).map((b) => `${b.name}: ${b.path}`);
    assert.equal(names[0], 'the browser in BROWSER_EXECUTABLE_PATH: D:\\Tools\\chrome.exe');
    assert.equal(names[1], 'Chrome: C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    assert.ok(names.indexOf('Edge: C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe') < names.indexOf('Brave: C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe'));
  });

  it('takes the first one that exists, and none when none does', () => {
    const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
    assert.deepEqual(findPcBrowser(ENV, (p) => p === edge), { name: 'Edge', path: edge });
    assert.equal(findPcBrowser(ENV, () => false), null);
  });
});

const STATE: SavedSession['state'] = {
  cookies: [
    { name: 'session', value: 'SECRET-VALUE-1', domain: '.contentrewards.com', path: '/', expires: Date.UTC(2026, 11, 26) / 1000, httpOnly: true, secure: true, sameSite: 'Lax' },
    { name: 'csrf', value: 'SECRET-VALUE-2', domain: 'contentrewards.com', path: '/', expires: -1, httpOnly: false, secure: true, sameSite: 'Strict' },
    { name: '_ga', value: 'SECRET-VALUE-3', domain: '.analytics.example', path: '/', expires: Date.UTC(2027, 10, 26) / 1000, httpOnly: false, secure: false, sameSite: 'None' },
  ],
  origins: [{ origin: 'https://contentrewards.com', localStorage: [{ name: 'auth', value: 'SECRET-VALUE-4' }] }],
};

describe('the saved session', () => {
  it('is described by cookie names and end dates, never by values', () => {
    const lines = cookieLines(STATE);
    assert.deepEqual(lines, [
      { domain: 'analytics.example', name: '_ga', ends: '2027-11-26' },
      { domain: 'contentrewards.com', name: 'csrf', ends: 'when the browser closes' },
      { domain: 'contentrewards.com', name: 'session', ends: '2026-12-26' },
    ]);
    const summary = sessionSummary(STATE).join('\n');
    assert.match(summary, /contentrewards\.com: 2 cookies, the longest until 2026-12-26, some only until the browser closes/);
    assert.match(summary, /https:\/\/contentrewards\.com: 1 stored item/);
    assert.doesNotMatch(`${JSON.stringify(lines)}${summary}`, /SECRET-VALUE/);
  });

  it('keeps only what a browser context takes back, and refuses anything else', () => {
    const extra = { ...STATE, cookies: [{ ...STATE.cookies[0], unknownField: 1 }], origins: [] };
    const ok = savedSessionSchema.parse({ version: 1, site: 'contentrewards.com', savedAt: '2026-11-26T00:00:00.000Z', browser: 'Chrome', country: 'US', state: extra });
    assert.equal('unknownField' in (ok.state.cookies[0] ?? {}), false);
    assert.equal(savedSessionSchema.safeParse({ version: 1, site: 'example.com', savedAt: 'x', browser: 'Chrome', country: null, state: STATE }).success, false);
  });

  it('is encrypted on disk for this Windows account, and reads back whole', { skip: process.platform !== 'win32' }, () => {
    const file = join(mkdtempSync(join(tmpdir(), 'cr-session-')), 'cr-session.bin');
    const text = JSON.stringify({ state: STATE, note: 'ünïcödé ✓ and "quotes"' });
    protectFile(file, text);
    assert.doesNotMatch(readFileSync(file).toString('latin1'), /SECRET-VALUE/);
    assert.equal(unprotectFile(file), text);
  });
});

const CHROME = process.env.BROWSER_EXECUTABLE_PATH ?? STANDIN_CHROME_PATHS.find((p) => existsSync(p));

describe('cr-map on a local stand-in of the site', { skip: !CHROME }, () => {
  it('walks every page, pastes each link, never sends, and writes the report', async () => {
    const browser = await launchInstalledChrome(CHROME as string, { headless: true });
    let sends = 0;
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await context.route('https://contentrewards.com/**', async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === STANDIN_SENT_PATH) sends++;
        if (route.request().method() !== 'GET') return route.fulfill({ status: 204 });
        const body = standinPage(url.pathname + url.search);
        return route.fulfill({ status: body ? 200 : 404, contentType: 'text/html; charset=utf-8', body: body ?? 'not found' });
      });
      const dir = mkdtempSync(join(tmpdir(), 'cr-map-'));
      const run = new MapRun(await context.newPage(), dir);
      const campaign = { name: 'Tokyo Girl', link: `https://contentrewards.com/c/campaigns/${STANDIN_CAMPAIGN_ID}`, cloudyId: null };
      const forms = ['https://www.instagram.com/reel/DRabc123/', 'https://youtu.be/dQw4w9WgXcQ', 'https://www.youtube.com/shorts/dQw4w9WgXcQ'];
      await mapSite(run, { campaign, forms });

      assert.equal(run.stopped, null);
      assert.deepEqual(run.steps.filter((x) => !x.ok).map((x) => `${x.name}: ${x.note}`), []);
      assert.equal(run.links.length, 3);
      for (const l of run.links) {
        assert.equal(l.afterPaste?.checks.every((c) => c.shown), true);
        assert.equal(l.afterTick?.agreementTicked, true);
        assert.equal(l.afterTick?.sendEnabled, false);
        assert.equal(l.closedBy, 'the Escape key');
      }
      assert.deepEqual(run.submissions?.traces.found.find((f) => f.id === 'DRabc123')?.where, ['a[href]']);
      assert.deepEqual(run.details?.found.find((f) => f.id === 'DRabc123')?.where, ['a[href]', 'text']);
      assert.ok(run.calls.has('POST https://contentrewards.com/api/check-link'));

      const session: SavedSession = { version: 1, site: 'contentrewards.com', savedAt: '2026-11-26T00:00:00.000Z', browser: 'Chrome', country: 'US', state: STATE };
      const report = readFileSync(writeReport(run, { campaign, forms, browser: 'Chrome', images: false, session, started: new Date() }), 'utf8');
      assert.match(report, /## The submit window, per link/);
      assert.match(report, /Post id DRabc123: found in a\[href\]/);
      assert.match(report, /\| contentrewards\.com \| session \| 2026-12-26 \|/);
      assert.doesNotMatch(report, /SECRET-VALUE/);
      assert.ok(existsSync(join(dir, '01-campaign-page.png')));
      assert.ok(existsSync(join(dir, '01-campaign-page.outline.yml')));
      assert.equal(sends, 0, "the window's sending button was pressed");
    } finally {
      await closeBrowser(browser);
    }
  });
});
