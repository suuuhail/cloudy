/**
 * Content Rewards (contentrewards.com), where the owner's clips are submitted for pay: its
 * addresses and the words Cloudy finds things by. Written from the owner's narrated recording of
 * 2026-11-26 (docs/content-rewards-plan.md, appendix B); the full site map follows from
 * `cloudy-push cr-map` (plan step 3). Pure: no browser and no network here.
 *
 * Things are found by the words a person reads (button names, the link field's placeholder, the
 * agreement sentence), never by the page's styling, so a new colour or layout does not break them.
 * Each part of the submit window has more than one way to be found (ADR 0016): the words of
 * 2026-11-26 first, then the other ways, used only when the first finds nothing.
 */

export const SITE_HOST = 'contentrewards.com';
export const SITE_ORIGIN = `https://${SITE_HOST}`;
/** "Your campaigns": the campaigns the account has joined. */
export const CAMPAIGNS_URL = `${SITE_ORIGIN}/c/campaigns`;
/** "Your submissions": every clip the account has submitted. */
export const SUBMISSIONS_URL = `${SITE_ORIGIN}/c/submissions`;

/** The words things are found by. Case is ignored; both kinds of apostrophe are taken. */
export const WORDS = {
  /**
   * The campaign page's button that opens the submit window. The window's own button that sends
   * the clip has the SAME words, so the page's button is only ever pressed while it is the only one.
   */
  submitClip: /^\s*submit clip\s*$/i,
  /**
   * Second way to know the campaign page's button, only when no control says "Submit clip":
   * "Submit a clip", "Submit your clip", "Submit content" and the like. Never a bare "Submit".
   */
  submitClipOther: /^\s*submit\s+(?:(?:a|an|your|new)\s+)?(?:clips?|post|video|reel|short|content)\s*$/i,
  /**
   * Second way to know the window's own send button, only inside the window and only when no
   * control there says "Submit clip": "Submit", "Submit link", "Submit a clip" and the like.
   */
  sendOther: /^\s*submit(?:\s+(?:a|an|the|your|my|this|new))?(?:\s+(?:clips?|link|post|video|reel|short|content)){0,2}\s*$/i,
  /** The submit window's link field (its placeholder), in the window of 2026-11-26. */
  pasteLink: /paste a link/i,
  /** Second way to know the link field: its name ("Clip link", "Submit clip link", "Video URL"). */
  linkFieldName: /\b(?:link|url)\b/i,
  /** Third way: a placeholder that is itself a link ("https://www.tiktok.com/@username/video...", 2026-11-27). */
  linkHint: /^\s*(?:https?:\/\/|www\.)|(?:tiktok|instagram|youtube)\.com|youtu\.be/i,
  /** The submit window's agreement box. */
  agreement: /i[’']ve read the requirements/i,
  /** Second way to know the agreement box, by its name only (a box, never other words, is clicked). */
  agreementOther: /requirements|non-compliant|auto-rejected|\bterms\b|\bi (?:agree|accept)\b/i,
  /**
   * The submit window's three checks of a pasted link. 2026-11-27: "Not already submitted to any
   * campaign" (it said "a campaign" the day before), so small changes of wording are taken.
   */
  checkLinked: /posted (?:from|by) (?:one of )?(?:your|a) linked accounts?/i,
  checkNotSubmitted: /not (?:already )?submitted to (?:a |any |another )?campaigns?/i,
  checkRecent: /posted within the (?:last|past) \d+ (?:minutes|mins?)/i,
  /**
   * Words that read as a refusal. Words of the window that Cloudy does not know are never taken as
   * leave to send while they read like this (ADR 0016).
   */
  refusal:
    /\bnot?\b|n[’']t\b|\bcannot\b|\balready\b|\bonly\b|\btoo\b|\bexpired?\b|\b(?:in)?valid\b|\berror\b|\bunable\b|\bfail|\breject|\bmust\b|\bwrong\b|\bdenied\b|\bblocked\b|\bineligible\b|\bunsupported\b|\bunknown\b|\bunrecogni[sz]ed\b|\bprivate\b|\bdeleted\b|\bremoved\b|\bmissing\b|\brequired\b|\blimit|\bsorry\b|\boops\b|\bwarning\b/i,
  /** The submit window's list of the account's posts it will not take. */
  cantSubmit: /posts? can[’']t be submitted/i,
  /** The Submissions page. */
  submissionsHeading: /your submissions/i,
  viewDetails: /^\s*view details\s*$/i,
  allCampaigns: /all campaigns/i,
  /** A button that only closes a window. */
  close: /^\s*close\s*$/i,
  /** A submission's details window, and the button that names its id. */
  payoutDetails: /payout details/i,
  copySubmissionId: /copy submission id/i,
  /** The window's links that open a platform (never pressed). */
  openPlatform: /^open (?:tiktok|instagram|youtube)$/i,
  /** The window's heading when the account has no fresh post. */
  noNewClips: /^no new clips yet$/i,
  /** The window's line about the 30 minutes. */
  postThenComeBack: /^post your clip, then come back/i,
} as const;

/** The site's session cookie: its end date is when the user must sign in again (site map, "Sign-in and session"). */
export const SESSION_COOKIE = '__Host-cr-session';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseUrl(link: string): URL | null {
  try {
    return new URL(link.trim());
  } catch {
    return null;
  }
}

/** The campaign's id from its page link (`https://contentrewards.com/c/campaigns/<id>`); null for any other link. */
export function campaignIdFromUrl(link: string): string | null {
  const u = parseUrl(link);
  if (!u || u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  if (host !== SITE_HOST && host !== `www.${SITE_HOST}`) return null;
  const id = /^\/c\/campaigns\/([^/]+)\/?$/.exec(u.pathname)?.[1];
  return id !== undefined && UUID.test(id) ? id.toLowerCase() : null;
}

/** The campaign's page, from its id. */
export function campaignUrl(id: string): string {
  return `${CAMPAIGNS_URL}/${id}`;
}

export type PostPlatform = 'instagram' | 'youtube' | 'tiktok' | 'facebook';

/** A post on a platform, as its link names it. */
export interface PostRef {
  platform: PostPlatform;
  /** The platform's own id in the link: an Instagram shortcode, a YouTube video id, a TikTok video number, a Facebook video number. */
  id: string;
}

/**
 * The video a Facebook link names (ADR 0017): `/reel/<id>`, `/reels/<id>`, `/<page>/videos/<id>`,
 * `/videos/<id>` or `/watch/?v=<id>`, the id 5 to 25 digits. Null for any other Facebook link (a
 * share link, a Page, a text post): it is never guessed at.
 */
function facebookVideoId(u: URL, parts: readonly string[]): string | null {
  let id: string | null | undefined;
  if (parts[0] === 'reel' || parts[0] === 'reels') id = parts[1];
  else if (parts[0] === 'watch') id = u.searchParams.get('v');
  else {
    const at = parts.indexOf('videos');
    if (at === 0 || at === 1) id = parts[at + 1];
  }
  return id != null && /^\d{5,25}$/.test(id) ? id : null;
}

/** The post a link points at; null when it is not a link to one Instagram, YouTube, TikTok or Facebook post. */
export function postFromLink(link: string): PostRef | null {
  const u = parseUrl(link);
  if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')) return null;
  const host = u.hostname.toLowerCase().replace(/^(?:www\.|m\.)/, '');
  const parts = u.pathname.split('/').filter((p) => p !== '');
  if (host === 'instagram.com') {
    const at = parts.findIndex((p) => p === 'reel' || p === 'reels' || p === 'p' || p === 'tv');
    const code = at >= 0 ? parts[at + 1] : undefined;
    return code !== undefined && /^[A-Za-z0-9_-]{5,64}$/.test(code) ? { platform: 'instagram', id: code } : null;
  }
  if (host === 'youtu.be' || host === 'youtube.com') {
    let id: string | null | undefined;
    if (host === 'youtu.be') id = parts[0];
    else if (parts[0] === 'shorts' || parts[0] === 'live' || parts[0] === 'embed') id = parts[1];
    else if (parts[0] === 'watch') id = u.searchParams.get('v');
    return id != null && /^[A-Za-z0-9_-]{11}$/.test(id) ? { platform: 'youtube', id } : null;
  }
  if (host === 'tiktok.com') {
    const at = parts.indexOf('video');
    const id = at >= 0 ? parts[at + 1] : undefined;
    return id !== undefined && /^\d{5,25}$/.test(id) ? { platform: 'tiktok', id } : null;
  }
  if (host === 'facebook.com' || host === 'web.facebook.com') {
    const id = facebookVideoId(u, parts);
    return id !== null ? { platform: 'facebook', id } : null;
  }
  return null;
}

/**
 * The forms of a post's link worth pasting: the link as given, and for YouTube its other form too
 * (`youtu.be/<id>`, which Cloudy stores, and `youtube.com/shorts/<id>`). Which ones the site
 * takes is one of the questions `cr-map` answers.
 */
export function linkForms(link: string): string[] {
  const given = link.trim();
  const post = postFromLink(given);
  if (!post || post.platform !== 'youtube') return [given];
  const other = /youtu\.be\//i.test(given) ? `https://www.youtube.com/shorts/${post.id}` : `https://youtu.be/${post.id}`;
  return [given, other];
}

/**
 * True when a page asks to sign in instead of showing the account: its address is a sign-in page,
 * it has a password field, or it has an e-mail field and its first words are about signing in.
 */
export function looksSignedOut(url: string, fields: { password: boolean; email: boolean }, text: string): boolean {
  if (fields.password) return true;
  const path = parseUrl(url)?.pathname.toLowerCase() ?? '';
  if (/\/(?:log-?in|sign-?in|sign-?up|auth)(?:\/|$)/.test(path)) return true;
  return fields.email && /\b(?:sign|log) ?in\b/i.test(text.slice(0, 1500));
}

/**
 * A page's HTML with what is not structure taken out: scripts (which can carry the page's data
 * and tokens), styles, inline pictures, and the values of form fields. Kept: elements, their
 * classes, roles, labels and links. For the site map only.
 */
export function scrubHtml(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '<script></script>')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '<style></style>')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '<svg></svg>')
    .replace(/\s(?:src|srcset)="data:[^"]*"/gi, ' src="data:…"')
    .replace(/(<input\b[^>]*?\svalue=")[^"]*(")/gi, '$1…$2');
}

/**
 * When a saved session ends: the end of the site's session cookie, else the latest end of any of
 * the site's own cookies; null when none says.
 */
export function sessionEndsAt(cookies: readonly { name: string; domain: string; expires: number }[]): Date | null {
  const own = cookies.filter((c) => c.domain.replace(/^\./, '').toLowerCase().endsWith(SITE_HOST));
  const session = own.find((c) => c.name === SESSION_COOKIE && c.expires > 0);
  if (session) return new Date(session.expires * 1000);
  const latest = Math.max(0, ...own.map((c) => (c.expires > 0 ? c.expires : 0)));
  return latest > 0 ? new Date(latest * 1000) : null;
}

/** The campaign's name on Content Rewards, from its page title ("<name> | Content Rewards"). */
export function siteCampaignNameFromTitle(title: string): string | null {
  const m = /^(.*\S)\s*\|\s*Content Rewards\s*$/i.exec(title.trim());
  return m?.[1] ?? null;
}

/** The submission id in the details window's button name ("Copy Submission ID <uuid>"). */
export function submissionIdFromName(name: string): string | null {
  const m = /copy submission id\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(name);
  return m?.[1]?.toLowerCase() ?? null;
}

const CHECK_LINES = [
  /^posted (?:from|by) (?:one of )?(?:your|a) linked accounts?$/i,
  /^not (?:already )?submitted to (?:a |any |another )?campaigns?$/i,
  /^posted within the (?:last|past) \d+ (?:minutes|mins?)$/i,
];

function isCheckLine(line: string): boolean {
  return CHECK_LINES.some((re) => re.test(line));
}

/** The window's fixed lines above its checks, in the window of 2026-11-26. */
function isFixedLine(line: string): boolean {
  return WORDS.cantSubmit.test(line) || WORDS.openPlatform.test(line) || WORDS.postThenComeBack.test(line) || WORDS.noNewClips.test(line);
}

/** A window's words as a person reads them, one line each, without empty lines. */
export function windowLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '');
}

function sameLine(line: string): string {
  return line.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** True when `phrase` is in `text` as whole words. */
function hasPhrase(text: string, phrase: string): boolean {
  for (let at = text.indexOf(phrase); at >= 0; at = text.indexOf(phrase, at + 1)) {
    const left = at > 0 ? (text[at - 1] ?? '') : '';
    const right = text[at + phrase.length] ?? '';
    if (!/\w/.test(left) && !/\w/.test(right)) return true;
  }
  return false;
}

/**
 * Whether a line of the window was already there before the link was pasted: it is one of the
 * lines from before, or part of one (something shown after the paste can split a line in two).
 */
function shownBefore(before: readonly string[]): (line: string) => boolean {
  const prior = before.map(sameLine).filter((l) => l !== '');
  return (line) => {
    const l = sameLine(line);
    return prior.some((p) => p === l || hasPhrase(p, l));
  };
}

/**
 * The submit window's reason why a pasted link cannot go in (the red line above its checks), from
 * the window's words; null when it shows none. The words before it are the window's fixed lines
 * (its heading, the 30-minute line, the "Open …" links, "N posts can't be submitted"), the words
 * after it the three checks.
 *
 * `before`: the window's lines before the link was pasted (ADR 0016). None of them is the site's
 * answer to the link, so none is taken for the reason, whatever else the window shows above its
 * checks (2026-11-27: a campaign card and "Submit clip link"). Without it, as before.
 */
export function reasonFromWindowText(text: string, before: readonly string[] = []): string | null {
  const lines = windowLines(text);
  const firstCheck = lines.findIndex(isCheckLine);
  if (firstCheck <= 0) return null;
  let from = 0;
  lines.slice(0, firstCheck).forEach((l, i) => {
    if (isFixedLine(l)) from = i + 1;
  });
  const old = shownBefore(before);
  const reason = lines
    .slice(from, firstCheck)
    .filter((l) => !old(l))
    .join(' ')
    .trim();
  return reason === '' ? null : reason;
}

/**
 * What the window shows now that it did not show before the link was pasted, wherever it shows it,
 * except the checks and the agreement sentence: the site's words about the link, for a message.
 * Null when nothing new shows.
 */
export function wordsAddedSince(text: string, before: readonly string[]): string | null {
  const old = shownBefore(before);
  const added = windowLines(text)
    .filter((l) => !old(l) && !isCheckLine(l) && !WORDS.agreement.test(l))
    .join(' ')
    .trim();
  if (added === '') return null;
  return added.length > 300 ? `${added.slice(0, 299)}…` : added;
}

/** True when words of the window read as a refusal ("isn't linked", "already in", "too late", "invalid"). */
export function soundsLikeRefusal(words: string): boolean {
  return WORDS.refusal.test(words);
}

export type ReasonKind =
  /** "This clip is already in <this campaign>": it went in already. */
  | 'already_here'
  /** "This clip is already in <another campaign>. A clip can only earn once." */
  | 'already_elsewhere'
  /** "Posted yesterday. Clips can be submitted for 30 minutes after posting." */
  | 'too_late'
  /** Anything else the site says. */
  | 'other';

/** What a reason means for the submission. `siteCampaign` is the campaign's own name on Content Rewards, when known. */
export function reasonKind(reason: string, siteCampaign: string | null): ReasonKind {
  const already = /this clip is already in (.+?)\.(?:\s|$)/i.exec(reason);
  if (already) {
    const where = already[1]?.trim().toLowerCase() ?? '';
    return siteCampaign !== null && where === siteCampaign.trim().toLowerCase() ? 'already_here' : 'already_elsewhere';
  }
  if (/can be submitted for \d+ minutes after posting/i.test(reason)) return 'too_late';
  return 'other';
}
