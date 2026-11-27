/**
 * A campaign's profile on the PC (`<clips folder>/<campaign>/campaign.profile.json`, written by the
 * clipping skill from the campaign's brief; its `post` block is layout 2 of the skill's
 * campaign-profile.md §7) turned into the campaign's details in Cloudy (ADR 0012).
 *
 * `cloudy-push campaign <folder>` shows what it would save; with `--save` it makes the campaign in
 * Cloudy if it is not there, saves the details and sets the Active switch. The key needs `drafts`
 * (to make a campaign) and `campaigns` (to save details and the switch).
 *
 * The profile is data written from a brief: every value is checked here against Cloudy's own rules
 * (`campaignDetailsSchema`) and checked again by Cloudy when it is saved.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from './zod';
import {
  CAPTION_PARTS,
  DEFAULT_REMIND_AT_CLIPS_LEFT,
  campaignDetailsSchema,
  type CampaignDetails,
  type CampaignDetailsInput,
  type CaptionPart,
} from '../../app/packages/shared/src/index';

const PROFILE_FILE = 'campaign.profile.json';
const list = z.array(z.string()).default([]);

const postSchema = z.object({
  schema: z.literal(2),
  /** The campaign's name in Cloudy. */
  cloudy_campaign: z.string().trim().min(1).max(80),
  /** false: the campaign is set up switched off (e.g. paused by its creator). Omitted: left as it is (on for a new one). */
  active: z.boolean().optional(),
  marketplace: z.string().nullable().default(null),
  marketplace_ref: z.string().nullable().default(null),
  submit_url: z.string().nullable().default(null),
  gate: z.enum(['none', 'approve-before-post', 'submit-after-post']).nullable().default(null),
  submit_within_minutes: z.number().int().nullable().default(null),
  ends_on: z.string().nullable().default(null),
  route: z.record(z.string(), z.enum(['cloudy', 'manual'])).default({}),
  /** Channels by `@handle`, or `<name>-<platform>` (e.g. gigaholics-instagram, gigaholics-facebook). */
  channels: list,
  once_per_platform: z.boolean().default(true),
  place: z.string().nullable().default(null),
  audio: z.enum(['clip-only', 'track-ok']).default('clip-only'),
  title: z.object({ max_chars: z.number().int(), style: z.string().default('') }).nullable().default(null),
  caption: z.object({ parts: list, max_chars: z.number().int(), emoji: z.enum(['none', 'cta-only', 'some']), style: z.string().default('') }),
  required_lines: list,
  required_mentions: z.array(z.union([z.string(), z.array(z.string())])).default([]),
  required_words: list,
  required_hashtags: list,
  hashtag_count: z.tuple([z.number().int(), z.number().int()]),
  disclosure: z.object({ in_caption: z.union([z.literal(false), z.string()]).nullable(), platform_label: z.boolean().nullable() }),
  link_in_bio: z.string().nullable().default(null),
  no_urls_in_post: z.boolean().default(true),
  by_hand: list,
  open: list,
});

const profileSchema = z.object({
  banned_text: list,
  caution_text: list,
  post: postSchema,
});

export type ProfilePost = z.output<typeof postSchema>;

export interface Profile {
  path: string;
  /** The campaign's folder name inside the clips folder (Cloudy's `pcFolder`). */
  folder: string;
  post: ProfilePost;
  banned: string[];
  caution: string[];
}

/** The profile of a campaign folder, or the profile file itself. */
export function loadProfile(target: string): Profile {
  const abs = resolve(target);
  const path = existsSync(abs) && statSync(abs).isDirectory() ? join(abs, PROFILE_FILE) : abs;
  if (!existsSync(path)) throw new Error(`No ${PROFILE_FILE} at ${path}. Set the campaign up on the PC first (the clipping skill, step 1)`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`${path} is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  const parsed = profileSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${path}: its "post" block is not layout 2 (${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')})`);
  return { path, folder: basename(dirname(path)), post: parsed.data.post, banned: parsed.data.banned_text, caution: parsed.data.caution_text };
}

export interface ChannelLike {
  id: string;
  connectorId: string;
  displayName: string;
  handle: string | null;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * The connected channels the profile names, for the platforms Cloudy posts. `@handle` matches a
 * handle exactly; `<name>-<platform>` matches the one channel of that platform whose handle or
 * name contains the name. Anything else is a problem to fix in the profile.
 */
export function resolveChannels(post: ProfilePost, channels: readonly ChannelLike[]): { ids: string[]; problems: string[] } {
  const ids: string[] = [];
  const problems: string[] = [];
  for (const entry of post.channels) {
    let matches: ChannelLike[];
    if (entry.startsWith('@')) {
      // One handle may name one channel on each platform Cloudy posts (an Instagram and a YouTube of the same name).
      const named = channels.filter((c) => c.handle !== null && norm(c.handle) === norm(entry) && post.route[c.connectorId] === 'cloudy');
      const platforms = new Set(named.map((c) => c.connectorId));
      if (named.length > 0 && platforms.size === named.length) {
        for (const c of named) if (!ids.includes(c.id)) ids.push(c.id);
        continue;
      }
      matches = named;
    } else {
      const m = /^(.+)-(instagram|youtube|facebook|tiktok|x)$/i.exec(entry.trim());
      if (!m) {
        problems.push(`Channel "${entry}": write it as @handle or <name>-instagram / <name>-youtube / <name>-facebook`);
        continue;
      }
      const platform = (m[2] ?? '').toLowerCase();
      if (post.route[platform] !== 'cloudy') continue; // posted by hand: no Cloudy channel
      const name = norm(m[1] ?? '');
      matches = channels.filter((c) => c.connectorId === platform && (norm(c.handle ?? '').includes(name) || norm(c.displayName).includes(name)));
    }
    if (matches.length === 1 && matches[0]) {
      if (!ids.includes(matches[0].id)) ids.push(matches[0].id);
    } else if (matches.length === 0) {
      problems.push(`Channel "${entry}": no connected channel in Cloudy matches it (connect it under Channels, or fix the name)`);
    } else {
      problems.push(`Channel "${entry}": ${matches.length} channels match (${matches.map((c) => c.handle ?? c.displayName).join(', ')}); write the one you mean as @handle`);
    }
  }
  return { ids, problems };
}

/**
 * The campaign's details from its profile. What the profile does not hold (the reminder level, the
 * brief, notes) is kept from Cloudy's current details, or Cloudy's default for a new campaign.
 */
export function detailsFromProfile(p: Profile, channelIds: readonly string[], current: CampaignDetails | null): { details: CampaignDetailsInput; problems: string[] } {
  const post = p.post;
  const problems: string[] = [];
  const platforms: CampaignDetailsInput['platforms'] = {};
  for (const [platform, how] of Object.entries(post.route)) {
    if (platform === 'instagram' || platform === 'youtube' || platform === 'facebook') platforms[platform] = how;
    else if (platform === 'tiktok' || platform === 'x') {
      if (how === 'manual') platforms[platform] = 'manual';
      else problems.push(`${platform === 'x' ? 'X' : 'TikTok'} can only be posted by hand (Cloudy has no connector for it)`);
    } else problems.push(`Unknown platform "${platform}" in route`);
  }
  const parts = post.caption.parts.filter((x): x is CaptionPart => (CAPTION_PARTS as readonly string[]).includes(x));
  for (const x of post.caption.parts) if (!(CAPTION_PARTS as readonly string[]).includes(x)) problems.push(`Unknown caption part "${x}"`);
  const details: CampaignDetailsInput = {
    marketplace: post.marketplace,
    marketplaceRef: post.marketplace_ref,
    submitUrl: post.submit_url,
    gate: post.gate,
    submitWithinMinutes: post.gate === 'submit-after-post' ? post.submit_within_minutes : null,
    endsOn: post.ends_on,
    platforms,
    channelIds: [...channelIds],
    onePerPlatform: post.once_per_platform,
    place: post.place,
    audio: post.audio,
    title: platforms.youtube === 'cloudy' && post.title ? { maxChars: post.title.max_chars, style: post.title.style } : null,
    caption: { parts, maxChars: post.caption.max_chars, emoji: post.caption.emoji, style: post.caption.style },
    requiredLines: post.required_lines,
    requiredMentions: post.required_mentions,
    requiredWords: post.required_words,
    requiredHashtags: post.required_hashtags,
    hashtagCount: post.hashtag_count,
    disclosure: { inCaption: post.disclosure.in_caption, platformLabel: post.disclosure.platform_label },
    bannedWords: p.banned,
    cautionWords: p.caution,
    linkInBio: post.link_in_bio,
    noUrlsInPost: post.no_urls_in_post,
    byHand: post.by_hand,
    open: post.open,
    pcFolder: p.folder,
    remindAtClipsLeft: current?.remindAtClipsLeft ?? DEFAULT_REMIND_AT_CLIPS_LEFT,
    brief: current?.brief ?? null,
    notes: current?.notes ?? null,
  };
  const checked = campaignDetailsSchema.safeParse(details);
  if (!checked.success) for (const i of checked.error.issues) problems.push(`${i.path.join('.') || 'details'}: ${i.message}`);
  return { details, problems };
}
