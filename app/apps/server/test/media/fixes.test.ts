/**
 * Fix paths on real files: image convert / downscale / pad, video remux vs transcode (with HDR
 * tone mapping, fps cap, scaling, audio-only re-encode). Every output must pass the profile rules.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPlatform, type ImageRules, type VideoRules } from '@cloudclipp/shared';
import { allPass, evaluateForProfile, mediaFixProfile, planVideoFix, type MediaFixProfile } from '@cloudclipp/shared/media-extra/rules';
import { buildVideoArgs, computeImageTarget, fixImage, fixVideo } from '../../src/media/fixes';
import { probeImage, probeVideo } from '../../src/media/probe';
import { detectToolCapabilities, type MediaToolCapabilities } from '../../src/media/tools';
import { makeMediaFixtures, type FixtureName, type MediaFixtures } from './fixtures';

// ffmpeg work: generous limits even when run under a project with shorter defaults.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 300_000 });

let fx: MediaFixtures;
let out: string;
let caps: MediaToolCapabilities;
let n = 0;

function profile(name: string): MediaFixProfile {
  const p = mediaFixProfile(name);
  if (!p) throw new Error(`no profile ${name}`);
  return p;
}
const IG_IMAGE = profile('ig_image_jpeg');
const IG_REEL = profile('ig_reel_h264');
const YT = profile('yt_mp4');

beforeAll(async () => {
  fx = await makeMediaFixtures(['png', 'wideJpeg', 'tallJpeg', 'exifJpeg', 'hdr', 'hevc', 'mkv', 'hiAudio', 'fast', 'webm', 'h264']);
  out = await mkdtemp(join(tmpdir(), 'cc-media-out-'));
  caps = await detectToolCapabilities(fx.tools);
});
afterAll(async () => {
  await fx?.cleanup();
  if (out) await rm(out, { recursive: true, force: true });
});

async function runImageFix(name: FixtureName) {
  const input = fx.path(name);
  const probe = await probeImage(fx.tools, input);
  const output = join(out, `img-${++n}.jpg`);
  const res = await fixImage({ tools: fx.tools, input, probe, rules: IG_IMAGE.rules as ImageRules, output, tmpPath: async (ext) => join(out, `scratch-${++n}.${ext}`) });
  const outProbe = await probeImage(fx.tools, output);
  const check = evaluateForProfile(IG_IMAGE, { kind: 'image', bytes: outProbe.bytes, probe: outProbe });
  return { res, outProbe, check };
}

async function runVideoFix(name: FixtureName, p: MediaFixProfile) {
  const input = fx.path(name);
  const probe = await probeVideo(fx.tools, input);
  const output = join(out, `vid-${++n}.mp4`);
  const res = await fixVideo({ tools: fx.tools, caps, input, probe, rules: p.rules as VideoRules, output });
  const outProbe = await probeVideo(fx.tools, output);
  const check = evaluateForProfile(p, { kind: 'video', bytes: outProbe.bytes, probe: outProbe });
  return { probe, res, outProbe, check };
}

describe('image target geometry', () => {
  const rules = IG_IMAGE.rules as ImageRules;
  it('pads too-tall images to 4:5 and too-wide images to 1.91:1, then fits 1440 px', () => {
    expect(computeImageTarget(1080, 1920, rules)).toEqual({ width: 1440, height: 1800, padded: true });
    const wide = computeImageTarget(2000, 800, rules);
    expect(wide.width).toBe(1440);
    expect(wide.width / wide.height).toBeLessThanOrEqual(1.91);
    expect(wide.width / wide.height).toBeGreaterThan(1.9);
    expect(wide.padded).toBe(true);
  });
  it('only downscales images already inside the range, and never upscales', () => {
    expect(computeImageTarget(3000, 3000, rules)).toEqual({ width: 1440, height: 1440, padded: false });
    expect(computeImageTarget(800, 1000, rules)).toEqual({ width: 800, height: 1000, padded: false });
  });
  it('keeps every computed canvas inside the allowed aspect range', () => {
    for (let w = 300; w <= 5000; w += 397) {
      for (let h = 300; h <= 5000; h += 389) {
        const t = computeImageTarget(w, h, rules);
        const r = t.width / t.height;
        expect(r, `${w}x${h}`).toBeGreaterThanOrEqual(0.8);
        expect(r, `${w}x${h}`).toBeLessThanOrEqual(1.91);
        expect(t.width, `${w}x${h}`).toBeLessThanOrEqual(1440);
      }
    }
  });
});

describe('image fixes (ig_image_jpeg)', () => {
  it('converts PNG to an sRGB JPEG at quality 90', async () => {
    const { res, outProbe, check } = await runImageFix('png');
    expect(outProbe).toMatchObject({ format: 'jpeg', width: 1200, height: 1200 });
    expect(outProbe.colorSpace).toBe('srgb');
    expect(res.quality).toBe(90);
    expect(allPass(check)).toBe(true);
  });

  it('downscales and pads a 2.5:1 image to 1.91:1 at 1440 px', async () => {
    const { outProbe, check } = await runImageFix('wideJpeg');
    expect(outProbe.width).toBe(1440);
    expect(outProbe.width / outProbe.height).toBeLessThanOrEqual(1.91);
    expect(allPass(check)).toBe(true);
  });

  it('pads a 9:16 image to 4:5', async () => {
    const { outProbe, check } = await runImageFix('tallJpeg');
    expect({ w: outProbe.width, h: outProbe.height }).toEqual({ w: 1440, h: 1800 });
    expect(allPass(check)).toBe(true);
  });

  it('bakes the EXIF orientation in (output is upright, orientation 1)', async () => {
    const { outProbe, check } = await runImageFix('exifJpeg');
    expect(outProbe.orientation).toBe(1);
    // Displayed 1000x1500 (2:3) -> padded to 4:5 = 1200x1500.
    expect({ w: outProbe.width, h: outProbe.height }).toEqual({ w: 1200, h: 1500 });
    expect(allPass(check)).toBe(true);
  });
});

describe('video fix planning', () => {
  it('remuxes when only the container is wrong, transcodes otherwise', async () => {
    const yt = YT.rules as VideoRules;
    const ig = IG_REEL.rules as VideoRules;
    expect(planVideoFix(await probeVideo(fx.tools, fx.path('mkv')), yt)).toMatchObject({ method: 'remux', copyVideo: true, copyAudio: true });
    expect(planVideoFix(await probeVideo(fx.tools, fx.path('hdr')), ig)).toMatchObject({ method: 'transcode', copyVideo: false, toneMap: true });
    expect(planVideoFix(await probeVideo(fx.tools, fx.path('hiAudio')), ig)).toMatchObject({ method: 'transcode', copyVideo: true, copyAudio: false });
    expect(planVideoFix(await probeVideo(fx.tools, fx.path('fast')), ig)).toMatchObject({ method: 'transcode', copyVideo: false, fpsCap: 60 });
  });

  it('builds argument arrays (no shell) with the H.264 High / yuv420p / AAC 48 kHz / faststart target', async () => {
    const probe = await probeVideo(fx.tools, fx.path('hdr'));
    const plan = planVideoFix(probe, IG_REEL.rules as VideoRules);
    const args = buildVideoArgs('in.mp4', 'out.mp4', probe, plan, { toneMap: true });
    const joined = args.join(' ');
    expect(joined).toContain('-c:v libx264 -profile:v high -pix_fmt yuv420p');
    expect(joined).toContain('-c:a copy'); // AAC 48 kHz already complies
    expect(joined).toContain('-movflags +faststart');
    expect(joined).toContain('tonemap=tonemap=hable');
    expect(joined).toContain('-maxrate 22500000');
    expect(args.at(-1)).toBe('out.mp4');
    const webm = await probeVideo(fx.tools, fx.path('webm'));
    const webmArgs = buildVideoArgs('in.webm', 'out.mp4', webm, planVideoFix(webm, IG_REEL.rules as VideoRules), { toneMap: true }).join(' ');
    expect(webmArgs).toContain('-c:a aac -b:a 128k -ar 48000');
    expect(webmArgs).not.toContain('tonemap');
  });
});

describe('video fixes', () => {
  it('remux path: MKV (H.264/AAC) becomes a faststart MP4 without re-encoding, passing yt_mp4', async () => {
    const { probe, res, outProbe, check } = await runVideoFix('mkv', YT);
    expect(res.plan.method).toBe('remux');
    expect(outProbe.container).toBe('mp4');
    expect(outProbe).toMatchObject({ videoCodec: 'h264', width: probe.width, height: probe.height, videoProfile: probe.videoProfile });
    expect(Math.abs(outProbe.durationSec - probe.durationSec)).toBeLessThan(0.2);
    expect(allPass(check)).toBe(true);
  });

  it('transcode path: HDR HEVC becomes SDR H.264 High yuv420p with AAC 48 kHz, passing ig_reel_h264', async () => {
    expect(caps.toneMap).toBe(true);
    const { res, outProbe, check } = await runVideoFix('hdr', IG_REEL);
    expect(res.plan.method).toBe('transcode');
    expect(res.toneMapSkipped).toBe(false);
    expect(outProbe).toMatchObject({
      container: 'mp4',
      videoCodec: 'h264',
      videoProfile: 'High',
      pixFmt: 'yuv420p',
      hdr: false,
      colorTransfer: 'bt709',
      width: 720,
      height: 1280,
      audio: { codec: 'aac', sampleRate: 48000 },
    });
    expect(allPass(check)).toBe(true);
  });

  it('transcodes 8-bit HEVC and VP9/Opus WebM to H.264/AAC MP4', async () => {
    for (const name of ['hevc', 'webm'] as const) {
      const { outProbe, check } = await runVideoFix(name, IG_REEL);
      expect(outProbe, name).toMatchObject({ container: 'mp4', videoCodec: 'h264', audio: { codec: 'aac' } });
      expect(allPass(check), name).toBe(true);
    }
  });

  it('copies a compliant video stream and re-encodes only the 96 kHz audio', async () => {
    const { probe, res, outProbe, check } = await runVideoFix('hiAudio', IG_REEL);
    expect(res.plan).toMatchObject({ copyVideo: true, copyAudio: false });
    expect(outProbe.videoProfile).toBe(probe.videoProfile);
    expect(outProbe.audio?.sampleRate).toBe(48000);
    expect(allPass(check)).toBe(true);
  });

  it('caps the frame rate at 60 fps', async () => {
    const { outProbe, check } = await runVideoFix('fast', IG_REEL);
    expect(outProbe.fps).toBe(60);
    expect(allPass(check)).toBe(true);
  });

  it('leaves a compliant file alone (nothing to fix means a pure remux)', async () => {
    const probe = await probeVideo(fx.tools, fx.path('h264'));
    expect(planVideoFix(probe, IG_REEL.rules as VideoRules).method).toBe('remux');
    expect(getPlatform('instagram').mediaRules.reel?.video?.fixProfile).toBe('ig_reel_h264');
  });
});
