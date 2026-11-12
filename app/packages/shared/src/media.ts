/**
 * Media probe summaries (first-run.md §10). The media module writes these into `asset.probe` /
 * `rendition.probe`; connectors' `validate()` and the media rules read them.
 */
import { z } from 'zod';
import type { AudioCodec, ImageFormat, VideoCodec, VideoContainer } from './platforms/types';

export const IMAGE_FORMATS = ['jpeg', 'png', 'webp', 'heic', 'gif', 'other'] as const;
export const VIDEO_CONTAINERS = ['mp4', 'mov', 'webm', 'mkv', 'avi', 'other'] as const;
export const VIDEO_CODECS = ['h264', 'hevc', 'vp9', 'av1', 'other'] as const;
export const AUDIO_CODECS = ['aac', 'opus', 'mp3', 'other'] as const;

/** Transfer characteristics that mean HDR (first-run.md §10). */
export const HDR_TRANSFERS = ['smpte2084', 'arib-std-b67'] as const;

export const imageProbeSchema = z.object({
  kind: z.literal('image'),
  format: z.enum(IMAGE_FORMATS),
  /** Stored pixel size (before EXIF orientation). */
  width: z.number().int(),
  height: z.number().int(),
  /** EXIF orientation 1-8 (1 = upright). Orientations 5-8 swap displayed width/height. */
  orientation: z.number().int().min(1).max(8).default(1),
  bytes: z.number().int(),
  hasAlpha: z.boolean().optional(),
  colorSpace: z.string().optional(),
  /** Frames (animated GIF/WebP). */
  pages: z.number().int().optional(),
});
export type ImageProbe = z.infer<typeof imageProbeSchema>;

export const audioProbeSchema = z.object({
  codec: z.enum(AUDIO_CODECS),
  codecName: z.string(),
  sampleRate: z.number().int().nullable(),
  channels: z.number().int().nullable(),
  bitrate: z.number().nullable(),
});

export const videoProbeSchema = z.object({
  kind: z.literal('video'),
  container: z.enum(VIDEO_CONTAINERS),
  /** ffprobe format_name as reported. */
  formatName: z.string(),
  durationSec: z.number(),
  bytes: z.number().int(),
  /** Overall bitrate (bits/s). */
  bitrate: z.number().nullable(),
  /** Coded size (before rotation). */
  width: z.number().int(),
  height: z.number().int(),
  /** Display rotation in degrees (0, 90, 180, 270). 90/270 swap displayed width/height. */
  rotation: z.number().int(),
  fps: z.number().nullable(),
  variableFrameRate: z.boolean().optional(),
  videoCodec: z.enum(VIDEO_CODECS),
  videoCodecName: z.string(),
  videoProfile: z.string().nullable(),
  pixFmt: z.string().nullable(),
  colorTransfer: z.string().nullable(),
  colorPrimaries: z.string().nullable(),
  hdr: z.boolean(),
  videoBitrate: z.number().nullable(),
  audio: audioProbeSchema.nullable(),
});
export type VideoProbe = z.infer<typeof videoProbeSchema>;

export const mediaProbeSchema = z.discriminatedUnion('kind', [imageProbeSchema, videoProbeSchema]);
export type MediaProbe = z.infer<typeof mediaProbeSchema>;

/** Displayed width/height after EXIF orientation or video rotation. */
export function displaySize(p: MediaProbe): { width: number; height: number } {
  const swap = p.kind === 'image' ? p.orientation >= 5 : Math.abs(p.rotation) % 180 === 90;
  return swap ? { width: p.height, height: p.width } : { width: p.width, height: p.height };
}

export function isHdrTransfer(transfer: string | null | undefined): boolean {
  return transfer !== null && transfer !== undefined && (HDR_TRANSFERS as readonly string[]).includes(transfer);
}

// Compile-time check that the probe enums stay aligned with the platform rule types.
type Assert<T extends true> = T;
export type _ProbeEnumsAligned = Assert<
  Exclude<ImageFormat, (typeof IMAGE_FORMATS)[number]> extends never
    ? Exclude<VideoContainer, (typeof VIDEO_CONTAINERS)[number]> extends never
      ? Exclude<VideoCodec, (typeof VIDEO_CODECS)[number]> extends never
        ? Exclude<AudioCodec, (typeof AUDIO_CODECS)[number]> extends never
          ? true
          : false
        : false
      : false
    : false
>;
