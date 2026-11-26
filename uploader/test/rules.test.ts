import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { emptyCampaignDetails, type CampaignDetails } from '../../app/packages/shared/src/index';
import { loadBatch, postingRulesSchema, timingFor } from '../src/files';
import { campaignFindings, clipFindings, duplicateTitleFindings, hasPhrase, instagramText } from '../src/rules';

function details(over: Partial<CampaignDetails> = {}): CampaignDetails {
  return {
    ...emptyCampaignDetails(),
    gate: 'submit-after-post',
    platforms: { instagram: 'cloudy', youtube: 'cloudy', tiktok: 'manual' },
    channelIds: ['ig', 'yt'],
    title: { maxChars: 50, style: '' },
    caption: { parts: ['hook', 'cta', 'hashtags'], maxChars: 300, emoji: 'cta-only', style: '' },
    requiredLines: ['Learn more ⤵︎ link in bio'],
    requiredMentions: ['@brand', ['@a', '@b']],
    requiredHashtags: ['#Brand'],
    hashtagCount: [2, 3],
    disclosure: { inCaption: false, platformLabel: false },
    bannedWords: ['guaranteed'],
    cautionWords: ['income'],
    ...over,
  };
}

const good = 'Here is the hook.\nLearn more ⤵︎ link in bio\n@brand @b\n#Brand #clips';
const codes = (fs: { level: string; message: string }[]) => fs.map((f) => `${f.level}: ${f.message}`);

describe('clip rules', () => {
  it('pass a caption that follows every rule', () => {
    assert.deepEqual(clipFindings(details(), { id: '01', title: 'A short title', caption: good }), []);
  });

  it('report each broken rule', () => {
    const out = codes(clipFindings(details(), { id: '01', title: 'Guaranteed <results> for everyone who watches this whole clip', caption: 'Income 💸 www.site.com #one' }));
    assert.ok(out.includes('error: Required line missing: Learn more ⤵︎ link in bio'));
    assert.ok(out.includes('error: Required mention missing: @brand'));
    assert.ok(out.includes('error: Required mention missing: @a or @b'));
    assert.ok(out.includes('error: Required hashtag missing: #Brand'));
    assert.ok(out.includes('error: 1 hashtags; the rule is 2 to 3'));
    assert.ok(out.includes('error: Emoji are allowed only in the call to action'));
    assert.ok(out.includes('error: Links are not allowed in the post (they go in the bio)'));
    assert.ok(out.includes('error: Banned word: guaranteed'));
    assert.ok(out.includes('warn: Look before posting: "income"'));
    assert.ok(out.some((m) => m.startsWith('error: The title has 61 characters')));
    assert.ok(out.includes('error: The title may not contain < or >'));
  });

  it('need a title only when YouTube is posted by Cloudy', () => {
    assert.ok(codes(clipFindings(details(), { id: '01', title: null, caption: good })).includes('error: A YouTube title is needed'));
    assert.deepEqual(codes(clipFindings(details({ platforms: { instagram: 'cloudy' } }), { id: '01', title: null, caption: good })), ['warn: No title: the Instagram caption starts straight with the description']);
  });

  it('put the title, an empty line, then the caption on Instagram', () => {
    assert.equal(instagramText({ title: ' he really said that 💀 ', caption: ' The caption.\n#Brand ' }), 'he really said that 💀\n\nThe caption.\n#Brand');
    assert.equal(instagramText({ title: null, caption: 'Only the caption' }), 'Only the caption');
  });

  it('allow 💀 and 😭 in the title even when the caption takes no emoji', () => {
    const d = details({ caption: { parts: ['hook', 'hashtags'], maxChars: 300, emoji: 'none', style: '' }, requiredLines: [] });
    assert.deepEqual(codes(clipFindings(d, { id: '01', title: 'bro did NOT see that coming 😭💀', caption: 'Plain caption.\n@brand @b\n#Brand #clips' })), []);
    assert.ok(codes(clipFindings(d, { id: '01', title: 'ok', caption: 'Plain caption 😭\n@brand @b\n#Brand #clips' })).includes('error: Emoji are not allowed in the caption'));
  });

  it("count the title line against Instagram's own limit, not the campaign's caption limit", () => {
    const d = details({ platforms: { instagram: 'cloudy' }, caption: { parts: ['hook'], maxChars: 2200, emoji: 'some', style: '' }, requiredLines: [], requiredMentions: [], requiredHashtags: [], hashtagCount: [0, 5] });
    const out = codes(clipFindings(d, { id: '01', title: 'x'.repeat(50), caption: 'y'.repeat(2190) }));
    assert.ok(out.some((m) => m.startsWith('error: The Instagram caption (title, empty line, caption) has 2242 characters')));
  });

  it('refuse an empty caption, a missing disclosure and repeated titles', () => {
    assert.deepEqual(codes(clipFindings(details(), { id: '02', title: 'x', caption: '  ' })), ['error: The caption is empty']);
    assert.ok(codes(clipFindings(details({ disclosure: { inCaption: '#ad', platformLabel: false } }), { id: '01', title: 't', caption: good })).includes('error: The caption must start with #ad'));
    assert.equal(duplicateTitleFindings(details(), [{ id: '01', title: 'Same', caption: '' }, { id: '02', title: 'same ', caption: '' }])[0]?.message, 'Same title as clip 01');
  });

  it('match whole words only', () => {
    assert.ok(hasPhrase('Results guaranteed!', 'guaranteed'));
    assert.ok(!hasPhrase('Unguaranteed', 'guaranteed'));
    assert.ok(hasPhrase('make money fast', 'make money'));
  });
});

describe('campaign rules', () => {
  it('stop a switched-off campaign, open questions and missing channels', () => {
    const out = codes(campaignFindings('X', false, details({ open: ['Which account?'], gate: null }), new Map([['ig', 'instagram']])));
    assert.ok(out.includes('error: "X" is switched off (Active = No) in Cloudy: nothing is handed off'));
    assert.ok(out.includes('error: Open question in Cloudy: Which account?'));
    assert.ok(out.some((m) => m.startsWith('error: The submission type is not set')));
    assert.ok(out.includes('error: No YouTube channel is chosen for this campaign in Cloudy'));
  });
  it('pass a ready campaign', () => {
    assert.deepEqual(campaignFindings('X', true, details(), new Map([['ig', 'instagram'], ['yt', 'youtube']])), []);
  });
});

describe('posts.json and posting-rules.json', () => {
  it('load a batch and name it after its folder', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cloudy-push-'));
    mkdirSync(join(dir, 'output', 'v2'), { recursive: true });
    writeFileSync(join(dir, 'output', 'v2', 'posts.json'), JSON.stringify({ version: 1, campaign: 'Brand Clips', clips: [{ id: '01', file: '01.mp4', title: 'T', caption: 'C' }] }));
    const b = loadBatch(dir);
    assert.equal(b.name, 'v2');
    assert.equal(b.posts.clips[0]?.id, '01');
  });
  it('refuse files outside the batch and repeated clip ids', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cloudy-push-'));
    writeFileSync(join(dir, 'posts.json'), JSON.stringify({ version: 1, campaign: 'B', clips: [{ id: '01', file: '../x.mp4', caption: 'C' }, { id: '01', file: 'y.mp4', caption: 'C' }] }));
    assert.throws(() => loadBatch(join(dir, 'posts.json')), /inside the batch folder.*used twice|used twice.*inside the batch folder/s);
  });
  it('give a channel its own timing over its platform’s', () => {
    const rules = postingRulesSchema.parse({
      version: 1,
      timezone: 'America/Chicago',
      horizonDays: 7,
      earliestLeadMinutes: 120,
      staggerSameClipMinutes: 60,
      attendedWindows: ['07:00-12:30'],
      youtube: { privacy: 'public', madeForKids: false },
      places: { houston: { id: '115963528414384', name: 'Houston, Texas' } },
      platforms: { instagram: { maxPerDay: 2, minGapMinutes: 240, windows: ['12:00-13:00'] }, youtube: { maxPerDay: 3, minGapMinutes: 180, windows: ['07:00-09:00'] } },
      channels: { '@main': { maxPerDay: 1 } },
    });
    assert.deepEqual(timingFor(rules, 'instagram', { handle: 'main', displayName: 'Main' }), { maxPerDay: 1, minGapMinutes: 240, windows: [{ start: 720, end: 780 }] });
    assert.equal(timingFor(rules, 'instagram', { handle: 'other', displayName: 'Other' }).maxPerDay, 2);
  });
  it('read exact posting times next to windows, and default to no attended windows', () => {
    const rules = postingRulesSchema.parse({
      version: 1,
      timezone: 'Asia/Kolkata',
      timezoneLabel: 'IST',
      showZones: [{ label: 'UK', zone: 'Europe/London' }],
      horizonDays: 21,
      earliestLeadMinutes: 120,
      staggerSameClipMinutes: 0,
      youtube: { privacy: 'public', madeForKids: false },
      places: {},
      platforms: { instagram: { maxPerDay: 3, minGapMinutes: 180, slots: ['09:00', '00:30', '05:30'] }, youtube: { maxPerDay: 3, minGapMinutes: 180, windows: ['19:00-20:00'], slots: ['09:00'] } },
      channels: { '@second': { slots: ['12:00'] } },
    });
    assert.deepEqual(rules.attendedWindows, []);
    // A slot may be taken up to 30 minutes after its time (slotSpreadMinutes), for a second campaign on the account.
    assert.equal(rules.slotSpreadMinutes, 30);
    assert.equal(rules.accountGapMinutes, 10);
    assert.deepEqual(timingFor(rules, 'instagram', { handle: 'main', displayName: 'Main' }).windows, [
      { start: 30, end: 60 },
      { start: 330, end: 360 },
      { start: 540, end: 570 },
    ]);
    assert.deepEqual(timingFor(rules, 'youtube', { handle: 'main', displayName: 'Main' }).windows, [
      { start: 540, end: 570 },
      { start: 1140, end: 1200 },
    ]);
    assert.deepEqual(timingFor(rules, 'instagram', { handle: 'second', displayName: 'Second' }).windows, [{ start: 720, end: 750 }]);
    assert.equal(postingRulesSchema.safeParse({ ...rules, platforms: { ...rules.platforms, instagram: { maxPerDay: 3, minGapMinutes: 0 } } }).success, false);
  });
});
