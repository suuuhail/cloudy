/**
 * `npm run setup`: creates or completes `.env` (first-run.md §3).
 *
 * - generates CLOUDCLIPP_KEK (base64, 32 random bytes) and AUTH_SECRET when missing;
 * - detects FFMPEG_PATH / FFPROBE_PATH on PATH when missing;
 * - never overwrites an existing value and never prints a secret.
 *
 * `npm run setup -- --example` rewrites `.env.example` from the config schema.
 */
import { randomBytes } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { parseEnv } from 'node:util';
import { CONFIG_VARS, renderEnvExample } from '../config/schema';
import { REPO_ROOT } from '../config/paths';
import { isMainModule } from './is-main';

const ENV_FILE = join(REPO_ROOT, '.env');
const EXAMPLE_FILE = join(REPO_ROOT, '.env.example');

export function findOnPath(command: string, pathEnv = process.env.PATH ?? process.env.Path ?? ''): string | undefined {
  const exts = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').map((e) => e.toLowerCase()) : [''];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, command + ext);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return undefined;
}

export interface SetupResult {
  created: boolean;
  added: string[];
  kept: string[];
}

export function runSetup(envFile = ENV_FILE): SetupResult {
  const created = !existsSync(envFile);
  let content = created ? renderEnvExample() : readFileSync(envFile, 'utf8');
  const current = parseEnv(content);
  const added: string[] = [];
  const kept: string[] = [];

  const setValue = (name: string, value: string) => {
    const line = `${name}=${value}`;
    const re = new RegExp(`^${name}=.*$`, 'm');
    if (re.test(content)) content = content.replace(re, line);
    else content = content.replace(/\n*$/, '\n') + line + '\n';
    added.push(name);
  };

  const generators: Record<string, () => string | undefined> = {
    CLOUDCLIPP_KEK: () => randomBytes(32).toString('base64'),
    AUTH_SECRET: () => randomBytes(48).toString('base64url'),
    FFMPEG_PATH: () => findOnPath('ffmpeg'),
    FFPROBE_PATH: () => findOnPath('ffprobe'),
  };

  for (const [name, gen] of Object.entries(generators)) {
    const existing = current[name];
    if (existing && existing.trim() !== '') {
      kept.push(name);
      continue;
    }
    const value = gen();
    if (value) setValue(name, value);
  }
  // Make sure every documented variable appears at least once, so the owner sees all options.
  for (const v of CONFIG_VARS) {
    if (!new RegExp(`^#?\\s*${v.name}=`, 'm').test(content)) {
      content = content.replace(/\n*$/, '\n') + `# ${v.description}\n${v.name}=${v.example}\n`;
    }
  }
  writeFileSync(envFile, content, { encoding: 'utf8', mode: 0o600 });
  // `mode` only applies when the file is created: tighten one that already existed.
  try {
    chmodSync(envFile, 0o600);
  } catch {
    // Not supported on this file system: nothing more to do.
  }
  return { created, added, kept };
}

function main(): void {
  if (process.argv.includes('--example')) {
    writeFileSync(EXAMPLE_FILE, renderEnvExample(), 'utf8');
    console.log(`wrote ${EXAMPLE_FILE}`);
    return;
  }
  const res = runSetup();
  console.log(res.created ? `created ${ENV_FILE}` : `updated ${ENV_FILE}`);
  for (const name of res.added) {
    const secret = name === 'CLOUDCLIPP_KEK' || name === 'AUTH_SECRET';
    console.log(`  + ${name}${secret ? ' (generated)' : ' (detected)'}`);
  }
  for (const name of res.kept) console.log(`  = ${name} (kept existing value)`);
  if (!res.added.includes('FFMPEG_PATH') && !res.kept.includes('FFMPEG_PATH')) {
    console.log('  ! ffmpeg was not found on PATH; install it or set FFMPEG_PATH/FFPROBE_PATH in .env');
  }
  if (res.added.includes('CLOUDCLIPP_KEK')) {
    console.log('\nBack up CLOUDCLIPP_KEK somewhere safe and separate from database backups.');
    console.log('If it is lost, every connected channel has to be reconnected.');
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
