/**
 * Probe (sharp / ffprobe) and platform media rules on real files generated with ffmpeg.
 */
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { displaySize, worstValidationStatus, type ImageProbe, type MediaProbe, type ValidationResult, type VideoProbe } from '@cloudclipp/shared';
import { evaluateAssetForPostType, MEDIA_FIX_PROFILE_CONFLICTS, MEDIA_FIX_PROFILES } from '@cloudclipp/shared/media-extra/rules';
import { detectMediaType } from '../../src/media/magic';
import { probeImage, probeVideo, sniffFile } from '../../src/media/probe';
import { makeMediaFixtures, type FixtureName, type MediaFixtures } from './fixtures';

// ffmpeg work: generous limits even when run under a project with shorter defaults.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 300_000 });

let fx: MediaFixtures;
const probes = new Map<FixtureName, MediaProbe>();

const VIDEOS = ['h264', 'hevc', 'hdr', 'mkv', 'webm', 'hiAudio', 'fast', 'short', 'wide', 'rotated'] as const;
const IMAGES = ['png', 'wideJpeg', 'tallJpeg', 'tinyJpeg', 'exifJpeg', 'squareJpeg', 'webp'] as const;

beforeAll(async () => {
  fx = await makeMediaFixtures([...VIDEOS, ...IMAGES, 'gif', 'text']);
  for (const v of VIDEOS) probes.set(v, await probeVideo(fx.tools, fx.path(v)));
  for (const i of IMAGES) probes.set(i, await probeImage(fx.tools, fx.path(i)));
});
afterAll(async () => {
  await fx?.cleanup();
});

function video(name: FixtureName): VideoProbe {
  const p = probes.get(name);
  if (p?.kind !== 'video') throw new Error(`${name} is not a video probe`);
  return p;
}
function image(name: FixtureName): ImageProbe {
  const p = probes.get(name);
  if (p?.kind !== 'image') throw new Error(`${name} is not an image probe`);
  return p;
}
function check(connector: 'instagram' | 'youtube' | 'sandbox', postType: string, name: FixtureName): ValidationResult[] {
  const probe = probes.get(name) ?? null;
  return evaluateAssetForPostType(connector, postType, { kind: probe?.kind ?? 'video', bytes: probe?.bytes ?? 0, probe });
}
const rules = (rs: ValidationResult[], status?: string) => rs.filter((r) => status === undefined || r.status === status).map((r) => r.rule).sort();

describe('magic-byte detection', () => {
  it('detects accepted and refused types from the first bytes', async () => {
    const expectations: [FixtureName, string, boolean][] = [
      ['h264', 'mp4', true],
      ['hevc', 'mp4', true],
      ['webm', 'webm', true],
      ['mkv', 'mkv', false],
      ['png', 'png', true],
      ['squareJpeg', 'jpeg', true],
      ['webp', 'webp', true],
      ['gif', 'gif', false],
    ];
    for (const [name, format, accepted] of expectations) {
      const d = await sniffFile(fx.path(name));
      expect(d?.format, name).toBe(format);
      expect(d?.accepted, name).toBe(accepted);
    }
    expect(await sniffFile(fx.path('text'))).toBeNull();
  });

  it('recognises MOV, HEIC and audio-only ftyp brands', () => {
    const ftyp = (major: string, ...compat: string[]) => {
      const brands = [major, '\0\0\0\0', ...compat].join('');
      const size = 8 + brands.length;
      return Buffer.concat([Buffer.from([0, 0, 0, size]), Buffer.from(`ftyp${brands}`, 'latin1')]);
    };
    expect(detectMediaType(ftyp('qt  ', 'qt  '))?.format).toBe('mov');
    expect(detectMediaType(ftyp('heic', 'mif1', 'heic'))?.format).toBe('heic');
    expect(detectMediaType(ftyp('mif1', 'heic'))?.format).toBe('heic');
    expect(detectMediaType(ftyp('avif', 'mif1'))?.accepted).toBe(false);
    expect(detectMediaType(ftyp('M4A ', 'isom'))?.kind).toBe('audio');
    expect(detectMediaType(ftyp('isom', 'iso2', 'avc1', 'mp41'))?.mime).toBe('video/mp4');
  });
});

describe('probe', () => {
  it('reads H.264 video: codec, profile, pix_fmt, fps, size, duration, bitrates, audio', () => {
    const p = video('h264');
    expect(p).toMatchObject({ container: 'mp4', videoCodec: 'h264', videoProfile: 'High', pixFmt: 'yuv420p', width: 1080, height: 1920, rotation: 0, fps: 30, hdr: false });
    expect(p.durationSec).toBeGreaterThan(3.9);
    expect(p.durationSec).toBeLessThan(4.2);
    expect(p.bitrate).toBeGreaterThan(0);
    expect(p.videoBitrate).toBeGreaterThan(0);
    expect(p.audio).toMatchObject({ codec: 'aac', sampleRate: 48000, channels: 1 });
  });

  it('detects HEVC and HDR (smpte2084 transfer)', () => {
    expect(video('hevc')).toMatchObject({ videoCodec: 'hevc', hdr: false });
    expect(video('hdr')).toMatchObject({ videoCodec: 'hevc', videoProfile: 'Main 10', pixFmt: 'yuv420p10le', colorTransfer: 'smpte2084', colorPrimaries: 'bt2020', hdr: true });
  });

  it('reports containers, VP9/Opus, high sample rates and frame rates', () => {
    expect(video('mkv')).toMatchObject({ container: 'mkv', videoCodec: 'h264' });
    expect(video('webm')).toMatchObject({ container: 'webm', videoCodec: 'vp9', audio: { codec: 'opus' } });
    expect(video('hiAudio').audio?.sampleRate).toBe(96000);
    expect(video('fast').fps).toBe(120);
  });

  it('applies the display rotation to the displayed size', () => {
    const p = video('rotated');
    expect(p.width).toBe(2160);
    expect(p.height).toBe(1080);
    expect(p.rotation % 180).toBe(90);
    expect(displaySize(p)).toEqual({ width: 1080, height: 2160 });
  });

  it('reads images with sharp, including EXIF orientation', async () => {
    expect(image('png')).toMatchObject({ format: 'png', width: 1200, height: 1200, orientation: 1 });
    expect(image('webp')).toMatchObject({ format: 'webp', width: 800, height: 1000 });
    const exif = image('exifJpeg');
    expect(exif).toMatchObject({ format: 'jpeg', width: 1500, height: 1000, orientation: 6 });
    expect(displaySize(exif)).toEqual({ width: 1000, height: 1500 });
    expect(exif.bytes).toBe((await readFile(fx.path('exifJpeg'))).length);
  });

  it('refuses files that are not media', async () => {
    await expect(probeVideo(fx.tools, fx.path('text'))).rejects.toMatchObject({ code: 'unreadable_media' });
    await expect(probeImage(fx.tools, fx.path('text'))).rejects.toMatchObject({ code: 'unreadable_media' });
  });
});

describe('rules: Instagram', () => {
  it('passes a compliant 9:16 H.264 reel', () => {
    const rs = check('instagram', 'reel', 'h264');
    expect(worstValidationStatus(rs)).toBe('pass');
    expect(rs.filter((r) => r.severity === undefined)).toEqual([]);
  });

  it('marks HEVC and HDR reels fixable with the ig_reel_h264 transcode', () => {
    const hevc = check('instagram', 'reel', 'hevc');
    expect(rules(hevc, 'fixable')).toEqual(['video.codec']);
    const hdr = check('instagram', 'reel', 'hdr');
    expect(rules(hdr, 'fixable')).toEqual(['video.codec', 'video.hdr']);
    for (const r of hdr.filter((x) => x.status === 'fixable')) expect(r.fix).toMatchObject({ kind: 'video_transcode', profile: 'ig_reel_h264' });
    expect(worstValidationStatus(hdr)).toBe('fixable');
  });

  it('flags container, codec and audio of VP9/Opus WebM as fixable', () => {
    expect(rules(check('instagram', 'reel', 'webm'), 'fixable')).toEqual(['video.audio_codec', 'video.codec', 'video.container']);
  });

  it('flags 96 kHz audio, 120 fps and over-wide video as fixable', () => {
    expect(rules(check('instagram', 'reel', 'hiAudio'), 'fixable')).toEqual(['video.audio_sample_rate']);
    expect(rules(check('instagram', 'reel', 'fast'), 'fixable')).toEqual(['video.fps']);
    const wide = check('instagram', 'reel', 'wide');
    expect(rules(wide, 'fixable')).toContain('video.width');
    expect(rules(wide, 'blocking')).toEqual([]);
  });

  it('uses the displayed (rotated) width', () => {
    expect(rules(check('instagram', 'reel', 'rotated'), 'fixable')).toEqual([]);
  });

  it('blocks reels shorter than 3 s', () => {
    const rs = check('instagram', 'reel', 'short');
    expect(rules(rs, 'blocking')).toEqual(['video.duration.min']);
    expect(worstValidationStatus(rs)).toBe('blocking');
  });

  it('blocks a video for the image post type, and an image for reels', () => {
    expect(rules(check('instagram', 'image', 'h264'), 'blocking')).toEqual(['media.kind']);
    expect(rules(check('instagram', 'reel', 'squareJpeg'), 'blocking')).toEqual(['media.kind']);
  });

  it('passes a square JPEG and marks PNG / WebP fixable (convert to JPEG)', () => {
    expect(check('instagram', 'image', 'squareJpeg')).toEqual([]);
    const png = check('instagram', 'image', 'png');
    expect(rules(png)).toEqual(['image.format']);
    expect(png[0]?.fix).toMatchObject({ kind: 'image_convert', profile: 'ig_image_jpeg' });
    expect(rules(check('instagram', 'image', 'webp'))).toEqual(['image.format']);
  });

  it('marks odd aspect ratios fixable by padding and wide images by downscaling', () => {
    const wide = check('instagram', 'image', 'wideJpeg');
    expect(rules(wide, 'fixable')).toEqual(['image.aspect', 'image.width.max']);
    expect(wide.find((r) => r.rule === 'image.aspect')?.fix).toMatchObject({ kind: 'image_pad', label: 'Pad to 1.91:1' });
    const tall = check('instagram', 'image', 'tallJpeg');
    expect(rules(tall, 'fixable')).toEqual(['image.aspect']);
    expect(tall[0]?.fix?.label).toBe('Pad to 4:5');
  });

  it('uses the EXIF-oriented size for the aspect ratio', () => {
    // Stored 3:2 (allowed) but displayed 2:3 (too tall).
    expect(rules(check('instagram', 'image', 'exifJpeg'), 'fixable')).toEqual(['image.aspect']);
  });

  it('blocks images narrower than 320 px (no upscaling fix)', () => {
    expect(rules(check('instagram', 'image', 'tinyJpeg'), 'blocking')).toEqual(['image.width.min']);
  });

  it('checks every carousel item with the image or video rules', () => {
    expect(rules(check('instagram', 'carousel', 'png'), 'fixable')).toEqual(['image.format']);
    expect(rules(check('instagram', 'carousel', 'hdr'), 'fixable')).toEqual(['video.codec', 'video.hdr']);
  });
});

describe('rules: YouTube', () => {
  it('passes H.264, HEVC, HDR and VP9 WebM (YouTube accepts them)', () => {
    for (const name of ['h264', 'hevc', 'hdr', 'webm', 'hiAudio', 'fast', 'wide'] as const) {
      expect(worstValidationStatus(check('youtube', 'video', name)), name).toBe('pass');
    }
  });

  it('marks MKV fixable with a remux (codecs already comply)', () => {
    const rs = check('youtube', 'video', 'mkv');
    expect(rules(rs, 'fixable')).toEqual(['video.container']);
    expect(rs.find((r) => r.rule === 'video.container')?.fix).toMatchObject({ kind: 'video_remux', profile: 'yt_mp4' });
  });

  it('labels vertical videos of 3 minutes or less as Shorts', () => {
    const rs = check('youtube', 'video', 'h264');
    expect(rs.find((r) => r.rule === 'video.shorts')).toMatchObject({ status: 'pass', severity: 'info', message: 'Will appear as a Short.' });
    expect(check('youtube', 'video', 'wide').find((r) => r.rule === 'video.shorts')).toBeUndefined();
  });

  it('refuses images', () => {
    expect(rules(check('youtube', 'video', 'png'), 'blocking')).toEqual(['media.kind']);
  });
});

describe('fix profiles', () => {
  it('derives one consistent profile table from the platform data', () => {
    expect(MEDIA_FIX_PROFILE_CONFLICTS).toEqual([]);
    expect([...MEDIA_FIX_PROFILES.keys()].sort()).toEqual(['fb_image_jpeg', 'fb_reel_h264', 'ig_image_jpeg', 'ig_reel_h264', 'li_image_jpeg', 'li_video_mp4', 'sandbox_mp4', 'yt_mp4']);
    expect(MEDIA_FIX_PROFILES.get('li_image_jpeg')).toMatchObject({ kind: 'image', mime: 'image/jpeg', ext: 'jpg' });
    expect(MEDIA_FIX_PROFILES.get('li_video_mp4')).toMatchObject({ kind: 'video', mime: 'video/mp4', ext: 'mp4' });
    expect(MEDIA_FIX_PROFILES.get('ig_image_jpeg')).toMatchObject({ kind: 'image', mime: 'image/jpeg', ext: 'jpg' });
    expect(MEDIA_FIX_PROFILES.get('ig_reel_h264')).toMatchObject({ kind: 'video', mime: 'video/mp4', ext: 'mp4' });
    expect(MEDIA_FIX_PROFILES.get('fb_image_jpeg')).toMatchObject({ kind: 'image', mime: 'image/jpeg', ext: 'jpg', usedBy: [{ connectorId: 'facebook', postTypeId: 'image' }] });
    expect(MEDIA_FIX_PROFILES.get('fb_reel_h264')).toMatchObject({ kind: 'video', mime: 'video/mp4', ext: 'mp4', usedBy: [{ connectorId: 'facebook', postTypeId: 'reel' }] });
  });
});
