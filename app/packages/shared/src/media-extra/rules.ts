/**
 * Media pre-flight rules (first-run.md §10): evaluates one asset's probe against the platform media
 * rules in `platforms/<id>.ts` for one connector and post type. Pure (no I/O), so the server (upload
 * matrix, pieces validation, prechecks), connectors' `validate()` and the web composer all use the
 * same function.
 *
 *   evaluateAssetForPostType('instagram', 'reel', { kind: 'video', bytes, probe })
 *     -> ValidationResult[]   (only problems and hints; [] means "pass")
 *
 * Each result is `{ status: 'pass'|'fixable'|'blocking', rule, message, fix? }`. A `fixable` result
 * names the rendition profile (`fix.profile`) whose output fixes it; one rendition per
 * (asset, profile) fixes every fixable result of that profile at once.
 *
 * The fix policies come from the platform data (`FixPolicy` per rule). A policy of `fixable` without
 * a `fixProfile`, or for a problem no M1 fix addresses (upscaling, trimming), is reported as
 * `blocking`: pre-flight never promises a fix that does not exist.
 */
import { worstValidationStatus, type FixKind, type ValidationResult, type ValidationStatus } from '../api/common';
import type { AssetKind } from '../ledger';
import { displaySize, type ImageProbe, type MediaProbe, type VideoProbe } from '../media';
import { getPlatform } from '../platforms/index';
import type { ConnectorId, FixPolicy, ImageFormat, ImageRules, MediaRules, PostTypeDef, VideoRules } from '../platforms/types';
import { facebookReelProblems } from '../platforms/facebook';
import { YOUTUBE_LIMITS, youtubeLikelyShort } from '../platforms/youtube';
import { CONNECTOR_IDS } from '../platforms/types';

// =================================================================================================
// Inputs
// =================================================================================================

export interface MediaRuleInput {
  /** Copied onto every result (`ValidationResult.assetId`). */
  assetId?: string;
  kind: AssetKind;
  bytes: number;
  /** Null when the file could not be probed. */
  probe: MediaProbe | null;
}

/** Comparison slack for floating-point ratios only (no business tolerance: pad instead). */
const EPS = 1e-6;
/** Audio bitrate the video fix encodes (AAC). */
export const FIX_AUDIO_BITRATE = 128_000;
/** Size estimates for a transcode must stay below this share of the platform maximum. */
const SIZE_SAFETY = 0.95;

/** Video codecs and audio codecs that can be copied into an MP4 without re-encoding. */
const MP4_VIDEO_CODECS: readonly VideoProbe['videoCodec'][] = ['h264', 'hevc', 'av1', 'vp9'];
const MP4_AUDIO_CODECS: readonly string[] = ['aac', 'mp3', 'opus'];

// =================================================================================================
// Labels
// =================================================================================================

const FORMAT_LABEL: Readonly<Record<ImageProbe['format'], string>> = {
  jpeg: 'JPEG',
  png: 'PNG',
  webp: 'WebP',
  heic: 'HEIC',
  gif: 'GIF',
  other: 'an unsupported format',
};
const CONTAINER_LABEL: Readonly<Record<VideoProbe['container'], string>> = {
  mp4: 'MP4',
  mov: 'MOV',
  webm: 'WebM',
  mkv: 'MKV',
  avi: 'AVI',
  other: 'an unsupported container',
};
const CODEC_LABEL: Readonly<Record<VideoProbe['videoCodec'], string>> = {
  h264: 'H.264',
  hevc: 'HEVC (H.265)',
  vp9: 'VP9',
  av1: 'AV1',
  other: 'an unsupported codec',
};

function listLabel(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`;
}

export function formatBytes(n: number): string {
  const MB = 1024 * 1024;
  if (n >= 1024 * MB) return `${(n / (1024 * MB)).toFixed(1)} GB`;
  if (n >= MB) return `${(n / MB).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

export function formatDuration(sec: number): string {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${m}:${String(r).padStart(2, '0')}`;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/** "4:5", "16:9", or "2.50:1" when the reduced ratio is not a small one. */
export function aspectLabel(width: number, height: number): string {
  if (width > 0 && height > 0 && Number.isInteger(width) && Number.isInteger(height)) {
    const g = gcd(width, height);
    const w = width / g;
    const h = height / g;
    if (w <= 32 && h <= 32) return `${w}:${h}`;
  }
  return `${(width / Math.max(height, 1e-9)).toFixed(2)}:1`;
}

/** Ratio (width / height) as a label, e.g. 0.8 -> "4:5", 1.91 -> "1.91:1". */
export function ratioLabel(ratio: number): string {
  const known: readonly [number, string][] = [
    [0.8, '4:5'],
    [9 / 16, '9:16'],
    [16 / 9, '16:9'],
    [1, '1:1'],
    [4 / 3, '4:3'],
    [3 / 4, '3:4'],
  ];
  for (const [r, label] of known) if (Math.abs(r - ratio) < 1e-3) return label;
  return `${ratio.toFixed(2)}:1`;
}

// =================================================================================================
// Rule plumbing
// =================================================================================================

interface Ctx {
  platformName: string;
  postTypeLabel: string;
  assetId?: string;
}

function result(
  ctx: Ctx,
  status: ValidationStatus,
  rule: string,
  message: string,
  extra: { fix?: { kind: FixKind; profile: string; label: string }; severity?: 'info' | 'warning' } = {},
): ValidationResult {
  return {
    status,
    rule,
    message,
    ...(extra.fix && status === 'fixable' ? { fix: extra.fix } : {}),
    ...(extra.severity ? { severity: extra.severity } : {}),
    ...(ctx.assetId ? { assetId: ctx.assetId } : {}),
  };
}

/**
 * Applies a fix policy: `pass` -> no result; `fixable` -> fixable when a fix exists, else blocking;
 * `blocking` -> blocking.
 */
function byPolicy(
  ctx: Ctx,
  policy: FixPolicy,
  rule: string,
  message: string,
  fix: { kind: FixKind; profile: string; label: string } | undefined,
): ValidationResult | null {
  if (policy === 'pass') return null;
  if (policy === 'fixable' && fix) return result(ctx, 'fixable', rule, message, { fix });
  return result(ctx, 'blocking', rule, message);
}

// =================================================================================================
// Images
// =================================================================================================

/** Output format a profile's image fix produces: the first accepted format. */
export function imageFixTarget(rules: ImageRules): ImageFormat | null {
  return rules.formats[0] ?? null;
}

export function evaluateImageRules(probe: ImageProbe, bytes: number, rules: ImageRules, ctx: Ctx): ValidationResult[] {
  const out: ValidationResult[] = [];
  const push = (r: ValidationResult | null) => {
    if (r) out.push(r);
  };
  const profile = rules.fixProfile;
  const target = imageFixTarget(rules);
  const targetLabel = target ? FORMAT_LABEL[target] : 'an accepted format';
  const fix = (kind: FixKind, label: string) => (profile ? { kind, profile, label } : undefined);
  const P = ctx.platformName;

  // Format
  const accepted = (rules.formats as readonly string[]).includes(probe.format);
  if (!accepted) {
    const convertible = (rules.convertible as readonly string[]).includes(probe.format);
    push(
      byPolicy(
        ctx,
        convertible ? 'fixable' : 'blocking',
        'image.format',
        `${P} needs ${listLabel(rules.formats.map((f) => FORMAT_LABEL[f]))} images; this one is ${FORMAT_LABEL[probe.format]}.`,
        fix('image_convert', `Convert to ${targetLabel}`),
      ),
    );
  }

  const { width, height } = displaySize(probe);

  // Width
  if (rules.maxWidth !== undefined && width > rules.maxWidth) {
    push(
      byPolicy(
        ctx,
        rules.overMaxWidth ?? 'blocking',
        'image.width.max',
        `${P} images can be at most ${rules.maxWidth} px wide; this one is ${width} px.`,
        fix('image_downscale', `Downscale to ${rules.maxWidth} px wide`),
      ),
    );
  }
  if (rules.minWidth !== undefined && width < rules.minWidth) {
    // No upscaling fix exists in M1: a "fixable" policy is still reported as blocking.
    push(
      byPolicy(
        ctx,
        rules.underMinWidth ?? 'blocking',
        'image.width.min',
        `${P} images must be at least ${rules.minWidth} px wide; this one is ${width} px.`,
        undefined,
      ),
    );
  }

  // Aspect ratio
  if (rules.aspect && height > 0) {
    const r = width / height;
    if (r < rules.aspect.min - EPS || r > rules.aspect.max + EPS) {
      const nearest = r < rules.aspect.min ? rules.aspect.min : rules.aspect.max;
      push(
        byPolicy(
          ctx,
          rules.outsideAspect ?? 'blocking',
          'image.aspect',
          `${P} needs an aspect ratio between ${ratioLabel(rules.aspect.min)} and ${ratioLabel(rules.aspect.max)}; this image is ${aspectLabel(width, height)}.`,
          fix('image_pad', `Pad to ${ratioLabel(nearest)}`),
        ),
      );
    }
  }

  // File size: re-encoding (and the downscale above) makes it smaller.
  if (rules.maxBytes !== undefined && bytes > rules.maxBytes) {
    push(
      byPolicy(
        ctx,
        'fixable',
        'image.bytes',
        `${P} images can be at most ${formatBytes(rules.maxBytes)}; this one is ${formatBytes(bytes)}.`,
        fix('image_convert', `Re-encode as ${targetLabel}`),
      ),
    );
  }
  return out;
}

// =================================================================================================
// Video
// =================================================================================================

export interface VideoFixPlan {
  /** `remux`: copy every stream into an MP4; `transcode`: re-encode at least one stream. */
  method: 'remux' | 'transcode';
  copyVideo: boolean;
  copyAudio: boolean;
  /** Tone-map HDR to SDR (only when re-encoding the video and the rules need SDR). */
  toneMap: boolean;
  /** Frame-rate cap to apply when re-encoding, if the source is above it. */
  fpsCap: number | null;
  /** Width cap (display width) to apply when re-encoding, if the source is above it. */
  maxWidth: number | null;
  /** Peak video bitrate (bits/s) when re-encoding, from `maxVideoBitrate`. */
  maxVideoBitrate: number | null;
}

function overFps(probe: VideoProbe, rules: VideoRules): boolean {
  return rules.maxFps !== undefined && probe.fps !== null && probe.fps > rules.maxFps + 0.01;
}
function overWidth(probe: VideoProbe, rules: VideoRules): boolean {
  return rules.maxWidth !== undefined && displaySize(probe).width > rules.maxWidth;
}
function videoBitrateOf(probe: VideoProbe): number | null {
  return probe.videoBitrate ?? probe.bitrate;
}
function overBitrate(probe: VideoProbe, rules: VideoRules): boolean {
  const br = videoBitrateOf(probe);
  return rules.maxVideoBitrate !== undefined && br !== null && br > rules.maxVideoBitrate;
}
function codecAccepted(probe: VideoProbe, rules: VideoRules): boolean {
  return (rules.videoCodecs as readonly string[]).includes(probe.videoCodec) || rules.otherCodecs === 'pass';
}
function audioAccepted(probe: VideoProbe, rules: VideoRules): boolean {
  const a = probe.audio;
  if (!a) return true;
  if (rules.audioCodecs && rules.audioCodecs.length > 0 && !(rules.audioCodecs as readonly string[]).includes(a.codec)) return false;
  if (rules.maxAudioSampleRate !== undefined && a.sampleRate !== null && a.sampleRate > rules.maxAudioSampleRate) return false;
  return true;
}

/**
 * What the video fix of a profile does with this source: copy streams that already comply (remux,
 * first-run.md §10 "If codecs already comply but the container needs changing, remux only"), and
 * re-encode the rest to H.264 High / yuv420p / AAC 48 kHz.
 */
export function planVideoFix(probe: VideoProbe, rules: VideoRules): VideoFixPlan {
  const needsSdr = probe.hdr && rules.hdr !== 'pass';
  const videoOk =
    codecAccepted(probe, rules) &&
    MP4_VIDEO_CODECS.includes(probe.videoCodec) &&
    !needsSdr &&
    !(overFps(probe, rules) && (rules.overMaxFps ?? 'blocking') !== 'pass') &&
    !(overWidth(probe, rules) && (rules.overMaxWidth ?? 'blocking') !== 'pass') &&
    !overBitrate(probe, rules);
  const audioOk = probe.audio === null || (audioAccepted(probe, rules) && MP4_AUDIO_CODECS.includes(probe.audio.codec));
  const copyVideo = videoOk;
  const copyAudio = probe.audio !== null && audioOk;
  return {
    method: copyVideo && (probe.audio === null || copyAudio) ? 'remux' : 'transcode',
    copyVideo,
    copyAudio,
    toneMap: !copyVideo && probe.hdr && rules.hdr !== 'pass',
    fpsCap: rules.maxFps !== undefined && overFps(probe, rules) ? rules.maxFps : null,
    maxWidth: rules.maxWidth !== undefined && overWidth(probe, rules) ? rules.maxWidth : null,
    maxVideoBitrate: rules.maxVideoBitrate ?? null,
  };
}

/** Estimated output size of the fix (bytes), or null when it cannot be estimated. */
export function estimateVideoFixBytes(probe: VideoProbe, plan: VideoFixPlan): number | null {
  const audioBits = probe.audio ? (plan.copyAudio ? (probe.audio.bitrate ?? FIX_AUDIO_BITRATE) : FIX_AUDIO_BITRATE) : 0;
  let videoBits: number | null;
  if (plan.copyVideo) videoBits = videoBitrateOf(probe);
  else if (plan.maxVideoBitrate !== null) videoBits = Math.min(plan.maxVideoBitrate, videoBitrateOf(probe) ?? plan.maxVideoBitrate);
  else videoBits = null;
  if (videoBits === null) return null;
  return Math.ceil(((videoBits + audioBits) * probe.durationSec) / 8);
}

export function evaluateVideoRules(probe: VideoProbe, bytes: number, rules: VideoRules, ctx: Ctx): ValidationResult[] {
  const out: ValidationResult[] = [];
  const push = (r: ValidationResult | null) => {
    if (r) out.push(r);
  };
  const P = ctx.platformName;
  const profile = rules.fixProfile;
  const plan = planVideoFix(probe, rules);
  const transcode = (label: string) => (profile ? { kind: 'video_transcode' as const, profile, label } : undefined);
  const encodeLabel = 'Convert to H.264 MP4';

  // Container
  if (!(rules.containers as readonly string[]).includes(probe.container)) {
    push(
      byPolicy(
        ctx,
        rules.otherContainers,
        'video.container',
        `${P} needs ${listLabel(rules.containers.map((c) => CONTAINER_LABEL[c]))} video; this file is ${CONTAINER_LABEL[probe.container]}.`,
        profile
          ? plan.method === 'remux'
            ? { kind: 'video_remux', profile, label: 'Repackage as MP4 (no re-encode)' }
            : { kind: 'video_transcode', profile, label: encodeLabel }
          : undefined,
      ),
    );
  }

  // Video codec
  if (!(rules.videoCodecs as readonly string[]).includes(probe.videoCodec)) {
    push(
      byPolicy(
        ctx,
        rules.otherCodecs,
        'video.codec',
        `${P} needs ${listLabel(rules.videoCodecs.map((c) => CODEC_LABEL[c]))} video; this one is ${CODEC_LABEL[probe.videoCodec]}.`,
        transcode('Convert to H.264'),
      ),
    );
  }

  // HDR
  if (probe.hdr) {
    push(byPolicy(ctx, rules.hdr, 'video.hdr', `This is HDR video; ${P} needs SDR.`, transcode('Tone-map to SDR')));
  }

  // Frame rate
  if (overFps(probe, rules) && rules.maxFps !== undefined && probe.fps !== null) {
    push(
      byPolicy(
        ctx,
        rules.overMaxFps ?? 'blocking',
        'video.fps',
        `${P} allows at most ${rules.maxFps} fps; this video is ${Math.round(probe.fps * 100) / 100} fps.`,
        transcode(`Cap at ${rules.maxFps} fps`),
      ),
    );
  }

  // Width
  if (overWidth(probe, rules) && rules.maxWidth !== undefined) {
    push(
      byPolicy(
        ctx,
        rules.overMaxWidth ?? 'blocking',
        'video.width',
        `${P} video can be at most ${rules.maxWidth} px wide; this one is ${displaySize(probe).width} px.`,
        transcode(`Scale to ${rules.maxWidth} px wide`),
      ),
    );
  }

  // Bitrate
  if (overBitrate(probe, rules) && rules.maxVideoBitrate !== undefined) {
    const br = videoBitrateOf(probe) ?? 0;
    push(
      byPolicy(
        ctx,
        'fixable',
        'video.bitrate',
        `${P} allows at most ${Math.round(rules.maxVideoBitrate / 1_000_000)} Mbps; this video is ${Math.round(br / 100_000) / 10} Mbps.`,
        transcode(`Re-encode at ≤ ${Math.round(rules.maxVideoBitrate / 1_000_000)} Mbps`),
      ),
    );
  }

  // Audio
  if (probe.audio === null) {
    push(byPolicy(ctx, rules.noAudio, 'video.audio', `This video has no audio track; ${P} needs one.`, undefined));
  } else {
    const a = probe.audio;
    if (rules.audioCodecs && rules.audioCodecs.length > 0 && !(rules.audioCodecs as readonly string[]).includes(a.codec)) {
      push(
        byPolicy(
          ctx,
          'fixable',
          'video.audio_codec',
          `${P} needs ${listLabel(rules.audioCodecs.map((c) => c.toUpperCase()))} audio; this video has ${a.codecName.toUpperCase()}.`,
          transcode('Convert audio to AAC'),
        ),
      );
    }
    if (rules.maxAudioSampleRate !== undefined && a.sampleRate !== null && a.sampleRate > rules.maxAudioSampleRate) {
      push(
        byPolicy(
          ctx,
          'fixable',
          'video.audio_sample_rate',
          `${P} allows audio up to ${rules.maxAudioSampleRate / 1000} kHz; this video has ${a.sampleRate / 1000} kHz.`,
          transcode('Resample audio to 48 kHz'),
        ),
      );
    }
  }

  // Duration (no trimming fix in M1)
  if (rules.minDurationSec !== undefined && probe.durationSec < rules.minDurationSec) {
    push(
      result(
        ctx,
        'blocking',
        'video.duration.min',
        `${P} ${ctx.postTypeLabel.toLowerCase()} videos must be at least ${rules.minDurationSec} s long; this one is ${Math.round(probe.durationSec * 10) / 10} s.`,
      ),
    );
  }
  if (rules.maxDurationSec !== undefined && probe.durationSec > rules.maxDurationSec) {
    push(
      result(
        ctx,
        'blocking',
        'video.duration.max',
        `${P} ${ctx.postTypeLabel.toLowerCase()} videos can be at most ${formatDuration(rules.maxDurationSec)} long; this one is ${formatDuration(probe.durationSec)}.`,
      ),
    );
  } else if (rules.warnDurationSec !== undefined && probe.durationSec > rules.warnDurationSec) {
    push(
      result(
        ctx,
        'pass',
        'video.duration.warn',
        `Longer than ${formatDuration(rules.warnDurationSec)}: ${P} may limit unverified accounts to ${Math.round(rules.warnDurationSec / 60)} minutes.`,
        { severity: 'warning' },
      ),
    );
  }

  // File size: fixable only when the re-encode (with its bitrate cap) is estimated to fit.
  if (rules.maxBytes !== undefined && bytes > rules.maxBytes) {
    const message = `${P} video can be at most ${formatBytes(rules.maxBytes)}; this one is ${formatBytes(bytes)}.`;
    const est = profile && plan.method === 'transcode' ? estimateVideoFixBytes(probe, plan) : null;
    if (est !== null && est <= rules.maxBytes * SIZE_SAFETY) push(byPolicy(ctx, 'fixable', 'video.bytes', message, transcode('Re-encode smaller')));
    else push(result(ctx, 'blocking', 'video.bytes', message));
  }

  // Advisory aspect ratio
  if (rules.recommendedAspect !== undefined) {
    const { width, height } = displaySize(probe);
    if (height > 0 && Math.abs(width / height - rules.recommendedAspect) > 0.02) {
      push(
        result(ctx, 'pass', 'video.aspect', `${P} ${ctx.postTypeLabel.toLowerCase()}s look best at ${ratioLabel(rules.recommendedAspect)}; this video is ${aspectLabel(width, height)}.`, {
          severity: 'info',
        }),
      );
    }
  }
  return out;
}

// =================================================================================================
// Platform hints (pass results with a severity; data-driven, keyed by connector)
// =================================================================================================

type VideoHint = (probe: VideoProbe, ctx: Ctx) => ValidationResult[];

const VIDEO_HINTS: Partial<Record<ConnectorId, VideoHint>> = {
  // youtube.md §1: a video of 3 minutes or less that is vertical or square becomes a Short; warn above 2:55.
  youtube: (probe, ctx) => {
    const { width, height } = displaySize(probe);
    if (!youtubeLikelyShort({ durationSec: probe.durationSec, width, height })) return [];
    const out = [result(ctx, 'pass', 'video.shorts', 'Will appear as a Short.', { severity: 'info' })];
    if (probe.durationSec > YOUTUBE_LIMITS.shortsWarnDurationSec) {
      out.push(
        result(ctx, 'pass', 'video.shorts.length', `Close to the 3-minute Shorts limit (${formatDuration(probe.durationSec)}).`, { severity: 'warning' }),
      );
    }
    return out;
  },
  // facebook.md §5: frame rate, size and shape rules of reels that VideoRules cannot express (blocking).
  facebook: (probe, ctx) => facebookReelProblems(probe).map((p) => result(ctx, 'blocking', p.rule, p.message)),
};

// =================================================================================================
// Per connector and post type
// =================================================================================================

function postTypeOf(connectorId: ConnectorId, postTypeId: string): PostTypeDef | undefined {
  return getPlatform(connectorId).postTypes.find((p) => p.id === postTypeId);
}

/** Media rules of one connector and post type, or null when the post type is unknown. */
export function mediaRulesFor(connectorId: ConnectorId, postTypeId: string): MediaRules | null {
  const platform = getPlatform(connectorId);
  if (!postTypeOf(connectorId, postTypeId)) return null;
  return platform.mediaRules[postTypeId] ?? {};
}

/**
 * The post type the pre-flight matrix checks an asset against when the user has not chosen one: the
 * first post type that takes only this kind of media (Instagram: image -> `image`, video -> `reel`),
 * else the first that takes it at all, else the first post type (which then reports the kind).
 */
export function defaultPostTypeFor(connectorId: ConnectorId, kind: AssetKind): string {
  const types = getPlatform(connectorId).postTypes;
  const single = types.find((t) => t.media.max >= 1 && t.media.kinds.length === 1 && t.media.kinds[0] === kind);
  const any = types.find((t) => t.media.max >= 1 && t.media.kinds.includes(kind));
  return (single ?? any ?? types[0])?.id ?? '';
}

/** Fix profile that applies to this connector / post type / kind (e.g. `ig_reel_h264`), if any. */
export function fixProfileFor(connectorId: ConnectorId, postTypeId: string, kind: AssetKind): string | null {
  const rules = mediaRulesFor(connectorId, postTypeId);
  return rules?.[kind]?.fixProfile ?? null;
}

/**
 * Pre-flight of one asset for one connector and post type. Returns only problems and hints;
 * `worstValidationStatus(results)` gives the matrix cell.
 */
export function evaluateAssetForPostType(connectorId: ConnectorId, postTypeId: string, input: MediaRuleInput): ValidationResult[] {
  const platform = getPlatform(connectorId);
  const postType = postTypeOf(connectorId, postTypeId);
  const ctx: Ctx = { platformName: platform.name, postTypeLabel: postType?.label ?? postTypeId, ...(input.assetId ? { assetId: input.assetId } : {}) };
  if (!postType) return [result(ctx, 'blocking', 'media.post_type', `${platform.name} has no "${postTypeId}" post type.`)];
  if (!postType.media.kinds.includes(input.kind) || postType.media.max < 1) {
    const kinds = postType.media.kinds.length ? listLabel([...postType.media.kinds].map((k) => `${k}s`)) : 'no media';
    return [result(ctx, 'blocking', 'media.kind', `${platform.name} ${postType.label.toLowerCase()} posts take ${kinds}, not ${input.kind}s.`)];
  }
  const probe = input.probe;
  if (!probe || probe.kind !== input.kind) {
    return [result(ctx, 'blocking', 'media.probe', 'This file could not be read. Upload it again or try another file.')];
  }
  const rules = platform.mediaRules[postTypeId] ?? {};
  if (probe.kind === 'image') {
    return rules.image ? evaluateImageRules(probe, input.bytes, rules.image, ctx) : [];
  }
  const out = rules.video ? evaluateVideoRules(probe, input.bytes, rules.video, ctx) : [];
  const hint = VIDEO_HINTS[connectorId];
  if (hint) out.push(...hint(probe, ctx));
  return out;
}

/** Media count for one part (e.g. Instagram carousels take 2 to 10 items). */
export function validateMediaCount(connectorId: ConnectorId, postTypeId: string, kinds: readonly AssetKind[]): ValidationResult[] {
  const platform = getPlatform(connectorId);
  const postType = postTypeOf(connectorId, postTypeId);
  const ctx: Ctx = { platformName: platform.name, postTypeLabel: postType?.label ?? postTypeId };
  if (!postType) return [result(ctx, 'blocking', 'media.post_type', `${platform.name} has no "${postTypeId}" post type.`)];
  const { min, max } = postType.media;
  const label = postType.label.toLowerCase();
  if (kinds.length < min) {
    return [result(ctx, 'blocking', 'media.count.min', `${platform.name} ${label} posts need at least ${min} media item${min === 1 ? '' : 's'}; this one has ${kinds.length}.`)];
  }
  if (kinds.length > max) {
    return [result(ctx, 'blocking', 'media.count.max', `${platform.name} ${label} posts take at most ${max} media item${max === 1 ? '' : 's'}; this one has ${kinds.length}.`)];
  }
  return [];
}

export { worstValidationStatus };

// =================================================================================================
// Fix profiles (rendition cache key: asset_id + profile)
// =================================================================================================

export interface MediaFixProfile {
  profile: string;
  kind: AssetKind;
  /** The rules the rendition must pass. */
  rules: ImageRules | VideoRules;
  /** Every (connector, post type) whose rules name this profile. */
  usedBy: readonly { connectorId: ConnectorId; postTypeId: string }[];
  /** Rendition MIME type. */
  mime: string;
  /** Rendition file extension (no dot). */
  ext: string;
}

const IMAGE_MIME: Readonly<Partial<Record<ImageFormat, { mime: string; ext: string }>>> = {
  jpeg: { mime: 'image/jpeg', ext: 'jpg' },
  png: { mime: 'image/png', ext: 'png' },
  webp: { mime: 'image/webp', ext: 'webp' },
};

function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, val: unknown) =>
    val && typeof val === 'object' && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : val,
  );
}

function collectProfiles(): { profiles: ReadonlyMap<string, MediaFixProfile>; conflicts: readonly string[] } {
  const map = new Map<string, MediaFixProfile & { usedBy: { connectorId: ConnectorId; postTypeId: string }[] }>();
  const conflicts: string[] = [];
  for (const connectorId of CONNECTOR_IDS) {
    const platform = getPlatform(connectorId);
    for (const [postTypeId, rules] of Object.entries(platform.mediaRules)) {
      for (const kind of ['image', 'video'] as const) {
        const r = rules[kind];
        if (!r?.fixProfile) continue;
        const existing = map.get(r.fixProfile);
        if (existing) {
          if (existing.kind !== kind || stableJson(existing.rules) !== stableJson(r)) conflicts.push(r.fixProfile);
          existing.usedBy.push({ connectorId, postTypeId });
          continue;
        }
        const out =
          kind === 'image' ? IMAGE_MIME[imageFixTarget(r as ImageRules) ?? 'jpeg'] ?? { mime: 'image/jpeg', ext: 'jpg' } : { mime: 'video/mp4', ext: 'mp4' };
        map.set(r.fixProfile, { profile: r.fixProfile, kind, rules: r, usedBy: [{ connectorId, postTypeId }], ...out });
      }
    }
  }
  return { profiles: map, conflicts };
}

const PROFILE_TABLE = collectProfiles();

/** Every fix profile named in the platform data (e.g. ig_image_jpeg, ig_reel_h264, yt_mp4, sandbox_mp4). */
export const MEDIA_FIX_PROFILES: ReadonlyMap<string, MediaFixProfile> = PROFILE_TABLE.profiles;
/** Profiles named by two rule sets that differ (must be empty; a unit test checks it). */
export const MEDIA_FIX_PROFILE_CONFLICTS: readonly string[] = PROFILE_TABLE.conflicts;

export function mediaFixProfile(profile: string): MediaFixProfile | null {
  return MEDIA_FIX_PROFILES.get(profile) ?? null;
}

/** Validates a rendition (or any probe) against a fix profile's rules: what the fix must achieve. */
export function evaluateForProfile(profile: MediaFixProfile, input: MediaRuleInput): ValidationResult[] {
  const first = profile.usedBy[0];
  const platformName = first ? getPlatform(first.connectorId).name : profile.profile;
  const ctx: Ctx = { platformName, postTypeLabel: first ? (postTypeOf(first.connectorId, first.postTypeId)?.label ?? '') : '' };
  const probe = input.probe;
  if (!probe || probe.kind !== profile.kind) return [result(ctx, 'blocking', 'media.probe', 'The fixed copy could not be read.')];
  return probe.kind === 'image'
    ? evaluateImageRules(probe, input.bytes, profile.rules as ImageRules, ctx)
    : evaluateVideoRules(probe, input.bytes, profile.rules as VideoRules, ctx);
}

/** True when nothing in `results` is fixable or blocking. */
export function allPass(results: readonly ValidationResult[]): boolean {
  return worstValidationStatus(results) === 'pass';
}
