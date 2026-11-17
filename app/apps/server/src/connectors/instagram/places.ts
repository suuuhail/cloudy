/**
 * Picking a place for an Instagram post (platforms/instagram.md §4a): what the location box holds,
 * the presets and the places used on earlier posts, and finding them by name. Sending the chosen
 * place (`location_id`) is in index.ts.
 *
 * Nothing here calls Meta or touches the database. The search text is never logged.
 */
import { INSTAGRAM_PLACE_PRESETS, type InstagramPlacePreset } from '@cloudclipp/shared';
import type { KnownPlace, PlaceResult } from '../sdk';
import type { PageResult } from './api';

/** What the place box holds. */
export type PlaceInput =
  /** A Page ID, typed or read from a facebook.com or instagram.com link; `nameHint` comes from the link's words. */
  | { kind: 'id'; value: string; nameHint: string | null }
  /** A Page username from a facebook.com link. */
  | { kind: 'name'; value: string }
  /** Text to find by name. */
  | { kind: 'search'; value: string }
  /** A Facebook or Instagram link that cannot lead to a place; `reason` says what to paste instead. */
  | { kind: 'unusable'; reason: string };

/** How many places the box offers before anything is typed. */
export const SUGGESTION_LIMIT = 8;

export const PLACE_TEXT = {
  instagramLink: "That Instagram link is not a place. On Instagram, tap the place's name above a post, then copy that page's link (instagram.com/explore/locations/…).",
  facebookShare: 'That is a Facebook share link. Open it, then copy the link of the Page it shows.',
  facebookLink: "Cloudy could not find a Page in that Facebook link. Paste the place's Facebook Page link, or its Instagram location link.",
  noLocation: 'That Facebook Page has no location, so Instagram cannot use it. Choose the Page of a place.',
  cannotOpenLink: "Cloudy could not open that Page link. Paste the place's Instagram location link or the Page's numeric ID instead.",
  searchRefused: "Meta doesn't let Cloudy search new places by name for this account. Open the place on Instagram, copy its link, and paste it here.",
  searchBusy: "Instagram's place search did not answer. Try again in a moment, or paste the place's Instagram location link.",
  searchUnreadable: 'Meta returned unreadable search results. Try again, or paste the place\'s Instagram location link.',
} as const;

const PAGE_ID = /^\d{1,30}$/;
const FACEBOOK_HOSTS = /(^|\.)(facebook\.com|fb\.com)$/i;
const INSTAGRAM_HOSTS = /(^|\.)instagram\.com$/i;
/** facebook.com paths that are never a Page (a person, a group, a post…). */
const NOT_A_PAGE_PATH = new Set(['people', 'groups', 'events', 'watch', 'marketplace', 'hashtag', 'reel', 'reels', 'photo', 'photo.php', 'story.php', 'permalink.php', 'login', 'search', 'stories']);
/** facebook.com path starts that come before a Page's name or number. */
const PAGE_PREFIX = new Set(['pages', 'places', 'p', 'pg', 'profile.php']);

export function parsePlaceInput(raw: string): PlaceInput {
  const q = raw.trim();
  if (PAGE_ID.test(q)) return { kind: 'id', value: q, nameHint: null };
  const url = linkOf(q);
  if (url && INSTAGRAM_HOSTS.test(url.hostname)) return instagramLink(url);
  if (url && FACEBOOK_HOSTS.test(url.hostname)) return facebookLink(url);
  return { kind: 'search', value: q };
}

function linkOf(q: string): URL | null {
  if (q === '' || /\s/.test(q)) return null;
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(q) ? q : `https://${q}`);
  } catch {
    return null;
  }
}

function pathParts(url: URL): string[] {
  return url.pathname.split('/').filter(Boolean);
}

/** instagram.com/explore/locations/{number}/{words}/: Instagram's own page of a place. */
function instagramLink(url: URL): PlaceInput {
  const [a, b, id, words] = pathParts(url);
  if (a?.toLowerCase() === 'explore' && b?.toLowerCase() === 'locations' && id && PAGE_ID.test(id)) {
    return { kind: 'id', value: id, nameHint: nameFromWords(words) };
  }
  return { kind: 'unusable', reason: PLACE_TEXT.instagramLink };
}

/**
 * facebook.com links: `profile.php?id=…`, `/123`, `/Name-123`, `/p/Name-123`, `/pages/Name/123`,
 * `/places/Things-to-do-in-Name/123`, or a Page username (`/Name`, `/pg/Name`).
 */
function facebookLink(url: URL): PlaceInput {
  const id = url.searchParams.get('id');
  if (id && PAGE_ID.test(id)) return { kind: 'id', value: id, nameHint: null };
  const parts = pathParts(url);
  const first = parts[0]?.toLowerCase();
  if (first === 'share') return { kind: 'unusable', reason: PLACE_TEXT.facebookShare };
  if (first === undefined || NOT_A_PAGE_PATH.has(first)) return { kind: 'unusable', reason: PLACE_TEXT.facebookLink };
  // Where a Page's number can be (a number further along, as in /Name/posts/123, is not a Page).
  const spots = first === 'pages' || first === 'places' ? parts.slice(1) : first === 'p' || first === 'pg' ? parts.slice(1, 2) : parts.slice(0, 1);
  for (let i = spots.length - 1; i >= 0; i--) {
    const m = /^(?:(.*)-)?(\d{5,30})$/.exec(spots[i] ?? '');
    if (!m?.[2]) continue;
    // The Page's name: the words before the number, or the part before it (/pages/Name/123).
    return { kind: 'id', value: m[2], nameHint: nameFromWords(m[1] ?? (i > 0 ? spots[i - 1] : undefined)) };
  }
  const name = first === 'pg' ? parts[1] : PAGE_PREFIX.has(first) ? undefined : parts[0];
  if (name && /^[A-Za-z0-9.-]{1,100}$/.test(name)) return { kind: 'name', value: name };
  return { kind: 'unusable', reason: PLACE_TEXT.facebookLink };
}

/** Words that stay lower case inside a name made from a link ("Gateway of India"). */
const SMALL_WORDS = new Set(['a', 'and', 'at', 'da', 'de', 'del', 'des', 'do', 'du', 'e', 'in', 'la', 'le', 'of', 'on', 'the', 'y']);

/**
 * A name made from a link's words ("houston-texas" → "Houston Texas"): Cloudy's guess, which the
 * user checks before using it. Null when the link has no words.
 */
export function nameFromWords(raw: string | undefined): string | null {
  if (!raw) return null;
  let s = raw;
  try {
    s = decodeURIComponent(raw);
  } catch {
    // keep the raw words
  }
  s = s
    .replace(/[-_+]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^things to do in /i, '');
  if (s === '' || /^\d+$/.test(s)) return null;
  const words = s.split(' ').map((w, i) => {
    const lower = w.toLowerCase();
    if (i > 0 && SMALL_WORDS.has(lower)) return lower;
    // Only all-lower-case words (Instagram's links) are capitalised; Facebook's keep their case.
    return w === lower ? lower.charAt(0).toUpperCase() + lower.slice(1) : w;
  });
  return words.join(' ').slice(0, 200);
}

// ------------------------------------------------------------------ Pages from Meta

export function addressOf(p: PageResult): string | null {
  const l = p.location;
  if (!l) return null;
  const parts = [l.street, l.city, l.state, l.country].filter((x): x is string => typeof x === 'string' && x.trim() !== '');
  return parts.length ? parts.join(', ').slice(0, 300) : null;
}

export function hasLocation(p: PageResult): boolean {
  return p.location !== undefined && Object.keys(p.location).length > 0;
}

/** A Page Meta returned with location data. */
export function pagePlace(p: PageResult, source: 'search' | 'link'): PlaceResult {
  const name = p.name.trim().slice(0, 200);
  return { id: p.id, name, address: addressOf(p), checked: true, source, nameIsGuess: name === '' };
}

/** A pasted ID Meta would not let Cloudy read: Instagram checks it when the post is prepared. */
export function uncheckedPlace(id: string, nameHint: string | null): PlaceResult {
  return { id, name: nameHint ?? '', address: null, checked: false, source: 'link', nameIsGuess: true };
}

// ------------------------------------------------------------------ presets, places used before, names

/** A place the box knows without asking Meta, with the texts that find it by name. */
export interface LocalPlace {
  place: PlaceResult;
  texts: readonly string[];
}

/** The presets, then the places used before (newest first); each place once. */
export function localPlaces(known: readonly KnownPlace[], presets: readonly InstagramPlacePreset[] = INSTAGRAM_PLACE_PRESETS): LocalPlace[] {
  const out: LocalPlace[] = [];
  const seen = new Set<string>();
  for (const p of presets) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    out.push({ place: { id: p.id, name: p.name, address: p.address, checked: true, source: 'preset', nameIsGuess: false }, texts: [p.name, p.address, ...p.alsoMatches] });
  }
  for (const k of known) {
    const name = k.name.trim();
    if (seen.has(k.id) || !PAGE_ID.test(k.id) || name === '') continue;
    seen.add(k.id);
    out.push({ place: { id: k.id, name, address: k.address, checked: false, source: 'recent', nameIsGuess: false }, texts: k.address ? [name, k.address] : [name] });
  }
  return out;
}

function words(s: string): string[] {
  const n = s
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  return n === '' ? [] : n.split(' ');
}

/** Every word of the query starts a word of the place's name, address or other spellings ("hou tx"). */
export function matchesName(query: string, texts: readonly string[]): boolean {
  const wanted = words(query);
  if (wanted.length === 0) return false;
  const have = texts.flatMap(words);
  return wanted.every((w) => have.some((h) => h.startsWith(w)));
}

/** The lists in order, each place once (the first one wins). */
export function mergePlaces(...lists: readonly (readonly PlaceResult[])[]): PlaceResult[] {
  const seen = new Set<string>();
  const out: PlaceResult[] = [];
  for (const list of lists) {
    for (const p of list) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      out.push(p);
    }
  }
  return out;
}
