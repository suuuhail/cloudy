/**
 * What cloudy-push checks in a video file before it is uploaded: that it exists, its size, its
 * shape and length (ffprobe), and its SHA-256 (so a file is sent once and its ledger entry is
 * tied to exactly these bytes).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { FACEBOOK_LIMITS, INSTAGRAM_LIMITS, YOUTUBE_LIMITS } from '../../app/packages/shared/src/index';
import type { Finding } from './rules';

const MB = 1024 * 1024;
/** Above this a single upload to the hosting gets slow (Shorts only: memory note, 2026-11). */
export const WARN_BYTES = 70 * MB;
/** cloudy-push refuses bigger files: one request per file, and Shorts never need more. */
export const MAX_BYTES = 256 * MB;

export interface VideoFacts {
  bytes: number;
  sha256: string;
  width: number | null;
  height: number | null;
  durationSec: number | null;
}

export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path)
      .on('data', (chunk) => h.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
}

/** Width, height and length from ffprobe (null when ffprobe is missing or the file is unreadable). */
export function probe(path: string): { width: number | null; height: number | null; durationSec: number | null } {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', path], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0 || !r.stdout) return { width: null, height: null, durationSec: null };
  try {
    const j = JSON.parse(r.stdout) as { streams?: { width?: number; height?: number }[]; format?: { duration?: string } };
    const s = j.streams?.[0];
    const d = Number(j.format?.duration);
    return { width: s?.width ?? null, height: s?.height ?? null, durationSec: Number.isFinite(d) ? d : null };
  } catch {
    return { width: null, height: null, durationSec: null };
  }
}

export async function videoFacts(path: string): Promise<VideoFacts> {
  const bytes = statSync(path).size;
  return { bytes, sha256: await sha256File(path), ...probe(path) };
}

/**
 * Why a clip cannot be a Facebook reel (platforms/facebook.md §5: 3 to 90 seconds, at least
 * 540 × 960), or null when it can or when its facts are unknown (Cloudy's own checks then decide).
 * Such a clip still goes to its other channels; only its Facebook post is left out.
 */
export function facebookSkipReason(facts: Pick<VideoFacts, 'width' | 'height' | 'durationSec'> | null): string | null {
  if (!facts || facts.durationSec === null) return null;
  if (facts.durationSec > FACEBOOK_LIMITS.reelMaxDurationSec) return `it lasts ${facts.durationSec.toFixed(1)} s, over Facebook's ${FACEBOOK_LIMITS.reelMaxDurationSec} s for a reel`;
  if (facts.durationSec < FACEBOOK_LIMITS.reelMinDurationSec) return `it lasts ${facts.durationSec.toFixed(1)} s; Facebook reels need at least ${FACEBOOK_LIMITS.reelMinDurationSec} s`;
  if (facts.width !== null && facts.height !== null && (Math.min(facts.width, facts.height) < FACEBOOK_LIMITS.reelMinShortSide || Math.max(facts.width, facts.height) < FACEBOOK_LIMITS.reelMinLongSide)) {
    return `it is ${facts.width}x${facts.height}; Facebook reels need at least ${FACEBOOK_LIMITS.reelMinShortSide}x${FACEBOOK_LIMITS.reelMinLongSide}`;
  }
  return null;
}

/** The checks on one video. `youtube`/`instagram`/`facebook`: the platforms Cloudy posts it to. */
export function videoFindings(clipId: string, path: string, facts: VideoFacts | null, platforms: { youtube: boolean; instagram: boolean; facebook?: boolean }): Finding[] {
  const out: Finding[] = [];
  const err = (message: string) => out.push({ level: 'error', clipId, message });
  const warn = (message: string) => out.push({ level: 'warn', clipId, message });
  if (!existsSync(path) || !facts) {
    err(`The video is missing: ${path}`);
    return out;
  }
  if (!/\.(mp4|mov)$/i.test(path)) err('Only .mp4 or .mov videos are handed off');
  if (facts.bytes > MAX_BYTES) err(`The video is ${(facts.bytes / MB).toFixed(0)} MB; cloudy-push sends at most ${MAX_BYTES / MB} MB`);
  else if (facts.bytes > WARN_BYTES) warn(`The video is ${(facts.bytes / MB).toFixed(0)} MB: the upload will be slow`);
  if (facts.width === null || facts.height === null || facts.durationSec === null) {
    warn('ffprobe could not read the video (is ffmpeg installed?): shape and length not checked');
    return out;
  }
  if (facts.height < facts.width) err(`The video is ${facts.width}x${facts.height}; clips must be vertical`);
  if (platforms.youtube && facts.durationSec > YOUTUBE_LIMITS.shortsMaxDurationSec) err(`It lasts ${facts.durationSec.toFixed(1)} s: over ${YOUTUBE_LIMITS.shortsMaxDurationSec} s it is not a YouTube Short`);
  if (platforms.instagram && facts.durationSec < INSTAGRAM_LIMITS.reelMinDurationSec) err(`It lasts ${facts.durationSec.toFixed(1)} s: Instagram needs at least ${INSTAGRAM_LIMITS.reelMinDurationSec} s`);
  if (platforms.instagram && facts.durationSec > INSTAGRAM_LIMITS.reelMaxDurationSec) err(`It lasts ${facts.durationSec.toFixed(1)} s: over Instagram's ${INSTAGRAM_LIMITS.reelMaxDurationSec} s`);
  const fb = platforms.facebook ? facebookSkipReason(facts) : null;
  if (fb) warn(`Not posted to Facebook: ${fb}. Its other channels still get it`);
  return out;
}
