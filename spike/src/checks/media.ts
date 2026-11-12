/**
 * Media checks: does sharp (images) load and run, and is there an FFmpeg we can use (video)?
 * Both decide plan decision D4: fix videos on the server, or only check them.
 */
import { execFile } from 'node:child_process';
import { randomBytes, randomFillSync } from 'node:crypto';
import { existsSync } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { errorMessage, primaryDataDir, type Json } from '../lib/data';

export async function imageCheck(): Promise<Json> {
  let sharp: (typeof import('sharp'))['default'];
  try {
    const mod = await import('sharp');
    sharp = mod.default;
  } catch (err) {
    return { ok: false, loadError: errorMessage(err).split('\n')[0] };
  }
  try {
    const width = 2000;
    const height = 2000;
    const noise = Buffer.alloc(width * height * 3);
    randomFillSync(noise);
    const source = { raw: { width, height, channels: 3 as const } };

    let started = Date.now();
    const jpeg = await sharp(noise, source).resize(1080).jpeg({ quality: 80 }).toBuffer();
    const resizeToJpegMs = Date.now() - started;
    started = Date.now();
    const webp = await sharp(noise, source).resize(1080).webp({ quality: 80 }).toBuffer();
    const resizeToWebpMs = Date.now() - started;
    const meta = await sharp(jpeg).metadata();

    const formats = Object.fromEntries(
      // "heif" covers AVIF and HEIC.
      (['jpeg', 'png', 'webp', 'gif', 'heif', 'tiff'] as const).map((name) => {
        const f = sharp.format[name];
        return [name, { read: f.input.buffer, write: f.output.buffer }];
      }),
    );
    return {
      ok: meta.width === 1080 && meta.format === 'jpeg',
      versions: sharp.versions,
      threads: sharp.concurrency(),
      source: `${width}x${height} noise`,
      resizeToJpegMs,
      resizeToWebpMs,
      jpegKb: Math.round(jpeg.length / 1024),
      webpKb: Math.round(webp.length / 1024),
      formats,
    };
  } catch (err) {
    return { ok: false, runError: errorMessage(err) };
  }
}

interface RunResult {
  ok: boolean;
  code: number | null;
  signal: string | null;
  ms: number;
  stdout: string;
  stderr: string;
  error?: string;
}

function run(command: string, args: string[], timeoutMs: number): Promise<RunResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const failure = err as (Error & { code?: number | string; signal?: string }) | null;
      resolve({
        ok: failure === null,
        code: failure === null ? 0 : typeof failure.code === 'number' ? failure.code : null,
        signal: failure?.signal ?? null,
        ms: Date.now() - started,
        stdout: stdout.slice(0, 20_000),
        stderr: stderr.slice(-2000),
        ...(failure ? { error: typeof failure.code === 'string' ? failure.code : failure.message.split('\n')[0] } : {}),
      });
    });
  });
}

let benchRunning = false;

export async function ffmpegCheck(bench: boolean): Promise<Json> {
  const childProcess = await run(process.execPath, ['--version'], 10_000);

  const candidates: Array<{ source: string; path: string }> = [];
  if (process.env.FFMPEG_PATH) candidates.push({ source: 'FFMPEG_PATH', path: process.env.FFMPEG_PATH });
  candidates.push({ source: 'PATH', path: 'ffmpeg' }, { source: 'system', path: '/usr/bin/ffmpeg' }, { source: 'system', path: '/usr/local/bin/ffmpeg' });
  let staticNote = 'not installed';
  try {
    const mod = await import('ffmpeg-static');
    const binary = mod.default as unknown;
    if (typeof binary === 'string' && existsSync(binary)) {
      candidates.push({ source: 'ffmpeg-static', path: binary });
      staticNote = 'binary present';
    } else {
      staticNote = 'package present, binary missing (its download did not run)';
    }
  } catch (err) {
    staticNote = `not available: ${errorMessage(err).split('\n')[0]}`;
  }

  const found: Json[] = [];
  let usable: string | null = null;
  for (const candidate of candidates) {
    if (candidate.path.startsWith('/') && !existsSync(candidate.path)) {
      found.push({ ...candidate, runs: false, error: 'no such file' });
      continue;
    }
    const version = await run(candidate.path, ['-version'], 10_000);
    found.push({
      ...candidate,
      runs: version.ok,
      ...(version.ok ? { version: version.stdout.split('\n')[0] } : { error: version.error, signal: version.signal }),
    });
    if (version.ok && usable === null) usable = candidate.path;
  }

  const result: Json = {
    childProcessWorks: childProcess.ok,
    ...(childProcess.ok ? {} : { childProcessError: childProcess.error }),
    ffmpegStatic: staticNote,
    candidates: found,
    usable,
    ffprobeOnPath: (await run('ffprobe', ['-version'], 10_000)).ok,
  };
  if (usable === null) return { ok: false, ...result };

  const encoders = await run(usable, ['-hide_banner', '-encoders'], 10_000);
  result.encoders = { libx264: /\blibx264\b/.test(encoders.stdout), aac: /\baac\b/.test(encoders.stdout) };

  if (bench) {
    if (benchRunning) return { ok: true, ...result, bench: 'another benchmark is already running' };
    // Only inside our own folder. A shared temp folder is somewhere another account could have
    // planted a link under the name we are about to write.
    const dataDir = primaryDataDir();
    if (dataDir === null) return { ok: true, ...result, bench: 'skipped: no data folder of our own to write the test clip to' };
    benchRunning = true;
    const out = path.join(dataDir, `spike-bench-${process.pid}-${randomBytes(6).toString('hex')}.mp4`);
    try {
      // 5 seconds of generated 720p video and a tone, encoded the way Cloudy would normalise a Short.
      const seconds = 5;
      const encode = await run(
        usable,
        [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-f', 'lavfi', '-i', `testsrc2=duration=${seconds}:size=1280x720:rate=30`,
          '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
          '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-threads', '2',
          '-c:a', 'aac', '-movflags', '+faststart', out,
        ],
        120_000,
      );
      let bytes = 0;
      try {
        bytes = (await stat(out)).size;
      } catch {
        // No output file: the encode failed, reported below.
      }
      result.bench = {
        ok: encode.ok && bytes > 0,
        clipSeconds: seconds,
        encodeMs: encode.ms,
        speed: encode.ok ? `${Math.round((seconds * 10_000) / encode.ms) / 10}x real time` : null,
        outputKb: Math.round(bytes / 1024),
        ...(encode.ok ? {} : { error: encode.error, signal: encode.signal, stderr: encode.stderr }),
      };
    } finally {
      benchRunning = false;
      await unlink(out).catch(() => undefined);
    }
  }
  return { ok: true, ...result };
}
