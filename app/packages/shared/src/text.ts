/**
 * Caption / title counting helpers used by the composer (live counters) and by server-side
 * validation, so both count the same way.
 */

/** How a limit counts text (connectors.md §2 `text.counting`). */
export type TextCounting = 'chars' | 'graphemes' | 'bytes';

/** Unicode code points ("characters"). An emoji with a skin tone counts 2; "é" written as e + accent counts 2. */
export function countCodePoints(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

let segmenter: Intl.Segmenter | undefined;
/** User-perceived characters (extended grapheme clusters). */
export function countGraphemes(text: string): number {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let n = 0;
  for (const _ of segmenter.segment(text)) n++;
  return n;
}

/** UTF-8 bytes. */
export function countUtf8Bytes(text: string): number {
  let bytes = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    // Lone surrogates are encoded as U+FFFD (3 bytes), like TextEncoder does.
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return bytes;
}

export function countText(text: string, counting: TextCounting): number {
  switch (counting) {
    case 'chars':
      return countCodePoints(text);
    case 'graphemes':
      return countGraphemes(text);
    case 'bytes':
      return countUtf8Bytes(text);
  }
}

/** Hashtags: `#` followed by letters, digits or underscores, not glued to a preceding word character. */
export function extractHashtags(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?<![\p{L}\p{N}_&#])#([\p{L}\p{N}_]*[\p{L}_][\p{L}\p{N}_]*)/gu)) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

/** @mentions: `@` followed by letters, digits, dots or underscores, not part of an e-mail address. */
export function extractMentions(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?<![\p{L}\p{N}_.@])@([A-Za-z0-9._]{1,30})/gu)) {
    const handle = m[1]?.replace(/\.+$/, '');
    if (handle) out.push(handle);
  }
  return out;
}

export function countHashtags(text: string): number {
  return extractHashtags(text).length;
}

export function countMentions(text: string): number {
  return extractMentions(text).length;
}

/** True when the text contains `<` or `>` (YouTube rejects them in titles and descriptions). */
export function hasAngleBrackets(text: string): boolean {
  return /[<>]/.test(text);
}

/**
 * YouTube tag budget (platforms/youtube.md §5): each tag's length, plus 2 for a tag containing a space
 * (it is sent quoted), plus one comma between tags. Lengths are counted in code points.
 */
export function youtubeTagsLength(tags: readonly string[]): number {
  const cleaned = tags.map((t) => t.trim()).filter((t) => t.length > 0);
  if (cleaned.length === 0) return 0;
  let total = cleaned.length - 1; // commas
  for (const t of cleaned) total += countCodePoints(t) + (/\s/.test(t) ? 2 : 0);
  return total;
}

/** Counter status for the composer (ui.md §3.3: amber at 90 %, rose when over). */
export type CounterStatus = 'ok' | 'warn' | 'over';

export function counterStatus(used: number, max: number, min = 0): CounterStatus {
  if (used > max || used < min) return 'over';
  if (max > 0 && used >= Math.ceil(max * 0.9)) return 'warn';
  return 'ok';
}

/** Truncates to at most `max` units of `counting` without splitting a grapheme. */
export function truncateText(text: string, max: number, counting: TextCounting): string {
  if (countText(text, counting) <= max) return text;
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let out = '';
  for (const { segment } of segmenter.segment(text)) {
    if (countText(out + segment, counting) > max) break;
    out += segment;
  }
  return out;
}
