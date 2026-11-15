/**
 * Which ffmpeg / ffprobe the media service runs (media/bundled-tools.ts), and what an upload says
 * when ffprobe cannot be started. No database and no real ffmpeg are needed.
 */
import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bundledFfmpegPath, bundledFfprobePath, resolveMediaToolPaths, systemLookup, type ToolLookup } from '../../src/media/bundled-tools';
import { MediaError } from '../../src/media/errors';
import { probeVideo } from '../../src/media/probe';

interface FakeSystem extends ToolLookup {
  loaded: string[];
  madeExecutable: string[];
}

/** A system where `packages` are installed (name -> what require() returns) and `files` exist. */
function fakeSystem(packages: Record<string, unknown>, files: readonly string[]): FakeSystem {
  const loaded: string[] = [];
  const madeExecutable: string[] = [];
  return {
    loaded,
    madeExecutable,
    load: (id) => {
      loaded.push(id);
      if (!(id in packages)) throw new Error(`Cannot find module '${id}'`);
      return packages[id];
    },
    isFile: (path) => files.includes(path),
    ensureExecutable: (path) => {
      madeExecutable.push(path);
    },
  };
}

const FFMPEG = '/srv/node_modules/ffmpeg-static/ffmpeg';
const FFPROBE = '/srv/node_modules/@ffprobe-installer/linux-x64/ffprobe';
const BOTH = { 'ffmpeg-static': FFMPEG, '@ffprobe-installer/ffprobe': { path: FFPROBE, version: '6.0', url: 'https://example.test' } };

describe('resolveMediaToolPaths', () => {
  it('runs the programs the npm packages brought when nothing is configured (Hostinger)', () => {
    const sys = fakeSystem(BOTH, [FFMPEG, FFPROBE]);
    expect(resolveMediaToolPaths({}, sys)).toEqual({ ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
    // The packages' programs are made runnable when an install left them without the right to run.
    expect(sys.madeExecutable.sort()).toEqual([FFMPEG, FFPROBE].sort());
  });

  it('a configured path wins, and the package is not even loaded for it', () => {
    const sys = fakeSystem(BOTH, [FFMPEG, FFPROBE]);
    const paths = resolveMediaToolPaths({ FFMPEG_PATH: 'C:\\tools\\ffmpeg.exe', FFPROBE_PATH: 'C:\\tools\\ffprobe.exe' }, sys);
    expect(paths).toEqual({ ffmpegPath: 'C:\\tools\\ffmpeg.exe', ffprobePath: 'C:\\tools\\ffprobe.exe' });
    expect(sys.loaded).toEqual([]);
  });

  it('mixes: one configured, the other bundled', () => {
    const sys = fakeSystem(BOTH, [FFMPEG, FFPROBE]);
    expect(resolveMediaToolPaths({ FFMPEG_PATH: '/usr/bin/ffmpeg' }, sys)).toEqual({ ffmpegPath: '/usr/bin/ffmpeg', ffprobePath: FFPROBE });
    expect(sys.loaded).toEqual(['@ffprobe-installer/ffprobe']);
  });

  it('falls back to the bare names, found on PATH, when no package is installed', () => {
    expect(resolveMediaToolPaths({}, fakeSystem({}, []))).toEqual({ ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' });
  });

  it('falls back to the bare name when a package is installed but its program is not (a failed download)', () => {
    const sys = fakeSystem(BOTH, [FFPROBE]);
    expect(resolveMediaToolPaths({}, sys)).toEqual({ ffmpegPath: 'ffmpeg', ffprobePath: FFPROBE });
    expect(sys.madeExecutable).toEqual([FFPROBE]);
  });

  it('falls back to the bare name when the package has no program for this platform', () => {
    const sys = fakeSystem({ 'ffmpeg-static': null, '@ffprobe-installer/ffprobe': { version: '6.0' } }, [FFMPEG, FFPROBE]);
    expect(resolveMediaToolPaths({}, sys)).toEqual({ ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' });
    expect(sys.madeExecutable).toEqual([]);
  });
});

describe('bundled program lookup', () => {
  it('reads the path ffmpeg-static exports, and the path field of the ffprobe package', () => {
    const sys = fakeSystem(BOTH, [FFMPEG, FFPROBE]);
    expect(bundledFfmpegPath(sys)).toBe(FFMPEG);
    expect(bundledFfprobePath(sys)).toBe(FFPROBE);
  });

  it('ignores an empty or non-text path', () => {
    const sys = fakeSystem({ 'ffmpeg-static': '', '@ffprobe-installer/ffprobe': { path: 42 } }, ['']);
    expect(bundledFfmpegPath(sys)).toBeNull();
    expect(bundledFfprobePath(sys)).toBeNull();
  });

  it('this repository: the real lookup either finds a program that exists or says null', async () => {
    for (const found of [bundledFfmpegPath(), bundledFfprobePath()]) {
      if (found !== null) expect((await stat(found)).isFile()).toBe(true);
    }
  });
});

describe('systemLookup.ensureExecutable', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it.skipIf(process.platform === 'win32')('gives a program that cannot run the right to run (npm install without scripts)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'cloudy-tool-'));
    const program = join(dir, 'ffprobe');
    await writeFile(program, '#!/bin/sh\nexit 0\n');
    await chmod(program, 0o644);
    systemLookup.ensureExecutable(program);
    expect((await stat(program)).mode & 0o100).toBe(0o100);
  });

  it('leaves a missing file alone and does not throw', () => {
    expect(() => systemLookup.ensureExecutable(join(tmpdir(), 'cloudy-no-such-program-4c1e'))).not.toThrow();
  });
});

describe('uploading a video when ffprobe cannot start', () => {
  it('says the server tools are the problem, not that the video is damaged, and shows no path', async () => {
    const missing = join(tmpdir(), 'cloudy-no-such-ffprobe-9f3a');
    // The file is never read: starting ffprobe fails first.
    const err = await probeVideo({ ffmpegPath: 'unused', ffprobePath: missing }, 'unused.mp4').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MediaError);
    const media = err as MediaError;
    expect(media.code).toBe('media_tools_unavailable');
    expect(media.status).toBe(503);
    expect(media.message).toMatch(/video tools/i);
    expect(media.message).not.toContain('cloudy-no-such-ffprobe');
    expect(media.message).not.toMatch(/damaged/i);
  });
});
