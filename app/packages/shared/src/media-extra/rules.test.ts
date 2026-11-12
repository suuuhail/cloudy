/**
 * Media pre-flight rules on synthetic probes (first-run.md §10; platforms/instagram.md §5,
 * platforms/youtube.md §5). Real-file probes and fixes are covered in apps/server/test/media.
 */
import { describe, expect, it } from 'vitest';
import type { ImageProbe, VideoProbe } from '../media';
import {
  aspectLabel,
  defaultPostTypeFor,
  estimateVideoFixBytes,
  evaluateAssetForPostType,
  fixProfileFor,
  MEDIA_FIX_PROFILE_CONFLICTS,
  planVideoFix,
  ratioLabel,
  validateMediaCount,
  worstValidationStatus,
} from './rules';
import { getPlatform } from '../platforms/index';
import type { VideoRules } from '../platforms/types';

const MB = 1024 * 1024;

function img(over: Partial<ImageProbe> = {}): ImageProbe {
  return { kind: 'image', format: 'jpeg', width: 1080, height: 1350, orientation: 1, bytes: 400_000, ...over };
}

function vid(over: Partial<VideoProbe> = {}): VideoProbe {
  return {
    kind: 'video',
    container: 'mp4',
    formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
    durationSec: 30,
    bytes: 20 * MB,
    bitrate: 5_500_000,
    width: 1080,
    height: 1920,
    rotation: 0,
    fps: 30,
    videoCodec: 'h264',
    videoCodecName: 'h264',
    videoProfile: 'High',
    pixFmt: 'yuv420p',
    colorTransfer: 'bt709',
    colorPrimaries: 'bt709',
    hdr: false,
    videoBitrate: 5_000_000,
    audio: { codec: 'aac', codecName: 'aac', sampleRate: 48000, channels: 2, bitrate: 128_000 },
    ...over,
  };
}

const ig = (postType: string, probe: ImageProbe | VideoProbe, bytes = probe.bytes) =>
  evaluateAssetForPostType('instagram', postType, { kind: probe.kind, bytes, probe, assetId: '00000000-0000-4000-8000-000000000001' });
const yt = (probe: VideoProbe) => evaluateAssetForPostType('youtube', 'video', { kind: 'video', bytes: probe.bytes, probe });
const ruleIds = (rs: { rule: string; status: string }[], status?: string) => rs.filter((r) => !status || r.status === status).map((r) => r.rule).sort();

describe('post type selection', () => {
  it('picks the single-kind post type first', () => {
    expect(defaultPostTypeFor('instagram', 'image')).toBe('image');
    expect(defaultPostTypeFor('instagram', 'video')).toBe('reel');
    expect(defaultPostTypeFor('youtube', 'video')).toBe('video');
    expect(defaultPostTypeFor('youtube', 'image')).toBe('video');
    expect(defaultPostTypeFor('sandbox', 'image')).toBe('post');
  });

  it('maps post types to fix profiles', () => {
    expect(fixProfileFor('instagram', 'image', 'image')).toBe('ig_image_jpeg');
    expect(fixProfileFor('instagram', 'carousel', 'video')).toBe('ig_reel_h264');
    expect(fixProfileFor('youtube', 'video', 'video')).toBe('yt_mp4');
    expect(fixProfileFor('sandbox', 'post', 'image')).toBeNull();
    expect(MEDIA_FIX_PROFILE_CONFLICTS).toEqual([]);
  });
});

describe('Instagram images', () => {
  it('passes a 4:5 JPEG at 1080 px and 1.91:1 exactly', () => {
    expect(ig('image', img())).toEqual([]);
    expect(ig('image', img({ width: 1146, height: 600 }))).toEqual([]); // 1.91
  });

  it('flags just-outside ratios (no business tolerance): pad instead', () => {
    expect(ruleIds(ig('image', img({ width: 1200, height: 628 })), 'fixable')).toEqual(['image.aspect']); // 1.9108
  });

  it('converts HEIC, WebP and PNG; blocks unknown formats', () => {
    for (const format of ['heic', 'webp', 'png', 'gif'] as const) expect(ruleIds(ig('image', img({ format })), 'fixable'), format).toEqual(['image.format']);
    expect(ruleIds(ig('image', img({ format: 'other' })), 'blocking')).toEqual(['image.format']);
  });

  it('treats size over 8 MB as fixable by re-encoding', () => {
    const rs = ig('image', img({ bytes: 9 * MB }));
    expect(ruleIds(rs, 'fixable')).toEqual(['image.bytes']);
    expect(rs[0]?.fix).toMatchObject({ kind: 'image_convert', profile: 'ig_image_jpeg' });
    expect(rs[0]?.assetId).toBe('00000000-0000-4000-8000-000000000001');
  });

  it('uses the displayed size after EXIF orientation', () => {
    // Stored 1350x1080, displayed 1080x1350 (4:5): fine either way.
    expect(ig('image', img({ width: 1350, height: 1080, orientation: 6 }))).toEqual([]);
    // Stored 2000x1000 (too wide for 1440 px), displayed 1000x2000: only the aspect ratio is off.
    expect(ruleIds(ig('image', img({ width: 2000, height: 1000, orientation: 8 })), 'fixable')).toEqual(['image.aspect']);
  });
});

describe('Instagram video', () => {
  it('passes a compliant reel (with only an advisory for non 9:16)', () => {
    expect(ig('reel', vid())).toEqual([]);
    const landscape = ig('reel', vid({ width: 1920, height: 1080 }));
    expect(worstValidationStatus(landscape)).toBe('pass');
    expect(landscape.map((r) => [r.rule, r.severity])).toEqual([['video.aspect', 'info']]);
  });

  it('blocks reels over 15 minutes and under 3 seconds', () => {
    expect(ruleIds(ig('reel', vid({ durationSec: 15 * 60 + 1 })), 'blocking')).toContain('video.duration.max');
    expect(ruleIds(ig('reel', vid({ durationSec: 2.5 })), 'blocking')).toEqual(['video.duration.min']);
  });

  it('marks HDR HEVC fixable (transcode), not blocking', () => {
    const rs = ig('reel', vid({ videoCodec: 'hevc', videoCodecName: 'hevc', hdr: true, colorTransfer: 'arib-std-b67' }));
    expect(ruleIds(rs, 'fixable')).toEqual(['video.codec', 'video.hdr']);
    expect(worstValidationStatus(rs)).toBe('fixable');
  });

  it('size over 300 MB is fixable only when the capped re-encode fits', () => {
    // 60 s at 45 Mbps HEVC = ~320 MB; re-encoded at <= 25 Mbps it is ~190 MB.
    const big = vid({ durationSec: 60, bytes: 330 * MB, videoCodec: 'hevc', videoCodecName: 'hevc', videoBitrate: 45_000_000, bitrate: 45_200_000 });
    expect(ruleIds(ig('reel', big), 'fixable')).toEqual(['video.bitrate', 'video.bytes', 'video.codec']);
    // 14 min at 25 Mbps cannot fit 300 MB.
    const long = vid({ durationSec: 14 * 60, bytes: 2600 * MB, videoBitrate: 24_000_000, bitrate: 24_200_000 });
    expect(ruleIds(ig('reel', long), 'blocking')).toEqual(['video.bytes']);
  });

  it('plans a remux only when every stream complies', () => {
    const rules = getPlatform('instagram').mediaRules.reel?.video as VideoRules;
    expect(planVideoFix(vid({ container: 'webm' }), rules)).toMatchObject({ method: 'remux', copyVideo: true, copyAudio: true });
    expect(planVideoFix(vid({ audio: { codec: 'opus', codecName: 'opus', sampleRate: 48000, channels: 2, bitrate: 96_000 } }), rules)).toMatchObject({
      method: 'transcode',
      copyVideo: true,
      copyAudio: false,
    });
    expect(planVideoFix(vid({ fps: 120 }), rules)).toMatchObject({ method: 'transcode', copyVideo: false, fpsCap: 60 });
    expect(planVideoFix(vid({ width: 3840, height: 2160 }), rules)).toMatchObject({ copyVideo: false, maxWidth: 1920 });
    expect(planVideoFix(vid({ audio: null }), rules)).toMatchObject({ method: 'remux', copyAudio: false });
  });

  it('estimates the re-encoded size with the bitrate cap', () => {
    const rules = getPlatform('instagram').mediaRules.reel?.video as VideoRules;
    const p = vid({ durationSec: 80, videoCodec: 'hevc', videoBitrate: 40_000_000 });
    const est = estimateVideoFixBytes(p, planVideoFix(p, rules));
    expect(est).toBe(Math.ceil(((25_000_000 + 128_000) * 80) / 8));
  });

  it('checks every carousel item and the item count', () => {
    expect(ruleIds(ig('carousel', img({ format: 'png' })), 'fixable')).toEqual(['image.format']);
    expect(ruleIds(ig('carousel', vid({ hdr: true })), 'fixable')).toEqual(['video.hdr']);
    expect(validateMediaCount('instagram', 'carousel', ['image'])).toMatchObject([{ rule: 'media.count.min', status: 'blocking' }]);
    expect(validateMediaCount('instagram', 'carousel', ['image', 'video'])).toEqual([]);
    expect(validateMediaCount('instagram', 'carousel', Array(11).fill('image'))).toMatchObject([{ rule: 'media.count.max' }]);
    expect(validateMediaCount('instagram', 'nope', [])).toMatchObject([{ rule: 'media.post_type' }]);
  });

  it('reports wrong kinds, unknown post types and unreadable files as blocking', () => {
    expect(ruleIds(ig('image', vid()), 'blocking')).toEqual(['media.kind']);
    expect(ruleIds(evaluateAssetForPostType('instagram', 'story', { kind: 'image', bytes: 1, probe: img() }))).toEqual(['media.post_type']);
    expect(ruleIds(evaluateAssetForPostType('instagram', 'image', { kind: 'image', bytes: 1, probe: null }))).toEqual(['media.probe']);
  });
});

describe('YouTube video', () => {
  it('passes HDR, HEVC, WebM/VP9 and silent video', () => {
    expect(worstValidationStatus(yt(vid({ hdr: true, videoCodec: 'hevc' })))).toBe('pass');
    expect(worstValidationStatus(yt(vid({ container: 'webm', videoCodec: 'vp9', audio: null })))).toBe('pass');
  });

  it('marks unaccepted containers fixable: remux when codecs comply, transcode otherwise', () => {
    expect(yt(vid({ container: 'mkv' })).find((r) => r.rule === 'video.container')?.fix?.kind).toBe('video_remux');
    expect(yt(vid({ container: 'avi', videoCodec: 'other', videoCodecName: 'mpeg4' })).find((r) => r.rule === 'video.container')?.fix?.kind).toBe('video_transcode');
  });

  it('labels Shorts and warns near 3 minutes and above 15 minutes', () => {
    expect(yt(vid({ durationSec: 60 })).map((r) => r.rule)).toEqual(['video.shorts']);
    expect(yt(vid({ durationSec: 178 })).map((r) => [r.rule, r.severity])).toEqual([
      ['video.shorts', 'info'],
      ['video.shorts.length', 'warning'],
    ]);
    expect(yt(vid({ durationSec: 200 }))).toEqual([]);
    expect(yt(vid({ durationSec: 16 * 60, width: 1920, height: 1080 })).map((r) => [r.rule, r.status, r.severity])).toEqual([['video.duration.warn', 'pass', 'warning']]);
  });

  it('blocks videos over 12 hours', () => {
    expect(ruleIds(yt(vid({ durationSec: 12 * 3600 + 1, width: 1920, height: 1080 })), 'blocking')).toEqual(['video.duration.max']);
  });
});

describe('labels', () => {
  it('formats ratios', () => {
    expect(aspectLabel(1080, 1350)).toBe('4:5');
    expect(aspectLabel(1920, 1080)).toBe('16:9');
    expect(aspectLabel(2000, 799)).toBe('2.50:1');
    expect(ratioLabel(0.8)).toBe('4:5');
    expect(ratioLabel(1.91)).toBe('1.91:1');
  });
});
