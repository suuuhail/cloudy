/**
 * Which ffmpeg and ffprobe Cloudy runs (plan decision D4; docs/adr/0007-bundled-video-tools.md).
 *
 * For each tool, in this order:
 *   1. the path set in FFMPEG_PATH / FFPROBE_PATH;
 *   2. the program an npm package brought: `ffmpeg-static`, `@ffprobe-installer/ffprobe`;
 *   3. the bare name (`ffmpeg`, `ffprobe`), which the system finds on PATH.
 *
 * Hostinger has neither program installed (docs/hosting-facts.md, question 5), so there the two
 * packages are what runs. On a PC where `npm run setup` wrote the two paths into `.env`, step 1
 * decides and nothing changes.
 *
 * The packages are optional dependencies of the repository root. They are loaded by name at run
 * time and stay out of the server bundle: each one finds its program next to its own files.
 */
import { accessSync, chmodSync, constants, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { MediaToolPaths } from './tools';

/** What the lookup needs from the system. Tests replace it. */
export interface ToolLookup {
  /** `require(id)` as seen from this module; throws when the package is not installed. */
  load(id: string): unknown;
  isFile(path: string): boolean;
  /** Makes the file runnable when it is not (an install whose scripts did not run). */
  ensureExecutable(path: string): void;
}

const nodeRequire = createRequire(import.meta.url);

export const systemLookup: ToolLookup = {
  load: (id) => nodeRequire(id) as unknown,
  isFile: (path) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
  ensureExecutable: (path) => {
    if (process.platform === 'win32') return;
    try {
      accessSync(path, constants.X_OK);
    } catch {
      try {
        chmodSync(path, 0o755);
      } catch {
        // Not ours to change: starting the program will fail and say so.
      }
    }
  },
};

/** The path a package says its program is at, when that file exists. */
function programOf(packageName: string, pick: (loaded: unknown) => unknown, lookup: ToolLookup): string | null {
  try {
    const path = pick(lookup.load(packageName));
    if (typeof path !== 'string' || path === '' || !lookup.isFile(path)) return null;
    lookup.ensureExecutable(path);
    return path;
  } catch {
    // Not installed, a platform the package has no program for, or a download that failed.
    return null;
  }
}

/** The ffmpeg that `ffmpeg-static` installed, or null. (The package exports the path itself.) */
export function bundledFfmpegPath(lookup: ToolLookup = systemLookup): string | null {
  return programOf('ffmpeg-static', (loaded) => loaded, lookup);
}

/** The ffprobe that `@ffprobe-installer/ffprobe` installed, or null. (It exports `{ path, version, url }`.) */
export function bundledFfprobePath(lookup: ToolLookup = systemLookup): string | null {
  return programOf('@ffprobe-installer/ffprobe', (loaded) => (typeof loaded === 'object' && loaded !== null ? (loaded as { path?: unknown }).path : undefined), lookup);
}

/** The two settings of the environment that name the programs (`Config` has both). */
export interface ConfiguredToolPaths {
  FFMPEG_PATH?: string | undefined;
  FFPROBE_PATH?: string | undefined;
}

/** The programs to run: what is configured, else what the packages brought, else the bare names. */
export function resolveMediaToolPaths(configured: ConfiguredToolPaths, lookup: ToolLookup = systemLookup): MediaToolPaths {
  return {
    ffmpegPath: configured.FFMPEG_PATH ?? bundledFfmpegPath(lookup) ?? 'ffmpeg',
    ffprobePath: configured.FFPROBE_PATH ?? bundledFfprobePath(lookup) ?? 'ffprobe',
  };
}
