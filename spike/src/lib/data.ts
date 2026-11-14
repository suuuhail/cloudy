/**
 * Where the test app keeps its notes: boot log, cron run log, markers.
 *
 * Hostinger overwrites `hbuilds/` and `public_html` on every deploy, so real Cloudy data must
 * live somewhere else. This module tries two candidate folders and leaves a marker file in each.
 * A marker written by an older build that is still there after a deploy proves the folder survives.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile, statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type Json = Record<string, unknown>;

/** Folder of the running file: `dist/` on the server, the source folder under `npm run dev`. */
export const bundleDir: string = import.meta.dirname;

export function nowIso(): string {
  return new Date().toISOString();
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function readBuildInfo(): Json | null {
  try {
    return JSON.parse(readFileSync(path.join(bundleDir, 'build-info.json'), 'utf8')) as Json;
  } catch {
    return null;
  }
}

/** Identifies the deployed build (its build time), or "dev" when run from source. */
export const buildId: string = (() => {
  const info = readBuildInfo();
  return typeof info?.builtAt === 'string' ? info.builtAt : 'dev';
})();

export interface HostingerPaths {
  /** `~/domains/<domain>` */
  domainDir: string;
  /** The stable path of the live app, which cron commands should use. */
  appDir: string;
  /** Where Hostinger keeps the environment variables set in hPanel. */
  envFile: string;
}

/** Works out the Hostinger folder layout from where this file runs. Null anywhere else. */
export function hostingerPaths(): HostingerPaths | null {
  for (const dir of [bundleDir, process.cwd()]) {
    const normalised = dir.split(path.sep).join('/');
    const at = normalised.indexOf('/hbuilds/');
    if (at > 0) {
      const domainDir = normalised.slice(0, at);
      return {
        domainDir,
        appDir: `${domainDir}/hbuilds/current/nodejs`,
        envFile: `${domainDir}/hbuilds/config/.env`,
      };
    }
  }
  return null;
}

export interface DataDir {
  source: 'DATA_DIR' | 'home' | 'domain';
  path: string;
}

/** With DATA_DIR set (local runs) only that folder is used. On Hostinger both candidates are tested. */
export function candidateDataDirs(): DataDir[] {
  const fromEnv = process.env.DATA_DIR?.trim();
  if (fromEnv) return [{ source: 'DATA_DIR', path: path.resolve(fromEnv) }];
  // The domain folder comes first. Measured on Hostinger (2026-11-12): the web app's home folder
  // is the domain folder, but a cron job's home is the account folder above it, so "home" means
  // two different places. The domain folder is worked out from where the code runs, which is the
  // same for both, so the web app and cron share one data folder.
  const dirs: DataDir[] = [];
  const hostinger = hostingerPaths();
  if (hostinger) dirs.push({ source: 'domain', path: path.join(hostinger.domainDir, 'cloudy-data') });
  const home = path.join(os.homedir(), 'cloudy-data');
  if (!dirs.some((d) => d.path === home)) dirs.push({ source: 'home', path: home });
  return dirs;
}

export interface DataDirStatus extends DataDir {
  writable: boolean;
  error?: string;
  marker?: Json;
  /** True when the marker was written by an earlier build: the folder outlived a deploy. */
  survivedDeploy?: boolean;
}

export function checkDataDir(dir: DataDir): DataDirStatus {
  try {
    mkdirSync(dir.path, { recursive: true, mode: 0o700 });
    const markerPath = path.join(dir.path, 'spike-marker.json');
    if (!existsSync(markerPath)) {
      try {
        writeFileSync(markerPath, JSON.stringify({ createdAt: nowIso(), createdByBuild: buildId, pid: process.pid }), { flag: 'wx' });
      } catch (err) {
        // Another process created it between the check and the write: that is fine.
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
    const probe = path.join(dir.path, `.write-test-${process.pid}`);
    writeFileSync(probe, 'x');
    unlinkSync(probe);
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as Json;
    return { ...dir, writable: true, marker, survivedDeploy: marker.createdByBuild !== buildId };
  } catch (err) {
    return { ...dir, writable: false, error: errorMessage(err) };
  }
}

let primary: string | null | undefined;

/** The first candidate folder we can write to, or null if none works. */
export function primaryDataDir(): string | null {
  if (primary !== undefined) return primary;
  primary = null;
  for (const dir of candidateDataDirs()) {
    if (checkDataDir(dir).writable) {
      primary = dir.path;
      break;
    }
  }
  return primary;
}

/** Appends one JSON line. Synchronous on purpose: it must also work inside a signal handler. */
export function appendJsonl(file: string, record: Json): boolean {
  const dir = primaryDataDir();
  if (!dir) return false;
  try {
    appendFileSync(path.join(dir, file), `${JSON.stringify(record)}\n`);
    return true;
  } catch {
    return false;
  }
}

export async function readJsonl(file: string): Promise<Json[]> {
  const dir = primaryDataDir();
  if (!dir) return [];
  let text: string;
  try {
    text = await readFile(path.join(dir, file), 'utf8');
  } catch {
    return [];
  }
  const records: Json[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line) as Json);
    } catch {
      // A line cut short by a killed process: skip it.
    }
  }
  return records;
}

export function writeJson(file: string, value: Json): void {
  const dir = primaryDataDir();
  if (!dir) return;
  try {
    writeFileSync(path.join(dir, file), JSON.stringify(value));
  } catch {
    // Reported by the data-folder check.
  }
}

export function readJson(file: string): Json | null {
  const dir = primaryDataDir();
  if (!dir) return null;
  try {
    return JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as Json;
  } catch {
    return null;
  }
}

export function removeFile(dir: string, file: string): boolean {
  try {
    unlinkSync(path.join(dir, file));
    return true;
  } catch {
    return false;
  }
}

export async function diskSpace(dir: string): Promise<Json | null> {
  try {
    const s = await statfs(dir);
    const gb = (blocks: number): number => Math.round(((blocks * s.bsize) / 1024 ** 3) * 10) / 10;
    return { totalGb: gb(s.blocks), freeGb: gb(s.bavail), inodesTotal: s.files, inodesFree: s.ffree };
  } catch {
    return null;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function str(record: Json, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

export function num(record: Json, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
