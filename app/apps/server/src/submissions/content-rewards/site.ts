/**
 * Content Rewards (contentrewards.com), where the owner's clips are submitted for pay: its
 * addresses and the words Cloudy finds things by. Written from the owner's narrated recording of
 * 2026-11-26 (docs/content-rewards-plan.md, appendix B); the full site map follows from
 * `cloudy-push cr-map` (plan step 3). Pure: no browser and no network here.
 *
 * Things are found by the words a person reads (button names, the link field's placeholder, the
 * agreement sentence), never by the page's styling, so a new colour or layout does not break them.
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
  /** The submit window's link field (its placeholder). */
  pasteLink: /paste a link/i,
  /** The submit window's agreement box. */
  agreement: /i[’']ve read the requirements/i,
  /** The submit window's three checks of a pasted link. */
  checkLinked: /posted from one of your linked accounts/i,
  checkNotSubmitted: /not already submitted to a campaign/i,
  checkRecent: /posted within the last \d+ minutes/i,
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

export type PostPlatform = 'instagram' | 'youtube' | 'tiktok';

/** A post on a platform, as its link names it. */
export interface PostRef {
  platform: PostPlatform;
  /** The platform's own id in the link: an Instagram shortcode, a YouTube video id, a TikTok video number. */
  id: string;
}

/** The post a link points at; null when it is not a link to one Instagram, YouTube or TikTok post. */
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

const CHECK_LINES = [/^posted from one of your linked accounts$/i, /^not already submitted to a campaign$/i, /^posted within the last \d+ minutes$/i];

/**
 * The submit window's reason why a pasted link cannot go in (the red line above its checks), from
 * the window's words; null when it shows none. The words before it are the window's fixed lines
 * (its heading, the 30-minute line, the "Open …" links, "N posts can't be submitted"), the words
 * after it the three checks.
 */
export function reasonFromWindowText(text: string): string | null {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  const firstCheck = lines.findIndex((l) => CHECK_LINES.some((re) => re.test(l)));
  if (firstCheck <= 0) return null;
  let from = 0;
  lines.slice(0, firstCheck).forEach((l, i) => {
    if (WORDS.cantSubmit.test(l) || WORDS.openPlatform.test(l) || WORDS.postThenComeBack.test(l) || WORDS.noNewClips.test(l)) from = i + 1;
  });
  const reason = lines.slice(from, firstCheck).join(' ').trim();
  return reason === '' ? null : reason;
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
