/**
 * The fixed checks a batch passes before anything is uploaded (upload-automation-plan.md §6,
 * `check`). The rules come from the campaign's details in Cloudy (ADR 0012); the platform limits
 * from Cloudy's own platform definitions, so the two never disagree.
 */
import { FACEBOOK_LIMITS, INSTAGRAM_LIMITS, YOUTUBE_LIMITS, type CampaignDetails } from '../../app/packages/shared/src/index';

const NAME = { instagram: 'Instagram', youtube: 'YouTube', facebook: 'Facebook' } as const;

export interface Finding {
  level: 'error' | 'warn';
  clipId: string | null;
  message: string;
}

const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}☀-➿⬀-⯿️]/u;
const URL_LIKE = /https?:\/\/|www\.|\b[\w-]+\.(?:com|net|org|io|ai|co|ly|gg|tv|me)\b/i;
const HASHTAG = /#[\p{L}\p{N}_]+/gu;
const HAS_HASHTAG = /#[\p{L}\p{N}_]+/u;

/** The whole word or phrase, any letter case. */
export function hasPhrase(text: string, phrase: string): boolean {
  const escaped = phrase.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'u').test(text.toLowerCase());
}

export function hashtagsOf(text: string): string[] {
  return text.match(HASHTAG) ?? [];
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** The checks on the campaign itself: they stop the whole hand-off. */
export function campaignFindings(name: string, active: boolean, d: CampaignDetails, channelPlatforms: ReadonlyMap<string, string>): Finding[] {
  const out: Finding[] = [];
  const err = (message: string) => out.push({ level: 'error', clipId: null, message });
  if (!active) err(`"${name}" is switched off (Active = No) in Cloudy: nothing is handed off`);
  for (const q of d.open) err(`Open question in Cloudy: ${q}`);
  if (d.gate === null) err('The submission type is not set in Cloudy (approved before posting, link submitted after, or none)');
  const routed = (['instagram', 'youtube', 'facebook'] as const).filter((p) => d.platforms[p] === 'cloudy');
  if (routed.length === 0) err('No platform is set to "Cloudy posts it"');
  for (const p of routed) {
    const n = [...channelPlatforms.values()].filter((x) => x === p).length;
    if (n === 0) err(`No ${NAME[p]} ${p === 'facebook' ? 'Page' : 'channel'} is chosen for this campaign in Cloudy`);
  }
  if (d.endsOn !== null && d.endsOn < new Date().toISOString().slice(0, 10)) err(`The campaign ended on ${d.endsOn}`);
  if (d.disclosure.inCaption === null || d.disclosure.platformLabel === null) out.push({ level: 'warn', clipId: null, message: 'Disclosure is not decided in Cloudy' });
  if (d.disclosure.platformLabel === true) out.push({ level: 'warn', clipId: null, message: 'Turn on the paid-partnership label by hand on each post' });
  return out;
}

export interface ClipText {
  id: string;
  title: string | null;
  caption: string;
}

/**
 * The Instagram caption (the owner's format, 2026-11-26): the clip's title (the YouTube title),
 * one empty line, then the caption (the description with the mentions and hashtags). YouTube
 * takes the title as its title and the caption alone as its description. A Facebook reel's text is
 * the same as Instagram's.
 */
export function instagramText(clip: { title?: string | null | undefined; caption: string }): string {
  const title = (clip.title ?? '').trim();
  const cap = clip.caption.trim();
  return title ? `${title}\n\n${cap}` : cap;
}

/** The checks on one clip's title and caption. */
export function clipFindings(d: CampaignDetails, clip: ClipText): Finding[] {
  const out: Finding[] = [];
  const err = (message: string) => out.push({ level: 'error', clipId: clip.id, message });
  const warn = (message: string) => out.push({ level: 'warn', clipId: clip.id, message });
  const cap = clip.caption.trim();
  const youtube = d.platforms.youtube === 'cloudy';
  const instagram = d.platforms.instagram === 'cloudy';
  const facebook = d.platforms.facebook === 'cloudy';

  if (!cap) {
    err('The caption is empty');
    return out;
  }
  // The campaign's limit is for the caption itself; Instagram's own limit is for the whole post
  // text, the title line included.
  if ([...cap].length > d.caption.maxChars) err(`The caption has ${[...cap].length} characters; the most is ${d.caption.maxChars}`);
  if (instagram) {
    const ig = instagramText(clip);
    if ([...ig].length > INSTAGRAM_LIMITS.captionMaxChars) err(`The Instagram caption (title, empty line, caption) has ${[...ig].length} characters; the most is ${INSTAGRAM_LIMITS.captionMaxChars}`);
    if (!youtube && !(clip.title ?? '').trim()) warn('No title: the Instagram caption starts straight with the description');
  }
  if (facebook) {
    const fb = instagramText(clip);
    if ([...fb].length > FACEBOOK_LIMITS.textMaxChars) err(`The Facebook text (title, empty line, caption) has ${[...fb].length} characters; the most is ${FACEBOOK_LIMITS.textMaxChars}`);
    if (!youtube && !instagram && !(clip.title ?? '').trim()) warn('No title: the Facebook text starts straight with the description');
  }
  for (const line of d.requiredLines) if (!cap.includes(line)) err(`Required line missing: ${line}`);
  for (const m of d.requiredMentions) {
    const any = Array.isArray(m) ? m : [m];
    if (!any.some((h) => cap.toLowerCase().includes(h.toLowerCase()))) err(`Required mention missing: ${any.join(' or ')}`);
  }
  for (const w of d.requiredWords) if (!cap.includes(w)) err(`Required word missing: ${w}`);
  const tags = hashtagsOf(cap).map((t) => t.toLowerCase());
  for (const h of d.requiredHashtags) if (!tags.includes(h.toLowerCase())) err(`Required hashtag missing: ${h}`);
  const [fewest, most] = d.hashtagCount;
  if (tags.length < fewest || tags.length > most) err(`${tags.length} hashtags; the rule is ${fewest} to ${most}`);
  if (d.disclosure.inCaption && !cap.startsWith(d.disclosure.inCaption)) err(`The caption must start with ${d.disclosure.inCaption}`);

  // The emoji rule is for the caption; the title line on top may carry its 💀 or 😭.
  let rest = cap;
  if (d.caption.emoji === 'cta-only') for (const line of d.requiredLines) rest = rest.split(line).join('');
  if (d.caption.emoji !== 'some' && EMOJI.test(rest)) err(d.caption.emoji === 'none' ? 'Emoji are not allowed in the caption' : 'Emoji are allowed only in the call to action');

  const both = `${clip.title ?? ''}\n${cap}`;
  if (d.noUrlsInPost && URL_LIKE.test(both)) err('Links are not allowed in the post (they go in the bio)');
  for (const b of d.bannedWords) if (hasPhrase(both, b)) err(`Banned word: ${b}`);
  for (const c of d.cautionWords) if (hasPhrase(both, c)) warn(`Look before posting: "${c}"`);

  const title = (clip.title ?? '').trim();
  if (title) {
    const max = Math.min(d.title?.maxChars ?? YOUTUBE_LIMITS.titleMaxChars, YOUTUBE_LIMITS.titleMaxChars);
    if ([...title].length > max) err(`The title has ${[...title].length} characters; the most is ${max}`);
    if (/[<>]/.test(title)) err('The title may not contain < or >');
    if (/[\r\n]/.test(title)) err('The title must be one line');
    if (HAS_HASHTAG.test(title)) warn('The title has a hashtag (they belong in the caption)');
  }
  if (youtube) {
    if (!title) err('A YouTube title is needed');
    if (utf8Bytes(cap) > YOUTUBE_LIMITS.descriptionMaxBytes) err(`The YouTube description is over ${YOUTUBE_LIMITS.descriptionMaxBytes} bytes`);
    if (/[<>]/.test(cap)) err('YouTube refuses < or > in the description');
  }
  return out;
}

/** Titles must differ within a channel: Cloudy finds an upload whose result was unclear by its title. */
export function duplicateTitleFindings(d: CampaignDetails, clips: readonly ClipText[]): Finding[] {
  if (d.platforms.youtube !== 'cloudy') return [];
  const seen = new Map<string, string>();
  const out: Finding[] = [];
  for (const c of clips) {
    const key = (c.title ?? '').trim().toLowerCase();
    if (!key) continue;
    const first = seen.get(key);
    if (first) out.push({ level: 'error', clipId: c.id, message: `Same title as clip ${first}` });
    else seen.set(key, c.id);
  }
  return out;
}
