/**
 * Media fixes (first-run.md §10). One rendition per (asset, profile) applies every fix that profile's
 * rules need:
 *
 * - images -> the profile's first accepted format (JPEG for Instagram), sRGB, quality 90, EXIF
 *   orientation baked in, downscaled to the max width, and padded (white) to the nearest allowed
 *   aspect ratio when outside the range. Quality steps down only if the file is still too large.
 * - video  -> remux only when every stream already complies (copy into a faststart MP4); otherwise
 *   H.264 High / yuv420p / AAC 48 kHz / faststart MP4, HDR tone-mapped to SDR, fps capped, scaled to
 *   fit the max width, peak bitrate capped. A compliant video stream is copied even when the audio
 *   has to be re-encoded.
 *
 * ffmpeg runs through `runTool` (argument array, no shell, timeout, abort signal).
 */
import { rm, stat, writeFile } from 'node:fs/promises';
import sharp, { IMAGE_FIX_TIMEOUT_SECONDS, MAX_IMAGE_PIXELS } from './sharp';
import { displaySize, type ImageProbe, type ImageRules, type VideoProbe, type VideoRules } from '@cloudclipp/shared';
import { imageFixTarget, planVideoFix, type VideoFixPlan } from '@cloudclipp/shared/media-extra/rules';
import { MediaError } from './errors';
import { runTool, type MediaToolCapabilities, type MediaToolPaths } from './tools';

export const IMAGE_FIX_QUALITY = 90;
const IMAGE_MIN_QUALITY = 70;
const PAD_BACKGROUND = { r: 255, g: 255, b: 255, alpha: 1 } as const;

// =================================================================================================
// Images
// =================================================================================================

export interface ImageTarget {
  width: number;
  height: number;
  /** True when the canvas adds padding to reach an allowed aspect ratio. */
  padded: boolean;
}

/**
 * Output canvas for an image of display size `w`×`h` under `rules`: pad to the nearest allowed
 * aspect ratio (when outside and the policy is fixable), then downscale to the max width (when the
 * policy is fixable). Never upscales.
 */
export function computeImageTarget(w: number, h: number, rules: ImageRules): ImageTarget {
  let cw = w;
  let ch = h;
  let padded = false;
  const aspect = rules.aspect && rules.outsideAspect === 'fixable' ? rules.aspect : undefined;
  if (aspect) {
    const r = w / h;
    if (r < aspect.min) {
      cw = h * aspect.min;
      padded = true;
    } else if (r > aspect.max) {
      ch = w / aspect.max;
      padded = true;
    }
  }
  const maxW = rules.maxWidth !== undefined && rules.overMaxWidth === 'fixable' ? rules.maxWidth : Number.POSITIVE_INFINITY;
  const s = Math.min(1, maxW / cw);
  let width = Math.max(1, Math.floor(cw * s + 1e-9));
  let height = Math.max(1, Math.round(ch * s));
  if (padded) width = Math.max(1, Math.ceil(cw * s - 1e-9));
  if (width > maxW) width = maxW;
  // Rounding must not push the canvas back outside the allowed range.
  if (aspect) {
    if (width / height < aspect.min) height = Math.max(1, Math.floor(width / aspect.min));
    if (width / height > aspect.max) height = Math.ceil(width / aspect.max);
  }
  return { width, height, padded };
}

/**
 * Placed before `-i`: the input is a local file and nothing else. A file that turned out to be a
 * playlist could otherwise make ffmpeg read other local files or open network addresses.
 */
const LOCAL_FILE_ONLY = ['-protocol_whitelist', 'file'] as const;

async function decodeWithFfmpeg(tools: MediaToolPaths, input: string, output: string, signal?: AbortSignal): Promise<void> {
  await runTool(tools.ffmpegPath, ['-hide_banner', '-nostdin', '-v', 'error', '-y', ...LOCAL_FILE_ONLY, '-i', input, '-frames:v', '1', '-update', '1', '-c:v', 'png', output], {
    timeoutMs: 120_000,
    ...(signal ? { signal } : {}),
  });
}

export interface ImageFixResult {
  bytes: number;
  quality: number;
  target: ImageTarget;
}

/** Renders the image fix to `output`. `tmpPath()` provides scratch files (HEIC decoding). */
export async function fixImage(opts: {
  tools: MediaToolPaths;
  input: string;
  probe: ImageProbe;
  rules: ImageRules;
  output: string;
  tmpPath: (ext: string) => Promise<string>;
  signal?: AbortSignal;
}): Promise<ImageFixResult> {
  const format = imageFixTarget(opts.rules);
  if (format !== 'jpeg' && format !== 'png' && format !== 'webp') {
    throw new MediaError('unreadable_media', `Cannot produce ${format ?? 'unknown'} images.`);
  }
  let source = opts.input;
  let scratch: string | null = null;
  let probe = opts.probe;
  try {
    // HEIC: the bundled libvips may lack an HEVC decoder; decode with ffmpeg first.
    if (probe.format === 'heic') {
      try {
        await sharp(source, { failOn: 'none', limitInputPixels: MAX_IMAGE_PIXELS }).timeout({ seconds: IMAGE_FIX_TIMEOUT_SECONDS }).resize(8, 8).raw().toBuffer();
      } catch {
        scratch = await opts.tmpPath('png');
        await decodeWithFfmpeg(opts.tools, source, scratch, opts.signal);
        source = scratch;
        const m = await sharp(source, { limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
        probe = { ...probe, width: m.width, height: m.height, orientation: 1 };
      }
    }
    const { width: dw, height: dh } = displaySize(probe);
    const target = computeImageTarget(dw, dh, opts.rules);
    let quality = IMAGE_FIX_QUALITY;
    for (;;) {
      opts.signal?.throwIfAborted();
      let pipeline = sharp(source, { failOn: 'none', animated: false, limitInputPixels: MAX_IMAGE_PIXELS })
        .timeout({ seconds: IMAGE_FIX_TIMEOUT_SECONDS })
        .autoOrient()
        .resize(target.width, target.height, { fit: 'contain', background: PAD_BACKGROUND, kernel: 'lanczos3' })
        .toColourspace('srgb');
      if (format === 'jpeg') pipeline = pipeline.flatten({ background: PAD_BACKGROUND }).jpeg({ quality, chromaSubsampling: '4:2:0' });
      else if (format === 'webp') pipeline = pipeline.webp({ quality });
      else pipeline = pipeline.png();
      const buf = await pipeline.withIccProfile('srgb').toBuffer();
      const tooBig = opts.rules.maxBytes !== undefined && buf.length > opts.rules.maxBytes;
      if (!tooBig || format === 'png' || quality <= IMAGE_MIN_QUALITY) {
        await writeFile(opts.output, buf);
        return { bytes: buf.length, quality, target };
      }
      quality -= 5;
    }
  } finally {
    if (scratch) await rm(scratch, { force: true });
  }
}

// =================================================================================================
// Video
// =================================================================================================

/** Video filter chain for a re-encode (frames are already upright: ffmpeg auto-rotates). */
export function buildVideoFilters(probe: VideoProbe, plan: VideoFixPlan, caps: Pick<MediaToolCapabilities, 'toneMap'>): string {
  const f: string[] = [];
  if (plan.fpsCap !== null) f.push(`fps=${plan.fpsCap}`);
  // libx264 with 4:2:0 needs even dimensions.
  f.push(plan.maxWidth !== null ? `scale=${plan.maxWidth}:-2:flags=lanczos` : 'scale=trunc(iw/2)*2:trunc(ih/2)*2');
  if (plan.toneMap && caps.toneMap) {
    const tin = probe.colorTransfer === 'arib-std-b67' ? 'arib-std-b67' : 'smpte2084';
    const pin = probe.colorPrimaries === 'bt2020' || !probe.colorPrimaries ? 'bt2020' : probe.colorPrimaries;
    f.push(
      `zscale=tin=${tin}:pin=${pin}:min=bt2020nc:t=linear:npl=100`,
      'format=gbrpf32le',
      'zscale=p=bt709',
      'tonemap=tonemap=hable:desat=0',
      'zscale=t=bt709:m=bt709:r=tv',
    );
  }
  f.push('format=yuv420p');
  return f.join(',');
}

/** ffmpeg arguments for the video fix of `plan` (remux, audio-only re-encode, or full transcode). */
export function buildVideoArgs(input: string, output: string, probe: VideoProbe, plan: VideoFixPlan, caps: Pick<MediaToolCapabilities, 'toneMap'>): string[] {
  const args = ['-hide_banner', '-nostdin', '-v', 'error', '-y', ...LOCAL_FILE_ONLY, '-i', input, '-map', '0:V:0'];
  if (probe.audio) args.push('-map', '0:a:0');
  if (plan.copyVideo) {
    args.push('-c:v', 'copy');
    if (probe.videoCodec === 'hevc') args.push('-tag:v', 'hvc1');
  } else {
    args.push(
      '-vf',
      buildVideoFilters(probe, plan, caps),
      '-c:v',
      'libx264',
      '-profile:v',
      'high',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'fast',
      '-crf',
      '20',
    );
    if (plan.maxVideoBitrate !== null) {
      const cap = Math.floor(plan.maxVideoBitrate * 0.9);
      args.push('-maxrate', String(cap), '-bufsize', String(cap * 2));
    }
    if (plan.toneMap) args.push('-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709');
  }
  if (probe.audio) {
    if (plan.copyAudio) args.push('-c:a', 'copy');
    else {
      args.push('-c:a', 'aac', '-b:a', '128k', '-ar', '48000');
      if ((probe.audio.channels ?? 2) > 2) args.push('-ac', '2');
    }
  }
  args.push('-map_metadata', '-1', '-map_chapters', '-1', '-movflags', '+faststart', '-f', 'mp4', output);
  return args;
}

export interface VideoFixResult {
  plan: VideoFixPlan;
  bytes: number;
  /** HDR source re-encoded without tone mapping (ffmpeg lacks zscale/tonemap). */
  toneMapSkipped: boolean;
}

/** Runs the video fix into `output` (an .mp4 path). */
export async function fixVideo(opts: {
  tools: MediaToolPaths;
  caps: Pick<MediaToolCapabilities, 'toneMap' | 'libx264'>;
  input: string;
  probe: VideoProbe;
  rules: VideoRules;
  output: string;
  signal?: AbortSignal;
}): Promise<VideoFixResult> {
  const plan = planVideoFix(opts.probe, opts.rules);
  if (!plan.copyVideo && !opts.caps.libx264) throw new MediaError('workers_unavailable', 'This ffmpeg build has no H.264 encoder (libx264).');
  // Generous timeout: up to 30 s of work per second of video, at least 5 min, at most 3.5 h.
  const timeoutMs = Math.min(3.5 * 3600_000, Math.max(5 * 60_000, Math.ceil(opts.probe.durationSec) * 30_000));
  await runTool(opts.tools.ffmpegPath, buildVideoArgs(opts.input, opts.output, opts.probe, plan, opts.caps), {
    timeoutMs,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  return { plan, bytes: (await stat(opts.output)).size, toneMapSkipped: plan.toneMap && !opts.caps.toneMap };
}
