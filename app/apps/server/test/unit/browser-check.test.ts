/**
 * The hosting test for Chrome inside Cloudy (cli/browser-check.ts, docs/browser-test.md): the parts
 * that read the machine's limits and judge what a page showed. Starting Chrome itself is tried on
 * the real server; it cannot be tried here.
 */
import { describe, expect, it } from 'vitest';
import { chromeSourceFrom, isMissingLibrary, isNotRunnable } from '../../src/browser/chrome';
import { conclusionOf, hidePaths, limitFrom, looksLikeBotCheck, memoryLimitFiles, memoryLimitMbFrom } from '../../src/cli/browser-check';

const LIMITS = [
  'Limit                     Soft Limit           Hard Limit           Units     ',
  'Max cpu time              unlimited            unlimited            seconds   ',
  'Max processes             1400                 1400                 processes ',
  'Max address space         unlimited            unlimited            bytes     ',
].join('\n');

describe('which Chrome', () => {
  it('a Chrome elsewhere, then an installed one, then the bundled one on Linux x64 only', () => {
    expect(chromeSourceFrom({ BROWSER_CDP_URL: 'wss://browser.example/x', BROWSER_EXECUTABLE_PATH: '/usr/bin/chrome' }, 'linux', 'x64')).toEqual({ kind: 'remote', url: 'wss://browser.example/x' });
    expect(chromeSourceFrom({ BROWSER_EXECUTABLE_PATH: ' C:\\Chrome\\chrome.exe ' }, 'win32', 'x64')).toEqual({ kind: 'local', path: 'C:\\Chrome\\chrome.exe' });
    expect(chromeSourceFrom({}, 'linux', 'x64')).toEqual({ kind: 'bundled' });
    expect(chromeSourceFrom({}, 'win32', 'x64')).toMatchObject({ kind: 'none', reason: expect.stringContaining('BROWSER_EXECUTABLE_PATH') });
    expect(chromeSourceFrom({}, 'linux', 'arm64')).toMatchObject({ kind: 'none' });
  });

  it('tells a missing library and a folder that cannot run programs from other failures', () => {
    expect(isMissingLibrary('chromium: error while loading shared libraries: libnss3.so: cannot open shared object file')).toBe(true);
    expect(isNotRunnable('spawnSync /data/browser/chromium EACCES')).toBe(true);
    expect(isNotRunnable('/bin/sh: /data/browser/chromium: Permission denied')).toBe(true);
    expect(isMissingLibrary('Target page, context or browser has been closed')).toBe(false);
    expect(isNotRunnable(null)).toBe(false);
  });
});

describe('the machine', () => {
  it('reads soft limits from /proc/self/limits', () => {
    expect(limitFrom(LIMITS, 'Max processes')).toBe('1400');
    expect(limitFrom(LIMITS, 'Max address space')).toBe('unlimited');
    expect(limitFrom(LIMITS, 'Max open files')).toBeNull();
  });

  it('finds the memory limit file for cgroup v2 and v1', () => {
    expect(memoryLimitFiles('0::/user.slice/user-1001.slice\n')).toEqual(['/sys/fs/cgroup/user.slice/user-1001.slice/memory.max']);
    expect(memoryLimitFiles('0::/\n')).toEqual(['/sys/fs/cgroup/memory.max']);
    expect(memoryLimitFiles('12:cpu,cpuacct:/lve1001\n4:memory:/lve1001\n')).toEqual(['/sys/fs/cgroup/memory/lve1001/memory.limit_in_bytes']);
    expect(memoryLimitFiles('')).toEqual([]);
  });

  it('reads a memory limit in MB, and "no limit" as null', () => {
    expect(memoryLimitMbFrom('2147483648\n')).toBe(2048);
    expect(memoryLimitMbFrom('max\n')).toBeNull();
    expect(memoryLimitMbFrom('9223372036854771712')).toBeNull();
    expect(memoryLimitMbFrom('')).toBeNull();
  });
});

describe('what a page showed', () => {
  it('a bot check: its title or first words, or an almost empty page with a challenge frame', () => {
    expect(looksLikeBotCheck('Just a moment...', '', [])).toBe(true);
    expect(looksLikeBotCheck('Content Rewards', 'Verify you are human by completing the action below.', [])).toBe(true);
    expect(looksLikeBotCheck('', '', ['https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile'])).toBe(true);
  });

  it('a real page is not one, even with a challenge frame inside it', () => {
    expect(looksLikeBotCheck('Example Domain', 'This domain is for use in documentation examples without needing permission.', [])).toBe(false);
    const longPage = 'Make money online. '.repeat(30);
    expect(looksLikeBotCheck('Content Rewards', longPage, ['https://challenges.cloudflare.com/turnstile/v0'])).toBe(false);
  });

  it('never shows a folder path: the known ones get labels, any home folder is hidden', () => {
    const known = [
      ['/home/u100000001/domains/cloudy.vernatix.com/cloudy-data', '<data>'],
      ['/home/u100000001', '<home>'],
    ] as const;
    expect(hidePaths('unpacked into /home/u100000001/domains/cloudy.vernatix.com/cloudy-data/browser/chromium', known)).toBe('unpacked into <data>/browser/chromium');
    expect(hidePaths('spawn /home/u100000001/.cache/x EACCES', known)).toBe('spawn <home>/.cache/x EACCES');
    expect(hidePaths('cannot open /home/u123/elsewhere/lib.so', [])).toBe('cannot open /home/<account>/elsewhere/lib.so');
    expect(hidePaths('C:\\Users\\someone\\AppData\\Local\\Temp\\x', [])).toBe('C:\\Users\\<you>\\AppData\\Local\\Temp\\x');
  });
});

describe('the verdict', () => {
  const started = { started: true, version: '153.0', startSeconds: 2, libraries: 'bundled' as const, unpackedMb: 230 };
  const page = (name: string, extra: object = {}) => ({ name, ok: true, status: 200, title: name, seconds: 1, botCheck: false, error: null, ...extra });

  it('fails when Chrome does not start, and says where it stopped', () => {
    expect(
      conclusionOf({
        chrome: { started: false, version: null, startSeconds: null, libraries: null, unpackedMb: null },
        pages: [],
        memory: null,
        attempts: [{ folder: 'data folder', libraries: 'bundled', step: 'quick start (--version)', outcome: 'failed: libnss3.so missing' }],
      }),
    ).toEqual({ result: 'failed', conclusion: expect.stringContaining('quick start (--version): failed: libnss3.so missing') });
  });

  it('passes when Chrome runs, and says whether contentrewards.com showed a bot check', () => {
    const memory = { chromePeakMb: 280, chromePeakProcesses: 1, nodePeakMb: 90 };
    expect(conclusionOf({ chrome: started, pages: [page('example.com'), page('contentrewards.com')], memory, attempts: [] })).toEqual({
      result: 'ok',
      conclusion: 'Chrome runs on this server, using at most 280 MB, and contentrewards.com loaded without a bot check.',
    });
    expect(conclusionOf({ chrome: started, pages: [page('example.com'), page('contentrewards.com', { botCheck: true })], memory, attempts: [] }).conclusion).toContain('bot check');
    expect(conclusionOf({ chrome: started, pages: [page('example.com', { ok: false, error: 'timeout' })], memory, attempts: [] }).result).toBe('failed');
  });
});
