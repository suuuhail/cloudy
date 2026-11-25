/**
 * Where cloudy-push keeps its settings and the API key (upload-automation-plan.md §6, `login`).
 *
 * - The key is typed (or pasted) by the user into their own terminal, never passed as an argument,
 *   never written to a clip folder, a log or a prompt.
 * - It is stored encrypted for the signed-in Windows user (DPAPI, CurrentUser) in
 *   `%APPDATA%\cloudy-push\key.bin`; only this Windows account can read it back.
 * - CLOUDY_PUSH_HOME points the folder elsewhere (tests).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { API_KEY_PREFIX } from '../../app/packages/shared/src/index';
import { z } from './zod';

export const DEFAULT_BASE_URL = 'https://cloudy.vernatix.com';

export function homeDir(): string {
  const own = process.env.CLOUDY_PUSH_HOME;
  if (own) return own;
  return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'cloudy-push');
}

const configSchema = z.object({
  baseUrl: z.string().url().default(DEFAULT_BASE_URL),
  /** The folder holding one folder per campaign (and `_cloudy/posting-rules.json`). */
  clipsRoot: z.string().default(join(homedir(), 'Downloads', 'clips')),
});
export type Config = z.output<typeof configSchema>;

export function loadConfig(): Config {
  const p = join(homeDir(), 'config.json');
  const raw: unknown = existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {};
  return configSchema.parse(raw);
}

export function saveConfig(cfg: Config): void {
  mkdirSync(homeDir(), { recursive: true });
  writeFileSync(join(homeDir(), 'config.json'), `${JSON.stringify(cfg, null, 2)}\n`);
}

const KEY_FILE = () => join(homeDir(), 'key.bin');

/** Runs a PowerShell snippet with `input` on stdin; the path comes through an environment variable, never the command line. */
function dpapi(script: string, input: string): string {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    input,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, CLOUDY_PUSH_KEY_FILE: KEY_FILE() },
  });
  if (r.status !== 0) throw new Error('Windows could not protect or read the stored key (DPAPI). Run cloudy-push login again');
  return r.stdout;
}

const PROTECT = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $s=[Console]::In.ReadToEnd(); $b=[Text.Encoding]::UTF8.GetBytes($s.Trim()); $e=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [IO.File]::WriteAllBytes($env:CLOUDY_PUSH_KEY_FILE,$e)`;
const UNPROTECT = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $e=[IO.File]::ReadAllBytes($env:CLOUDY_PUSH_KEY_FILE); $b=[Security.Cryptography.ProtectedData]::Unprotect($e,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Text.Encoding]::UTF8.GetString($b))`;

export function looksLikeKey(key: string): boolean {
  return key.startsWith(API_KEY_PREFIX) && /^[A-Za-z0-9_-]{20,200}$/.test(key);
}

export function storeKey(key: string): void {
  if (process.platform !== 'win32') throw new Error('cloudy-push keeps its key with Windows DPAPI: run it on Windows');
  mkdirSync(homeDir(), { recursive: true });
  dpapi(PROTECT, key);
}

export function readKey(): string {
  if (!existsSync(KEY_FILE())) throw new Error('No API key yet. Run `cloudy-push login` in your own terminal and paste the key there');
  const key = dpapi(UNPROTECT, '').trim();
  if (!looksLikeKey(key)) throw new Error('The stored key is not readable. Run `cloudy-push login` again');
  return key;
}

export function forgetKey(): void {
  rmSync(KEY_FILE(), { force: true });
}

/**
 * Reads one line without showing it. In a terminal the characters are not echoed; from a pipe
 * (tests) the first line is read.
 */
export function readSecretLine(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stdout.write(prompt);
    if (!stdin.isTTY) {
      let buf = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (d: string) => (buf += d));
      stdin.on('end', () => resolve(buf.split(/\r?\n/)[0]?.trim() ?? ''));
      stdin.on('error', reject);
      return;
    }
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          resolve(value.trim());
          return;
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false);
          process.stdout.write('\n');
          reject(new Error('Cancelled'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}
