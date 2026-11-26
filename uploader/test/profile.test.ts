import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { campaignDetailsSchema, emptyCampaignDetails } from '../../app/packages/shared/src/index';
import { detailsFromProfile, loadProfile, resolveChannels, type ChannelLike } from '../src/profile';

const IG1 = '11111111-1111-4111-8111-111111111111';
const YT1 = '22222222-2222-4222-8222-222222222222';
const IG2 = '33333333-3333-4333-8333-333333333333';
const IG3 = '44444444-4444-4444-8444-444444444444';

const post = (over: Record<string, unknown> = {}) => ({
  schema: 2,
  cloudy_campaign: 'Brand Justice',
  marketplace: 'Example Market',
  marketplace_ref: 'abc123',
  submit_url: 'https://market.example/c/campaigns/abc123',
  gate: 'submit-after-post',
  submit_within_minutes: 30,
  ends_on: null,
  route: { instagram: 'cloudy', youtube: 'cloudy', tiktok: 'manual' },
  channels: ['brand-instagram', 'brand-youtube'],
  once_per_platform: true,
  place: 'houston',
  audio: 'clip-only',
  title: { max_chars: 50, style: 'a short teaser' },
  caption: { parts: ['hook', 'tease', 'question', 'hashtags'], max_chars: 500, emoji: 'none', style: 'their own points only' },
  required_lines: [],
  required_mentions: [],
  required_words: [],
  required_hashtags: ['#BrandJustice'],
  hashtag_count: [3, 5],
  disclosure: { in_caption: false, platform_label: false },
  link_in_bio: null,
  no_urls_in_post: true,
  by_hand: ['Post to TikTok by hand'],
  open: [],
  ...over,
});

function folder(p: Record<string, unknown>, name = 'brand clips'): string {
  const dir = join(mkdtempSync(join(tmpdir(), 'cloudy-push-')), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'campaign.profile.json'), JSON.stringify({ name: 'x', banned_text: ['guaranteed'], caution_text: ['payout'], post: p }));
  return dir;
}

const channels: ChannelLike[] = [
  { id: IG1, connectorId: 'instagram', displayName: 'Brand Daily', handle: 'branddaily' },
  { id: YT1, connectorId: 'youtube', displayName: 'Brand', handle: '@brandtv' },
  { id: IG2, connectorId: 'instagram', displayName: 'Other', handle: 'other.page' },
];

describe('a campaign profile in Cloudy', () => {
  it('turns into details Cloudy accepts, with its channels and folder', () => {
    const p = loadProfile(folder(post()));
    const ch = resolveChannels(p.post, channels);
    assert.deepEqual(ch, { ids: [IG1, YT1], problems: [] });
    const { details, problems } = detailsFromProfile(p, ch.ids, null);
    assert.deepEqual(problems, []);
    const d = campaignDetailsSchema.parse(details);
    assert.equal(d.pcFolder, 'brand clips');
    assert.deepEqual(d.platforms, { instagram: 'cloudy', youtube: 'cloudy', tiktok: 'manual' });
    assert.deepEqual(d.title, { maxChars: 50, style: 'a short teaser' });
    assert.deepEqual([d.bannedWords, d.cautionWords], [['guaranteed'], ['payout']]);
    assert.equal(d.remindAtClipsLeft, 3);
    assert.equal(d.submitWithinMinutes, 30);
  });

  it('keeps what only Cloudy holds, and drops the title without YouTube', () => {
    const p = loadProfile(folder(post({ route: { instagram: 'cloudy', tiktok: 'manual' }, channels: ['brand-instagram'] })));
    const current = { ...emptyCampaignDetails(), remindAtClipsLeft: 6, brief: 'the brief', notes: 'a note' };
    const { details, problems } = detailsFromProfile(p, resolveChannels(p.post, channels).ids, current);
    assert.deepEqual(problems, []);
    assert.equal(details.title, null);
    assert.deepEqual([details.remindAtClipsLeft, details.brief, details.notes], [6, 'the brief', 'a note']);
  });

  it('says what to fix: an unknown or doubtful channel, a platform Cloudy cannot post, a broken rule', () => {
    const p = loadProfile(folder(post({ channels: ['nobody-instagram', '@other.page', 'brand'] })));
    const ch = resolveChannels(p.post, [...channels, { id: IG3, connectorId: 'instagram', displayName: 'Brand Two', handle: 'brand2' }]);
    assert.deepEqual(ch.ids, [IG2]);
    assert.equal(ch.problems.length, 2);
    assert.match(ch.problems[0] ?? '', /no connected channel/);
    assert.match(ch.problems[1] ?? '', /@handle or <name>-instagram/);
    const twoBrands = resolveChannels(loadProfile(folder(post({ channels: ['brand-instagram'] }))).post, [...channels, { id: IG3, connectorId: 'instagram', displayName: 'Brand Two', handle: 'brand2' }]);
    assert.match(twoBrands.problems[0] ?? '', /2 channels match/);
    const bad = detailsFromProfile(loadProfile(folder(post({ route: { x: 'cloudy' }, hashtag_count: [5, 3] }))), [], null);
    assert.ok(bad.problems.some((m) => /X can only be posted by hand/.test(m)));
    assert.ok(bad.problems.some((m) => /hashtagCount/.test(m)));
  });

  it('lets one @handle name the same account on Instagram and YouTube', () => {
    const both: ChannelLike[] = [
      { id: IG1, connectorId: 'instagram', displayName: 'Same', handle: 'samename' },
      { id: YT1, connectorId: 'youtube', displayName: 'Same', handle: '@samename' },
    ];
    assert.deepEqual(resolveChannels(loadProfile(folder(post({ channels: ['@samename'] }))).post, both), { ids: [IG1, YT1], problems: [] });
    // Only the platforms Cloudy posts: with YouTube by hand, just the Instagram one.
    assert.deepEqual(resolveChannels(loadProfile(folder(post({ route: { instagram: 'cloudy', youtube: 'manual' }, channels: ['@samename'] }))).post, both).ids, [IG1]);
  });

  it('refuses a profile that is not layout 2', () => {
    assert.throws(() => loadProfile(folder({ schema: 1 })), /not layout 2/);
  });
});
