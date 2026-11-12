import { describe, expect, it } from 'vitest';
import { docToText, EMPTY_DOC, isDoc, textToDoc } from './doc';
import { inlineToText, parseInline, parseMarkdown } from './markdown';
import { GUIDES, guideBody, guideFromHref } from './guides';
import { interpretKey } from './shortcuts';
import { atDayMinutes, countdownParts, dayKey, formatCountdown, fromZoneInputs, minutesOfDay, moveToDayKeepingTime, toZoneInputs } from './time';

describe('doc', () => {
  it('turns editor JSON into plain text and back', () => {
    const doc = textToDoc('Hello\n\nworld #launch');
    expect(isDoc(doc)).toBe(true);
    expect(docToText(doc)).toBe('Hello\n\nworld #launch');
    expect(docToText(EMPTY_DOC)).toBe('');
  });

  it('treats hard breaks as newlines and ignores unknown input', () => {
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' }, { type: 'hardBreak' }, { type: 'text', text: 'b' }] }] };
    expect(docToText(doc)).toBe('a\nb');
    expect(docToText(null)).toBe('');
    expect(docToText({ nope: 1 })).toBe('');
  });
});

describe('markdown subset', () => {
  it('parses headings, nested lists, tables, quotes and fenced code', () => {
    const md = [
      '## Step 1',
      '',
      '1. First **bold** and `code`.',
      '   - nested [link](https://example.com)',
      '2. Second:',
      '',
      '   ```bash',
      '   echo hi',
      '   ```',
      '',
      '> A quote',
      '',
      '| A | B |',
      '|---|---|',
      '| 1 | 2 |',
      '',
      '---',
    ].join('\n');
    const blocks = parseMarkdown(md);
    expect(blocks.map((b) => b.t)).toEqual(['heading', 'list', 'quote', 'table', 'hr']);
    const list = blocks[1];
    expect(list?.t === 'list' && list.ordered && list.items.length).toBe(2);
    if (list?.t !== 'list') throw new Error('expected a list');
    expect(list.items[0]?.map((b) => b.t)).toEqual(['paragraph', 'list']);
    expect(list.items[1]?.some((b) => b.t === 'code' && b.v === 'echo hi')).toBe(true);
    const table = blocks[3];
    expect(table?.t === 'table' && table.rows.length).toBe(1);
  });

  it('parses inline marks without producing HTML', () => {
    const nodes = parseInline('Use **Settings → Platform apps** and `npm run dev` or [the guide](public-media-tunnel.md).');
    expect(nodes.map((n) => n.t)).toEqual(['text', 'strong', 'text', 'code', 'text', 'link', 'text']);
    expect(inlineToText(nodes)).toBe('Use Settings → Platform apps and npm run dev or the guide.');
  });

  it('parses every bundled guide and resolves links between guides', () => {
    for (const id of Object.keys(GUIDES) as (keyof typeof GUIDES)[]) {
      const blocks = parseMarkdown(guideBody(id));
      expect(blocks.length).toBeGreaterThan(5);
      expect(guideBody(id).startsWith('# ')).toBe(false);
    }
    expect(guideFromHref('public-media-tunnel.md')).toBe('public-media-tunnel');
    expect(guideFromHref('../spec/ui.md')).toBeNull();
  });
});

describe('time zones', () => {
  const tz = 'Europe/London';

  it('round-trips zone inputs across DST', () => {
    const summer = fromZoneInputs('2026-07-01', '09:30', tz);
    expect(summer?.toISOString()).toBe('2026-07-01T08:30:00.000Z');
    const winter = fromZoneInputs('2026-12-01', '09:30', tz);
    expect(winter?.toISOString()).toBe('2026-12-01T09:30:00.000Z');
    expect(toZoneInputs('2026-07-01T08:30:00.000Z', tz)).toEqual({ date: '2026-07-01', time: '09:30' });
    expect(fromZoneInputs('2026-13-01', '09:30', tz)).toBeNull();
    expect(fromZoneInputs('', '09:30', tz)).toBeNull();
  });

  it('keeps the time of day when moving to another day (month drag)', () => {
    // 09:00 London in October (BST) moved to a November day (GMT) stays 09:00 local.
    const moved = moveToDayKeepingTime('2026-10-20T08:00:00.000Z', '2026-11-03', tz);
    expect(moved?.toISOString()).toBe('2026-11-03T09:00:00.000Z');
    expect(minutesOfDay(moved ?? 0, tz)).toBe(9 * 60);
  });

  it('snaps week-view drops to 15 minutes', () => {
    expect(atDayMinutes('2026-11-12', 9 * 60 + 7, tz)?.toISOString()).toBe('2026-11-12T09:00:00.000Z');
    expect(atDayMinutes('2026-11-12', 9 * 60 + 8, tz)?.toISOString()).toBe('2026-11-12T09:15:00.000Z');
    expect(dayKey('2026-11-12T23:30:00.000Z', 'Asia/Tokyo')).toBe('2026-11-13');
  });

  it('formats countdowns', () => {
    const now = Date.parse('2026-11-12T10:00:00Z');
    expect(formatCountdown('2026-11-12T10:00:42Z', now)).toBe('42s');
    expect(formatCountdown('2026-11-12T10:04:05Z', now)).toBe('4m 05s');
    expect(formatCountdown('2026-11-12T13:12:00Z', now)).toBe('3h 12m');
    expect(formatCountdown('2026-11-14T14:00:00Z', now)).toBe('2d 4h');
    expect(formatCountdown('2026-11-12T09:58:00Z', now)).toBe('2m 00s ago');
    expect(countdownParts('2026-11-12T09:00:00Z', now).past).toBe(true);
  });
});

describe('shortcuts', () => {
  it('maps n, g-sequences and ?', () => {
    expect(interpretKey('n', false).action).toBe('compose');
    expect(interpretKey('?', false).action).toBe('help');
    const g = interpretKey('g', false);
    expect(g).toEqual({ action: null, pendingG: true });
    expect(interpretKey('d', true).action).toBe('dashboard');
    expect(interpretKey('c', true).action).toBe('calendar');
    expect(interpretKey('k', true).action).toBe('channels');
    expect(interpretKey('x', true)).toEqual({ action: null, pendingG: false });
    expect(interpretKey('d', false).action).toBeNull();
  });
});
