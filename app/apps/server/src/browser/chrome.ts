/**
 * Starting Chrome for Cloudy's browser work: the Chrome-on-Hostinger plan (option A of the
 * Content Rewards browser plans, chosen by the owner 2026-11-17). Which Chrome, in this order:
 *
 *   1. BROWSER_CDP_URL: a Chrome running elsewhere, reached over the network (option B, a rented
 *      browser). Not in use; it is here so the browser can be swapped without changing the rest;
 *   2. BROWSER_EXECUTABLE_PATH: a Chrome on this computer (on a PC, the installed one);
 *   3. the Chrome that `@sparticuz/chromium` brings: a headless Chrome built to run on servers
 *      that have no browser libraries (Linux x64 only, so Hostinger). It is unpacked into a folder
 *      of the data folder the first time, and found there afterwards.
 *
 * Both packages are optional dependencies of the repository root, loaded by name at run time and
 * kept out of the bundles: the Chromium package finds its packed files next to its own code.
 *
 * Nothing here signs in anywhere, and nothing makes the browser look like anything but what it is.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Browser } from 'playwright-core';

const nodeRequire = createRequire(import.meta.url);

/** The package that brings the server Chrome. Its types are not installed in app/, so it is loaded by a name in a variable. */
const SERVER_CHROMIUM = '@sparticuz/chromium';

/** What `@sparticuz/chromium` exports (version 153). */
interface ServerChromiumModule {
  default: {
    /** Chrome flags for servers without a screen, GPU or sandbox (includes `--single-process`). */
    readonly args: string[];
    /** Unpacks Chrome, its fonts and its graphics library into the temporary folder; returns Chrome's path. */
    executablePath(input?: string): Promise<string>;
  };
  /** Unpacks one packed file into the temporary folder. */
  inflate(filePath: string): Promise<string>;
  /** Points the library path (and fonts) at the packed libraries once they are unpacked. */
  setupLambdaEnvironment(baseLibPath: string): void;
}

async function serverChromium(): Promise<ServerChromiumModule> {
  return (await import(SERVER_CHROMIUM)) as ServerChromiumModule;
}

/** The `bin` folder of the package: Chrome, fonts, graphics library and system libraries, each packed. */
function serverChromiumBin(): string {
  return join(dirname(nodeRequire.resolve(SERVER_CHROMIUM)), '..', 'bin');
}

export type ChromeSource =
  | { kind: 'remote'; url: string }
  | { kind: 'local'; path: string }
  | { kind: 'bundled' }
  | { kind: 'none'; reason: string };

/** Which Chrome to use, from the environment (see the top of this file). */
export function chromeSourceFrom(env: Readonly<Record<string, string | undefined>>, platform: string = process.platform, arch: string = process.arch): ChromeSource {
  const url = env.BROWSER_CDP_URL?.trim();
  if (url) return { kind: 'remote', url };
  const path = env.BROWSER_EXECUTABLE_PATH?.trim();
  if (path) return { kind: 'local', path };
  if (platform === 'linux' && arch === 'x64') return { kind: 'bundled' };
  return { kind: 'none', reason: `The bundled Chrome is for Linux x64 only, and this is ${platform} ${arch}. Set BROWSER_EXECUTABLE_PATH to an installed Chrome.` };
}

/**
 * The package unpacks into the system's temporary folder, so this process's temporary folder
 * becomes `folder` (Chrome then keeps its own temporary files there too). Linux reads TMPDIR and
 * Windows TEMP and TMP: all three are set, so nothing lands in the system's own temporary folder.
 */
function useTemporaryFolder(folder: string): void {
  mkdirSync(folder, { recursive: true });
  process.env.TMPDIR = folder;
  process.env.TMP = folder;
  process.env.TEMP = folder;
}

/** Unpacks the bundled Chrome into `folder`, or finds it there from an earlier run. Returns its path. */
export async function unpackBundledChrome(folder: string): Promise<string> {
  useTemporaryFolder(folder);
  const mod = await serverChromium();
  return mod.default.executablePath(serverChromiumBin());
}

/**
 * Makes Chrome use the system libraries packed with it (built for Amazon Linux 2023, glibc 2.34)
 * instead of the server's own: for a server that lacks some of them. Call after
 * unpackBundledChrome(folder); it affects every Chrome this process starts afterwards.
 */
export async function useBundledLibraries(folder: string): Promise<void> {
  useTemporaryFolder(folder);
  const mod = await serverChromium();
  await mod.inflate(join(serverChromiumBin(), 'al2023.tar.br'));
  mod.setupLambdaEnvironment(join(folder, 'al2023', 'lib'));
}

export interface StartAnswer {
  ok: boolean;
  /** What Chrome printed: its name and version. */
  version: string | null;
  error: string | null;
}

/** Starts Chrome only to print its version: a quick check that it can run here at all. */
export function chromeVersion(path: string, timeoutMs = 20_000): StartAnswer {
  const res = spawnSync(path, ['--version'], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  if (res.error) return { ok: false, version: null, error: res.error.message };
  const out = (res.stdout ?? '').trim();
  if (res.status === 0 && out !== '') return { ok: true, version: out, error: null };
  return { ok: false, version: null, error: (res.stderr ?? '').trim() || `it stopped with exit code ${String(res.status)}` };
}

/** True when a start failed because the server lacks a library Chrome needs. */
export function isMissingLibrary(error: string | null): boolean {
  return error !== null && /error while loading shared libraries|cannot open shared object file/i.test(error);
}

/** True when a start failed because the folder does not allow running programs. */
export function isNotRunnable(error: string | null): boolean {
  return error !== null && /\bEACCES\b|permission denied/i.test(error);
}

/** Starts a headless Chrome on this computer: the bundled one with the server flags, or an installed one as it is. */
export async function launchChrome(kind: 'bundled' | 'local', path: string, timeoutMs: number): Promise<Browser> {
  const { chromium } = await import('playwright-core');
  const args = kind === 'bundled' ? (await serverChromium()).default.args : [];
  return chromium.launch({ executablePath: path, args, headless: true, timeout: timeoutMs });
}

/** Connects to a Chrome running elsewhere (BROWSER_CDP_URL). */
export async function connectChrome(url: string, timeoutMs: number): Promise<Browser> {
  const { chromium } = await import('playwright-core');
  return chromium.connectOverCDP(url, { timeout: timeoutMs });
}
