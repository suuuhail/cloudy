import { describe, expect, it } from 'vitest';
import {
  countCodePoints,
  countGraphemes,
  countHashtags,
  countMentions,
  countUtf8Bytes,
  counterStatus,
  measureFields,
  truncateText,
  youtubeTagsLength,
} from '../src/index';

describe('caption counting', () => {
  it('counts code points, graphemes and UTF-8 bytes', () => {
    expect(countCodePoints('hello')).toBe(5);
    expect(countCodePoints('👍🏽')).toBe(2);
    expect(countGraphemes('👍🏽')).toBe(1);
    expect(countGraphemes('é')).toBe(1);
    expect(countCodePoints('é')).toBe(2);
    expect(countUtf8Bytes('a')).toBe(1);
    expect(countUtf8Bytes('é')).toBe(2);
    expect(countUtf8Bytes('€')).toBe(3);
    expect(countUtf8Bytes('😀')).toBe(4);
    expect(countUtf8Bytes('\ud800')).toBe(3); // lone surrogate -> U+FFFD
  });

  it('matches TextEncoder for byte counts', () => {
    const enc = new (globalThis as unknown as { TextEncoder: new () => { encode(s: string): Uint8Array } }).TextEncoder();
    for (const s of ['', 'plain ascii', 'Grüße', '日本語テキスト', '🎬🎥 launch 🚀', 'mixed é€😀']) {
      expect(countUtf8Bytes(s)).toBe(enc.encode(s).length);
    }
  });

  it('finds hashtags and mentions', () => {
    expect(countHashtags('#one #two and #three_3, not a#four, ##x')).toBe(3);
    expect(countHashtags('#123')).toBe(0);
    expect(countMentions('hi @alice and @bob.smith; mail me@example.com')).toBe(2);
  });

  it('counts YouTube tags like the platform (quotes for spaces, commas between)', () => {
    expect(youtubeTagsLength([])).toBe(0);
    expect(youtubeTagsLength(['cats'])).toBe(4);
    expect(youtubeTagsLength(['cats', 'dogs'])).toBe(9);
    expect(youtubeTagsLength(['funny cats'])).toBe(12);
    expect(youtubeTagsLength(['a b', 'c'])).toBe(3 + 2 + 1 + 1);
  });

  it('turns amber at 90 % and rose when over', () => {
    expect(counterStatus(10, 100)).toBe('ok');
    expect(counterStatus(90, 100)).toBe('warn');
    expect(counterStatus(100, 100)).toBe('warn');
    expect(counterStatus(101, 100)).toBe('over');
    expect(counterStatus(0, 100, 1)).toBe('over');
  });

  it('truncates without splitting graphemes', () => {
    expect(truncateText('ab👍🏽cd', 3, 'graphemes')).toBe('ab👍🏽');
    expect(truncateText('ab👍🏽cd', 3, 'chars')).toBe('ab');
    expect(truncateText('short', 10, 'chars')).toBe('short');
  });
});

describe('measureFields', () => {
  it('measures the Instagram caption and its hashtag limit', () => {
    const tags = Array.from({ length: 31 }, (_, i) => `#t${i}`).join(' ');
    const [caption] = measureFields('instagram', tags);
    expect(caption?.field).toBe('caption');
    expect(caption?.max).toBe(2200);
    expect(caption?.status).toBe('over');
    expect(caption?.problems.join()).toMatch(/30 hashtags/);
  });

  it('measures YouTube title, description bytes and tags', () => {
    const fields = measureFields('youtube', 'é'.repeat(10), { title: 'My video', tags: ['a b'] });
    const byId = Object.fromEntries(fields.map((f) => [f.field, f]));
    expect(byId.title?.used).toBe(8);
    expect(byId.description?.used).toBe(20);
    expect(byId.tags?.used).toBe(5);
    expect(measureFields('youtube', '', { title: '' }).find((f) => f.field === 'title')?.status).toBe('over');
    expect(measureFields('youtube', 'a <b>', { title: 'ok' }).find((f) => f.field === 'description')?.status).toBe('over');
  });
});
