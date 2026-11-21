/**
 * Audio on Reels (platforms/instagram.md §4b): reading Meta's Audio API answers into tracks, the
 * `audio_configuration` a reel container carries, and the notes shown when the search cannot run.
 * Pure functions; index.ts makes the calls.
 */
import type { InstagramSettings } from '@cloudclipp/shared';
import type { AudioTrackResult, ConnectorError } from '../sdk';
import { audioItemSchema, type AudioItem } from './api';

export const AUDIO_TEXT = {
  searchBusy: "Instagram's audio search did not answer. Try again in a moment.",
  searchRefused: 'Instagram did not allow an audio search for this account',
  searchUnreadable: 'Instagram returned an unreadable audio list. Try again in a moment.',
} as const;

/** Most tracks one search shows. */
export const AUDIO_RESULT_LIMIT = 25;

/** Only https links reach the browser (pictures and previews are shown straight from Meta). */
function httpsOrNull(v: string | null | undefined): string | null {
  if (!v) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function textOrNull(v: string | null | undefined): string | null {
  const t = v?.trim();
  return t ? t : null;
}

function trackOf(item: AudioItem, type: AudioTrackResult['type']): AudioTrackResult | null {
  const title = textOrNull(item.title);
  if (!title) return null;
  const duration = item.duration_in_ms;
  return {
    id: item.audio_id,
    type,
    title,
    artist: type === 'music' ? textOrNull(item.display_artist) : null,
    username: type === 'original_sound' ? textOrNull(item.ig_username)?.replace(/^@/, '') ?? null : null,
    durationMs: typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 ? Math.round(duration) : null,
    coverUrl: httpsOrNull(item.cover_artwork_thumbnail_uri ?? item.cover_artwork_thumbnail_url ?? item.profile_picture_url),
    previewUrl: httpsOrNull(item.download_url),
  };
}

/**
 * The tracks of one `GET /ig_audio` answer, of the type asked for. Items without an id or a title,
 * and repeats, are left out; at most AUDIO_RESULT_LIMIT.
 */
export function tracksOf(data: readonly unknown[], type: AudioTrackResult['type']): AudioTrackResult[] {
  const out: AudioTrackResult[] = [];
  const seen = new Set<string>();
  for (const raw of data) {
    const parsed = audioItemSchema.safeParse(raw);
    if (!parsed.success) continue;
    const track = trackOf(parsed.data, type);
    if (!track || seen.has(track.id)) continue;
    seen.add(track.id);
    out.push(track);
    if (out.length >= AUDIO_RESULT_LIMIT) break;
  }
  return out;
}

/** The note when Meta's audio search could not run: never an error, the box keeps working. */
export function audioSearchNote(err: ConnectorError): string {
  if (err.kind === 'auth_revoked' || err.kind === 'auth_expired') return err.userMessage;
  if (err.kind === 'transient' || err.kind === 'rate_limited') return AUDIO_TEXT.searchBusy;
  return `${AUDIO_TEXT.searchRefused}: ${err.userMessage}`;
}

/** `audio_configuration` for a reel container (spec §4b), or nothing when the reel has no audio. */
export function audioParam(settings: InstagramSettings): { audio_configuration?: string } {
  const a = settings.audio;
  if (!a) return {};
  return { audio_configuration: JSON.stringify({ audio_id: a.id, audio_volume: a.audioVolume, video_volume: a.videoVolume }) };
}

/** What of the audio goes into a reel's container fingerprint (nothing when unset). */
export function audioFingerprint(settings: InstagramSettings): { audio?: [string, number, number] } {
  const a = settings.audio;
  return a ? { audio: [a.id, a.audioVolume, a.videoVolume] } : {};
}
