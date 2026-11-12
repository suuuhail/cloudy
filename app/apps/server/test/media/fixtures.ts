/**
 * Media fixtures generated at test time with ffmpeg (lavfi test sources) and sharp, into a fresh
 * temp directory per test file. Only the requested fixtures are generated.
 *
 *   const fx = await makeMediaFixtures(['h264', 'png']);
 *   fx.path('h264')   // absolute path
 *   await fx.cleanup();
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from '../../src/media/sharp';
import { readEnvSources } from '../../src/config/index';
import { runTool, type MediaToolPaths } from '../../src/media/tools';

export function mediaToolPaths(): MediaToolPaths {
  const env = readEnvSources();
  return { ffmpegPath: env.FFMPEG_PATH || 'ffmpeg', ffprobePath: env.FFPROBE_PATH || 'ffprobe' };
}

const SINE = (sec: number, rate = 48000) => ['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=${rate}:duration=${sec}`];
const SRC = (w: number, h: number, fps: number, sec: number) => ['-f', 'lavfi', '-i', `testsrc2=size=${w}x${h}:rate=${fps}:duration=${sec}`];
const X264 = ['-c:v', 'libx264', '-preset', 'superfast', '-profile:v', 'high', '-pix_fmt', 'yuv420p'];
const AAC = ['-c:a', 'aac', '-b:a', '96k'];

/** ffmpeg arguments (after the global flags) per video fixture; the output path is appended. */
const VIDEO_SPECS = {
  /** 1080x1920 H.264 High / AAC 48 kHz, 4 s, faststart MP4: passes Instagram reels and YouTube. */
  h264: { ext: 'mp4', args: [...SRC(1080, 1920, 30, 4), ...SINE(4), ...X264, ...AAC, '-shortest', '-movflags', '+faststart'] },
  /** 720x1280 HEVC 8-bit SDR / AAC, 3.5 s. */
  hevc: {
    ext: 'mp4',
    args: [...SRC(720, 1280, 30, 3.5), ...SINE(3.5), '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=error', '-tag:v', 'hvc1', ...AAC, '-shortest'],
  },
  /** 720x1280 HEVC Main 10, PQ (smpte2084) / BT.2020: HDR. */
  hdr: {
    ext: 'mp4',
    args: [
      ...SRC(720, 1280, 30, 3.5),
      ...SINE(3.5),
      '-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p10le',
      '-x265-params', 'log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc',
      '-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc', '-tag:v', 'hvc1',
      ...AAC, '-shortest',
    ],
  },
  /** H.264 / AAC in Matroska: codecs comply, container does not (remux path). */
  mkv: { ext: 'mkv', args: [...SRC(640, 360, 30, 3.5), ...SINE(3.5), ...X264, ...AAC, '-shortest', '-f', 'matroska'] },
  /** VP9 / Opus WebM. */
  webm: {
    ext: 'webm',
    args: [...SRC(640, 360, 30, 3.5), ...SINE(3.5), '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '500k', '-c:a', 'libopus', '-shortest'],
  },
  /** H.264 with 96 kHz AAC audio: only the audio needs re-encoding for Instagram. */
  hiAudio: { ext: 'mp4', args: [...SRC(720, 1280, 30, 3.5), ...SINE(3.5, 96000), ...X264, ...AAC, '-ar', '96000', '-shortest'] },
  /** 120 fps H.264. */
  fast: { ext: 'mp4', args: [...SRC(640, 360, 120, 3.5), ...SINE(3.5), ...X264, ...AAC, '-shortest'] },
  /** 2 s clip (too short for a reel). */
  short: { ext: 'mp4', args: [...SRC(640, 360, 30, 2), ...SINE(2), ...X264, ...AAC, '-shortest'] },
  /** 2560x1440 H.264 (wider than Instagram's 1920 px). */
  wide: { ext: 'mp4', args: [...SRC(2560, 1440, 30, 3.2), ...SINE(3.2), ...X264, ...AAC, '-shortest'] },
  /** 2160x1080 stored, no rotation yet (input for `rotated`). */
  rotSrc: { ext: 'mp4', args: [...SRC(2160, 1080, 30, 3.5), ...X264] },
} as const;

const IMAGE_SPECS = ['png', 'wideJpeg', 'tallJpeg', 'tinyJpeg', 'exifJpeg', 'squareJpeg', 'noiseJpeg', 'gif', 'webp'] as const;

export type VideoFixture = keyof typeof VIDEO_SPECS | 'rotated';
export type ImageFixture = (typeof IMAGE_SPECS)[number];
export type FixtureName = VideoFixture | ImageFixture | 'text';

export interface MediaFixtures {
  dir: string;
  tools: MediaToolPaths;
  path(name: FixtureName): string;
  cleanup(): Promise<void>;
}

async function makeImage(name: ImageFixture, out: string): Promise<void> {
  const solid = (width: number, height: number, color = { r: 40, g: 120, b: 200 }) => sharp({ create: { width, height, channels: 3, background: color } });
  switch (name) {
    case 'png':
      await solid(1200, 1200).png().toFile(out);
      return;
    case 'wideJpeg': // 2.5:1 and wider than 1440 px
      await solid(2000, 800).jpeg({ quality: 90 }).toFile(out);
      return;
    case 'tallJpeg': // 9:16
      await solid(1080, 1920).jpeg({ quality: 90 }).toFile(out);
      return;
    case 'tinyJpeg':
      await solid(200, 200).jpeg().toFile(out);
      return;
    case 'squareJpeg':
      await solid(1080, 1080).jpeg().toFile(out);
      return;
    case 'exifJpeg': // stored 1500x1000 (3:2), EXIF orientation 6 -> displayed 1000x1500 (2:3)
      await solid(1500, 1000).jpeg().withMetadata({ orientation: 6 }).toFile(out);
      return;
    case 'noiseJpeg': {
      // Incompressible content: large file for the size-cap tests (~1 MB).
      const w = 640;
      const h = 640;
      const raw = Buffer.alloc(w * h * 3);
      for (let i = 0; i < raw.length; i++) raw[i] = (Math.imul(i, 2654435761) >>> 13) & 0xff;
      await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 100 }).toFile(out);
      return;
    }
    case 'gif':
      await solid(64, 64).gif().toFile(out);
      return;
    case 'webp':
      await solid(800, 1000).webp().toFile(out);
      return;
  }
}

export async function makeMediaFixtures(names: readonly FixtureName[]): Promise<MediaFixtures> {
  const dir = await mkdtemp(join(tmpdir(), 'cc-media-fx-'));
  const tools = mediaToolPaths();
  const files = new Map<FixtureName, string>();
  const ffmpeg = (args: readonly string[], out: string) =>
    runTool(tools.ffmpegPath, ['-hide_banner', '-nostdin', '-v', 'error', '-y', ...args, out], { timeoutMs: 120_000 });

  const wanted = new Set<FixtureName>(names);
  if (wanted.has('rotated')) wanted.add('rotSrc');
  for (const name of wanted) {
    if (name === 'rotated' || name === 'text') continue;
    if (name in VIDEO_SPECS) {
      const spec = VIDEO_SPECS[name as keyof typeof VIDEO_SPECS];
      const out = join(dir, `${name}.${spec.ext}`);
      await ffmpeg(spec.args, out);
      files.set(name, out);
    } else {
      const ext = name === 'png' ? 'png' : name === 'gif' ? 'gif' : name === 'webp' ? 'webp' : 'jpg';
      const out = join(dir, `${name}.${ext}`);
      await makeImage(name as ImageFixture, out);
      files.set(name, out);
    }
  }
  if (wanted.has('rotated')) {
    const out = join(dir, 'rotated.mp4');
    // Display matrix: rotate 90 degrees (a phone recording held upright).
    await runTool(tools.ffmpegPath, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-display_rotation', '90', '-i', files.get('rotSrc') ?? '', '-c', 'copy', out], {
      timeoutMs: 60_000,
    });
    files.set('rotated', out);
  }
  if (wanted.has('text')) {
    const out = join(dir, 'notes.txt');
    await writeFile(out, 'hello, this is not a media file\n'.repeat(40));
    files.set('text', out);
  }
  return {
    dir,
    tools,
    path(name) {
      const p = files.get(name);
      if (!p) throw new Error(`fixture ${name} was not generated`);
      return p;
    },
    async cleanup() {
      await rm(dir, { recursive: true, force: true });
    },
  };
}
