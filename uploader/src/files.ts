/**
 * The two files cloudy-push reads (upload-automation-plan.md §3 and §4):
 *
 * - `posts.json`, one per batch, next to the batch's videos and POSTS.md: which clips, their
 *   YouTube titles and captions, and the Cloudy campaign they belong to;
 * - `posting-rules.json`, one for every campaign, in `<clips folder>/_cloudy/`: when posts may go
 *   out (windows, daily limits, gaps), Instagram places, and YouTube defaults.
 *
 * Both are data written by people or by the clipping skill, so both are checked before use.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { z } from './zod';
import { INSTAGRAM_AUDIO_ID_PATTERN, INSTAGRAM_AUDIO_TYPES, INSTAGRAM_AUDIO_VOLUME, INSTAGRAM_LOCATION_ID_PATTERN, isValidTimeZone } from '../../app/packages/shared/src/index';
import { parseSlot, parseWindow, type Window } from './timeplan';

// ------------------------------------------------------------------------------------------------
// posts.json
// ------------------------------------------------------------------------------------------------

const clipIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/, 'a clip id is letters, digits, . _ - (e.g. 01 or c24)');

export const postsFileSchema = z
  .object({
    version: z.literal(1),
    /** The campaign's name in Cloudy (letter case does not matter). */
    campaign: z.string().trim().min(1).max(80),
    /** A short name for this batch, part of each post's clientRef. Default: the folder name. */
    batch: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/)
      .optional(),
    /**
     * A track from Instagram's audio library added to every Instagram reel of the batch (Cloudy's
     * Instagram `audio` setting, spec §4b). Only for campaigns whose rules in Cloudy allow a track
     * (Audio: track-ok). Volumes 1-100: e.g. the track at 1 and the clip's own sound at 100.
     */
    instagramAudio: z
      .object({
        id: z.string().regex(INSTAGRAM_AUDIO_ID_PATTERN, 'not an Instagram audio id'),
        type: z.enum(INSTAGRAM_AUDIO_TYPES),
        title: z.string().trim().min(1).max(300),
        artist: z.string().max(300).optional(),
        audioVolume: z.number().int().min(INSTAGRAM_AUDIO_VOLUME.min).max(INSTAGRAM_AUDIO_VOLUME.max),
        videoVolume: z.number().int().min(INSTAGRAM_AUDIO_VOLUME.min).max(INSTAGRAM_AUDIO_VOLUME.max),
      })
      .optional(),
    clips: z
      .array(
        z.object({
          id: clipIdSchema,
          /** The video, relative to this file's folder. */
          file: z.string().min(1).max(260),
          /** The title: the YouTube title, and the first line of the Instagram caption. */
          title: z.string().max(200).nullable().optional(),
          /** The description with the mentions and hashtags: the YouTube description, and the Instagram caption under the title and an empty line. */
          caption: z.string().max(5000),
          /** Leave a clip out of every hand-off without deleting it (e.g. held back). */
          skip: z.boolean().optional(),
          note: z.string().max(500).optional(),
        }),
      )
      .min(1)
      .max(100),
  })
  .superRefine((f, ctx) => {
    const seen = new Set<string>();
    f.clips.forEach((c, i) => {
      if (seen.has(c.id.toLowerCase())) ctx.addIssue({ code: 'custom', path: ['clips', i, 'id'], message: `clip id ${c.id} is used twice` });
      seen.add(c.id.toLowerCase());
      if (/(^|[\\/])\.\.([\\/]|$)/.test(c.file) || /^[A-Za-z]:|^[\\/]/.test(c.file)) ctx.addIssue({ code: 'custom', path: ['clips', i, 'file'], message: 'the file must be inside the batch folder' });
    });
  });
export type PostsFile = z.output<typeof postsFileSchema>;

export interface Batch {
  /** The posts.json path. */
  path: string;
  dir: string;
  /** The batch name used in clientRefs. */
  name: string;
  posts: PostsFile;
}

function zodText(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join('.') || '(file)'}: ${i.message}`).join('; ');
}

/** Finds posts.json: the path itself, or the one file under a folder (its `output/` included). */
export function findPostsFile(target: string): string {
  const abs = resolve(target);
  if (!existsSync(abs)) throw new Error(`Not found: ${target}`);
  if (statSync(abs).isFile()) return abs;
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name.startsWith('.') || name === 'work' || name === '_archive') continue;
      const p = join(dir, name);
      const s = statSync(p);
      if (s.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (s.isFile() && name === 'posts.json') found.push(p);
    }
  };
  walk(abs, 0);
  if (found.length === 0) throw new Error(`No posts.json under ${target}. The clipping skill writes one next to POSTS.md`);
  if (found.length > 1) throw new Error(`More than one batch under ${target}; name one:\n  ${found.map((f) => relative(abs, f)).join('\n  ')}`);
  return found[0] as string;
}

export function loadBatch(target: string): Batch {
  const path = findPostsFile(target);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`${path} is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  const parsed = postsFileSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${path}: ${zodText(parsed.error)}`);
  const dir = dirname(path);
  const folder = basename(dir) === 'output' ? 'main' : basename(dir);
  const name = parsed.data.batch ?? folder.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 40);
  return { path, dir, name: name || 'main', posts: parsed.data };
}

// ------------------------------------------------------------------------------------------------
// posting-rules.json
// ------------------------------------------------------------------------------------------------

const windowList = z.array(z.string()).max(8);
const slotList = z.array(z.string()).max(24);
/** A platform's or a channel's timing: posting windows ("HH:MM-HH:MM"), exact posting times ("HH:MM"), or both. */
const timingFields = z.object({
  maxPerDay: z.number().int().min(1).max(50),
  minGapMinutes: z.number().int().min(0).max(24 * 60),
  windows: windowList.optional(),
  slots: slotList.optional(),
});
const platformTiming = timingFields.refine((t) => (t.windows?.length ?? 0) + (t.slots?.length ?? 0) > 0, 'give it windows or slots (posting times)');
const zoneSchema = z.string().refine(isValidTimeZone, 'not an IANA time zone');

export const postingRulesSchema = z.object({
  version: z.literal(1),
  /** The time zone the windows and slots are written in. It also decides what a day is for maxPerDay. */
  timezone: zoneSchema,
  /** A short name for that zone in the tables, e.g. IST. */
  timezoneLabel: z.string().trim().min(1).max(20).optional(),
  /** More clocks shown next to each planned time (the audiences), e.g. UK, US East, US West. */
  showZones: z.array(z.object({ label: z.string().trim().min(1).max(20), zone: zoneSchema })).max(4).default([]),
  horizonDays: z.number().int().min(1).max(30),
  /** Least time between any two posts on one account, whatever their campaign (campaigns sharing an account). */
  accountGapMinutes: z.number().int().min(0).max(24 * 60).default(10),
  /** How long after a slot's time a post may still take it (a later campaign on a shared account). */
  slotSpreadMinutes: z.number().int().min(5).max(120).default(30),
  earliestLeadMinutes: z.number().int().min(40).max(7 * 24 * 60),
  staggerSameClipMinutes: z.number().int().min(0).max(24 * 60),
  /**
   * When someone can submit a live link: posts of "link submitted after posting" campaigns go out
   * only then. Empty: no limit (every posting time is fine).
   */
  attendedWindows: windowList.default([]),
  youtube: z.object({ privacy: z.enum(['public', 'unlisted', 'private']), madeForKids: z.boolean() }),
  /** Short names for Instagram places (campaign details `place`). */
  places: z.record(
    z.string().regex(/^[a-z0-9-]{1,40}$/),
    z.object({ id: z.string().regex(INSTAGRAM_LOCATION_ID_PATTERN), name: z.string().min(1).max(200), address: z.string().max(300).optional() }),
  ),
  /** Timing per platform, for every channel of it. Facebook: Instagram's when not given. */
  platforms: z.object({ instagram: platformTiming, youtube: platformTiming, facebook: platformTiming.optional() }),
  /** Timing for one channel, by its @handle or display name in Cloudy (overrides its platform's). */
  channels: z.record(z.string().min(1).max(100), timingFields.partial()).default({}),
});
export type PostingRules = z.output<typeof postingRulesSchema>;

export interface ChannelTiming {
  maxPerDay: number;
  minGapMinutes: number;
  windows: Window[];
}

export function loadPostingRules(path: string): PostingRules {
  if (!existsSync(path)) throw new Error(`No posting rules at ${path}. Copy posting-rules.example.json there and set your windows, daily limits and gaps`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`${path} is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  const parsed = postingRulesSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${path}: ${zodText(parsed.error)}`);
  // Every window and slot must parse.
  const timings = [parsed.data.platforms.instagram, parsed.data.platforms.youtube, ...(parsed.data.platforms.facebook ? [parsed.data.platforms.facebook] : []), ...Object.values(parsed.data.channels)];
  for (const w of [...parsed.data.attendedWindows, ...timings.flatMap((t) => t.windows ?? [])]) parseWindow(w);
  for (const s of timings.flatMap((t) => t.slots ?? [])) parseSlot(s, parsed.data.slotSpreadMinutes);
  return parsed.data;
}

/** The short name of the rules' time zone for tables. */
export const zoneLabel = (rules: PostingRules): string => rules.timezoneLabel ?? rules.timezone;

/**
 * The timing of one channel: its own entry (by handle or name) over its platform's. A channel
 * entry that gives windows or slots replaces both of its platform's. A Facebook Page without a
 * `platforms.facebook` entry posts at Instagram's times.
 */
export function timingFor(rules: PostingRules, platform: 'instagram' | 'youtube' | 'facebook', channel: { handle: string | null; displayName: string }): ChannelTiming {
  const keys = [channel.handle ? `@${channel.handle.replace(/^@/, '')}` : null, channel.handle, channel.displayName].filter((k): k is string => Boolean(k));
  const own = keys.map((k) => rules.channels[k]).find((c) => c !== undefined) ?? {};
  const base = (platform === 'facebook' ? rules.platforms.facebook : rules.platforms[platform]) ?? rules.platforms.instagram;
  const times = own.windows !== undefined || own.slots !== undefined ? own : base;
  return {
    maxPerDay: own.maxPerDay ?? base.maxPerDay,
    minGapMinutes: own.minGapMinutes ?? base.minGapMinutes,
    windows: [...(times.windows ?? []).map(parseWindow), ...(times.slots ?? []).map((s) => parseSlot(s, rules.slotSpreadMinutes))].sort((a, b) => a.start - b.start),
  };
}
