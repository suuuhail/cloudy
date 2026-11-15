/**
 * Media probe (first-run.md §10):
 * - images: sharp metadata (format, width, height, orientation, size); HEIC falls back to ffprobe
 *   when the bundled libvips cannot read it;
 * - video: `ffprobe -v error -print_format json -show_format -show_streams` -> codec, profile,
 *   pix_fmt, colour transfer (HDR when smpte2084 / arib-std-b67), fps, size, rotation, duration,
 *   bitrates, audio codec / sample rate.
 * The result is the shared `MediaProbe` shape stored in `asset.probe` / `rendition.probe`.
 */
import { open, stat } from 'node:fs/promises';
import sharp, { MAX_IMAGE_PIXELS } from './sharp';
import { z } from 'zod';
import { isHdrTransfer, type ImageProbe, type MediaProbe, type VideoProbe } from '@cloudclipp/shared';
import { MediaError, ToolError } from './errors';
import { detectMediaType, SNIFF_BYTES, type DetectedType } from './magic';
import { runTool, type MediaToolPaths } from './tools';

const PROBE_TIMEOUT_MS = 60_000;

/** Reads the first bytes of a file and detects its type. */
export async function sniffFile(path: string): Promise<DetectedType | null> {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await fh.read(buf, 0, SNIFF_BYTES, 0);
    return detectMediaType(buf.subarray(0, bytesRead));
  } finally {
    await fh.close();
  }
}

// -------------------------------------------------------------------------------------------------
// ffprobe JSON
// -------------------------------------------------------------------------------------------------

const ffSideData = z.looseObject({ side_data_type: z.string().optional(), rotation: z.number().optional() });
const ffStream = z.looseObject({
  index: z.number().optional(),
  codec_type: z.string().optional(),
  codec_name: z.string().optional(),
  profile: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  pix_fmt: z.string().optional(),
  color_transfer: z.string().optional(),
  color_primaries: z.string().optional(),
  avg_frame_rate: z.string().optional(),
  r_frame_rate: z.string().optional(),
  bit_rate: z.string().optional(),
  duration: z.string().optional(),
  sample_rate: z.string().optional(),
  channels: z.number().optional(),
  tags: z.record(z.string(), z.string()).optional(),
  disposition: z.record(z.string(), z.number()).optional(),
  side_data_list: z.array(ffSideData).optional(),
});
type FfStream = z.infer<typeof ffStream>;
const ffStreamGroup = z.looseObject({
  type: z.string().optional(),
  components: z.array(z.looseObject({ width: z.number().optional(), height: z.number().optional() })).optional(),
});
const ffProbeOutput = z.looseObject({
  streams: z.array(ffStream).default([]),
  stream_groups: z.array(ffStreamGroup).optional(),
  format: z
    .looseObject({
      format_name: z.string().optional(),
      duration: z.string().optional(),
      size: z.string().optional(),
      bit_rate: z.string().optional(),
      tags: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
});
type FfProbeOutput = z.infer<typeof ffProbeOutput>;

function num(v: string | number | undefined | null): number | null {
  if (v === undefined || v === null || v === '' || v === 'N/A') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function rate(v: string | undefined): number | null {
  if (!v) return null;
  const [a, b] = v.split('/');
  const n = num(a);
  const d = b === undefined ? 1 : num(b);
  if (n === null || d === null || d === 0 || n === 0) return null;
  return Math.round((n / d) * 1000) / 1000;
}

/** Display rotation, normalised to clockwise 0/90/180/270. */
function rotationOf(s: FfStream): number {
  const side = s.side_data_list?.find((d) => d.rotation !== undefined)?.rotation;
  // ffprobe's display-matrix rotation is counter-clockwise; the legacy `rotate` tag is clockwise.
  const deg = side !== undefined ? -side : (num(s.tags?.rotate) ?? 0);
  return ((Math.round(deg / 90) * 90) % 360 + 360) % 360;
}

function videoCodecOf(name: string | undefined): VideoProbe['videoCodec'] {
  switch (name) {
    case 'h264':
      return 'h264';
    case 'hevc':
      return 'hevc';
    case 'vp9':
      return 'vp9';
    case 'av1':
      return 'av1';
    default:
      return 'other';
  }
}

function audioCodecOf(name: string | undefined): NonNullable<VideoProbe['audio']>['codec'] {
  switch (name) {
    case 'aac':
      return 'aac';
    case 'opus':
      return 'opus';
    case 'mp3':
      return 'mp3';
    default:
      return 'other';
  }
}

function containerOf(detected: DetectedType | null, formatName: string): VideoProbe['container'] {
  switch (detected?.format) {
    case 'mp4':
      return 'mp4';
    case 'mov':
      return 'mov';
    case 'webm':
      return 'webm';
    case 'mkv':
      return 'mkv';
    case 'avi':
      return 'avi';
    default:
      return formatName === 'avi' ? 'avi' : 'other';
  }
}

async function runFfprobe(paths: MediaToolPaths, file: string, extra: readonly string[] = [], signal?: AbortSignal): Promise<FfProbeOutput> {
  // `-protocol_whitelist file`: the input is a local file and nothing else. A file that turned out
  // to be a playlist could otherwise make ffprobe read other local files or open network addresses.
  const args = ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', ...extra, '-protocol_whitelist', 'file', file];
  const { stdout } = await runTool(paths.ffprobePath, args, { timeoutMs: PROBE_TIMEOUT_MS, ...(signal ? { signal } : {}) });
  return ffProbeOutput.parse(JSON.parse(stdout.toString('utf8')) as unknown);
}

/** Probes a video file. Throws MediaError('unreadable_media') when it has no readable video stream. */
export async function probeVideo(paths: MediaToolPaths, file: string, opts: { detected?: DetectedType | null; signal?: AbortSignal } = {}): Promise<VideoProbe> {
  let out: FfProbeOutput;
  try {
    out = await runFfprobe(paths, file, [], opts.signal);
  } catch (err) {
    if (err instanceof ToolError && err.reason === 'aborted') throw err;
    // ffprobe is not there or cannot start: a fault of this server, not of the video. Said plainly,
    // so the owner is not told the file is damaged (and does not get a bare "Internal server error").
    if (err instanceof ToolError && (err.reason === 'missing' || err.reason === 'spawn')) {
      throw new MediaError('media_tools_unavailable', 'The video tools (ffmpeg and ffprobe) are not working on this server, so videos cannot be checked yet. See "Video tools" in docs/hostinger-deploy.md.', {
        cause: err,
      });
    }
    throw new MediaError('unreadable_media', 'This video could not be read. It may be damaged or use an unsupported format.', { cause: err });
  }
  const v = out.streams.find((s) => s.codec_type === 'video' && !(s.disposition?.attached_pic === 1));
  if (!v || !v.width || !v.height) throw new MediaError('unreadable_media', 'This file has no video track.');
  const a = out.streams.find((s) => s.codec_type === 'audio');
  const detected = opts.detected ?? (await sniffFile(file));
  // ffprobe "reads" almost anything (text as tty art, images as one frame): only real video containers count.
  if (!detected || detected.kind !== 'video') throw new MediaError('unreadable_media', 'This file is not a video.');
  const formatName = out.format?.format_name ?? '';
  const bytes = num(out.format?.size) ?? (await stat(file)).size;
  const durationSec = num(out.format?.duration) ?? num(v.duration) ?? 0;
  const avg = rate(v.avg_frame_rate);
  const real = rate(v.r_frame_rate);
  const fps = avg ?? real;
  const transfer = v.color_transfer ?? null;
  return {
    kind: 'video',
    container: containerOf(detected, formatName),
    formatName,
    durationSec,
    bytes: Math.round(bytes),
    bitrate: num(out.format?.bit_rate),
    width: v.width,
    height: v.height,
    rotation: rotationOf(v),
    fps,
    variableFrameRate: avg !== null && real !== null && Math.abs(avg - real) / real > 0.01,
    videoCodec: videoCodecOf(v.codec_name),
    videoCodecName: v.codec_name ?? 'unknown',
    videoProfile: v.profile ?? null,
    pixFmt: v.pix_fmt ?? null,
    colorTransfer: transfer,
    colorPrimaries: v.color_primaries ?? null,
    hdr: isHdrTransfer(transfer),
    videoBitrate: num(v.bit_rate),
    audio: a
      ? {
          codec: audioCodecOf(a.codec_name),
          codecName: a.codec_name ?? 'unknown',
          sampleRate: num(a.sample_rate),
          channels: a.channels ?? null,
          bitrate: num(a.bit_rate),
        }
      : null,
  };
}

function imageFormatOf(format: string, compression: string | undefined): ImageProbe['format'] {
  switch (format) {
    case 'jpeg':
    case 'jpg':
      return 'jpeg';
    case 'png':
      return 'png';
    case 'webp':
      return 'webp';
    case 'gif':
      return 'gif';
    case 'heif':
      return compression === 'av1' ? 'other' : 'heic';
    default:
      return 'other';
  }
}

/** HEIC fallback: ffprobe reads the container (tile-grid size from the stream group when present). */
async function probeHeicWithFfprobe(paths: MediaToolPaths, file: string, bytes: number): Promise<ImageProbe> {
  let out: FfProbeOutput;
  try {
    out = await runFfprobe(paths, file, ['-show_stream_groups']);
  } catch {
    out = await runFfprobe(paths, file);
  }
  const grid = out.stream_groups?.flatMap((g) => g.components ?? []).find((c) => (c.width ?? 0) > 0 && (c.height ?? 0) > 0);
  const v = out.streams.find((s) => s.codec_type === 'video' && (s.width ?? 0) > 0);
  const width = grid?.width ?? v?.width;
  const height = grid?.height ?? v?.height;
  if (!width || !height) throw new MediaError('unreadable_media', 'This image could not be read.');
  // ffmpeg applies the container's rotation itself; report the stored size as upright.
  return { kind: 'image', format: 'heic', width, height, orientation: 1, bytes };
}

function tooManyPixels(width: number, height: number): MediaError {
  return new MediaError('unreadable_media', `This image is ${width} × ${height} pixels, which is more than CloudClipp can open safely. Use one under ${Math.round(MAX_IMAGE_PIXELS / 1_000_000)} megapixels.`);
}

/** Probes an image with sharp. */
export async function probeImage(paths: MediaToolPaths, file: string, opts: { detected?: DetectedType | null } = {}): Promise<ImageProbe> {
  const bytes = (await stat(file)).size;
  try {
    // Reading the header decodes nothing, so it is safe at any size; the size is judged right below.
    const m = await sharp(file, { failOn: 'none', limitInputPixels: false }).metadata();
    if (!m.width || !m.height) throw new Error('no dimensions');
    if (m.width * m.height > MAX_IMAGE_PIXELS) throw tooManyPixels(m.width, m.height);
    const orientation = m.orientation && m.orientation >= 1 && m.orientation <= 8 ? m.orientation : 1;
    return {
      kind: 'image',
      format: imageFormatOf(m.format, m.compression),
      width: m.width,
      height: m.height,
      orientation,
      bytes,
      hasAlpha: m.hasAlpha,
      colorSpace: m.space,
      ...(m.pages !== undefined ? { pages: m.pages } : {}),
    };
  } catch (err) {
    if (err instanceof MediaError) throw err;
    const detected = opts.detected === undefined ? await sniffFile(file) : opts.detected;
    if (detected?.format === 'heic' || detected?.format === 'heif') {
      try {
        const probe = await probeHeicWithFfprobe(paths, file, bytes);
        if (probe.width * probe.height > MAX_IMAGE_PIXELS) throw tooManyPixels(probe.width, probe.height);
        return probe;
      } catch (inner) {
        if (inner instanceof MediaError) throw inner;
        throw new MediaError('unreadable_media', 'This image could not be read.', { cause: inner });
      }
    }
    throw new MediaError('unreadable_media', 'This image could not be read. It may be damaged.', { cause: err });
  }
}

/** Probes an image or a video (by the detected kind). */
export async function probeFile(paths: MediaToolPaths, file: string, detected: DetectedType, signal?: AbortSignal): Promise<MediaProbe> {
  if (detected.kind === 'image') return probeImage(paths, file, { detected });
  if (detected.kind === 'video') return probeVideo(paths, file, { detected, ...(signal ? { signal } : {}) });
  throw new MediaError('unsupported_media_type', `${detected.label} files are not supported.`);
}
