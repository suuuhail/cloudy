/**
 * Facebook Pages in cloudy-push (ADR 0015): campaigns that route Facebook to Cloudy get a reel on
 * their Page with the Instagram text, at Instagram's times unless posting-rules.json gives
 * Facebook its own, and a clip a reel cannot be (over 90 s, under 3 s, too small) skips only its
 * Facebook post.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { campaignDetailsSchema, emptyCampaignDetails, type CampaignDetails } from '../../app/packages/shared/src/index';
import { postingRulesSchema, timingFor } from '../src/files';
import { facebookSkipReason, videoFindings } from '../src/media';
import { detailsFromProfile, loadProfile, resolveChannels, type ChannelLike } from '../src/profile';
import { campaignFindings, clipFindings, instagramText } from '../src/rules';
import { formatLocal, parseSlot, planTimes } from '../src/timeplan';

const FB = '55555555-5555-4555-8555-555555555555';
const IG = '11111111-1111-4111-8111-111111111111';

function details(over: Partial<CampaignDetails> = {}): CampaignDetails {
  return {
    ...emptyCampaignDetails(),
    gate: 'submit-after-post',
    platforms: { instagram: 'cloudy', facebook: 'cloudy' },
    channelIds: [IG, FB],
    caption: { parts: ['hook', 'hashtags'], maxChars: 2200, emoji: 'some', style: '' },
    hashtagCount: [0, 5],
    disclosure: { inCaption: false, platformLabel: false },
    ...over,
  };
}

describe('Facebook in campaign details', () => {
  it('may be set to "Cloudy posts it" or posted by hand', () => {
    assert.equal(campaignDetailsSchema.safeParse({ ...emptyCampaignDetails(), platforms: { facebook: 'cloudy' } }).success, true);
    assert.equal(campaignDetailsSchema.safeParse({ ...emptyCampaignDetails(), platforms: { facebook: 'manual' } }).success, true);
    assert.equal(campaignDetailsSchema.safeParse({ ...emptyCampaignDetails(), platforms: { facebook: 'sometimes' } }).success, false);
  });

  it('needs a Page chosen when it is routed to Cloudy', () => {
    const missing = campaignFindings('Brand', true, details(), new Map([[IG, 'instagram']]));
    assert.ok(missing.some((f) => f.level === 'error' && f.message === 'No Facebook Page is chosen for this campaign in Cloudy'));
    const ok = campaignFindings('Brand', true, details(), new Map([[IG, 'instagram'], [FB, 'facebook']]));
    assert.deepEqual(ok.filter((f) => f.level === 'error'), []);
    // A Facebook-only campaign is a campaign Cloudy posts.
    assert.deepEqual(campaignFindings('Brand', true, details({ platforms: { facebook: 'cloudy' } }), new Map([[FB, 'facebook']])).filter((f) => f.level === 'error'), []);
  });

  it('checks the Facebook text: the Instagram text, within Cloudy’s 2,200 characters', () => {
    const clip = { id: '01', title: 'this is crazy 💀', caption: 'The hook. #clips' };
    assert.equal(instagramText(clip), 'this is crazy 💀\n\nThe hook. #clips');
    assert.deepEqual(clipFindings(details(), clip), []);
    const long = clipFindings(details({ platforms: { facebook: 'cloudy' }, caption: { parts: ['hook'], maxChars: 2200, emoji: 'some', style: '' } }), { id: '02', title: 'x'.repeat(100), caption: 'y'.repeat(2150) });
    assert.ok(long.some((f) => f.level === 'error' && /Facebook text .* has 2252 characters; the most is 2200/.test(f.message)));
    const untitled = clipFindings(details({ platforms: { facebook: 'cloudy' } }), { id: '03', title: null, caption: 'The hook. #clips' });
    assert.ok(untitled.some((f) => f.level === 'warn' && /Facebook text starts straight/.test(f.message)));
  });
});

describe('Facebook reel limits in cloudy-push', () => {
  const facts = (durationSec: number, width = 1080, height = 1920) => ({ bytes: 30_000_000, sha256: 'x', width, height, durationSec });

  it('skips only the Facebook post of a clip a reel cannot be', () => {
    assert.equal(facebookSkipReason(facts(45)), null);
    assert.match(facebookSkipReason(facts(95)) ?? '', /95\.0 s, over Facebook's 90 s/);
    assert.match(facebookSkipReason(facts(2)) ?? '', /at least 3 s/);
    assert.match(facebookSkipReason(facts(45, 360, 640)) ?? '', /at least 540x960/);
    assert.equal(facebookSkipReason({ width: null, height: null, durationSec: null }), null);
  });

  it('warns, never stops the batch, for a clip too long for Facebook', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cloudy-push-fb-'));
    const file = join(dir, 'c01.mp4');
    writeFileSync(file, 'x');
    const out = videoFindings('c01', file, facts(95), { youtube: false, instagram: true, facebook: true });
    assert.deepEqual(out.map((f) => f.level), ['warn']);
    assert.match(out[0]?.message ?? '', /^Not posted to Facebook: it lasts 95\.0 s/);
    assert.deepEqual(videoFindings('c01', file, facts(95), { youtube: false, instagram: true }), []);
  });
});

describe('Facebook timing', () => {
  const base = {
    version: 1,
    timezone: 'Asia/Kolkata',
    horizonDays: 21,
    earliestLeadMinutes: 120,
    staggerSameClipMinutes: 0,
    youtube: { privacy: 'public', madeForKids: false },
    places: {},
    channels: {},
  };

  it('posts at Instagram’s times unless posting-rules.json gives Facebook its own', () => {
    const shared = postingRulesSchema.parse({ ...base, platforms: { instagram: { maxPerDay: 3, minGapMinutes: 180, slots: ['00:30', '05:30', '09:00'] }, youtube: { maxPerDay: 3, minGapMinutes: 180, slots: ['09:00'] } } });
    assert.deepEqual(timingFor(shared, 'facebook', { handle: null, displayName: 'Gigaholics' }), timingFor(shared, 'instagram', { handle: null, displayName: 'Gigaholics' }));
    const own = postingRulesSchema.parse({ ...base, platforms: { ...shared.platforms, facebook: { maxPerDay: 2, minGapMinutes: 240, slots: ['20:00'] } } });
    assert.deepEqual(timingFor(own, 'facebook', { handle: null, displayName: 'Gigaholics' }), { maxPerDay: 2, minGapMinutes: 240, windows: [{ start: 1200, end: 1230 }] });
  });

  it('leaves the skipped Facebook posts out of the plan, and plans the rest as before', () => {
    const slots = ['00:30', '05:30', '09:00'].map((s) => parseSlot(s, 30));
    const entries = planTimes({
      now: Date.parse('2026-11-27T10:00:00Z'),
      timeZone: 'Asia/Kolkata',
      horizonDays: 7,
      earliestLeadMinutes: 120,
      staggerSameClipMinutes: 0,
      accountGapMinutes: 10,
      attendedWindows: null,
      endsOn: null,
      channels: [
        { id: IG, label: 'IG', maxPerDay: 3, minGapMinutes: 180, windows: slots },
        { id: FB, label: 'FB', maxPerDay: 3, minGapMinutes: 180, windows: slots },
      ],
      clipIds: ['01', '02'],
      booked: [],
      keep: new Map(),
      skip: new Set([`02|${FB}`]),
    });
    assert.deepEqual(
      entries.map((e) => `${e.clipId} ${e.channelId === FB ? 'FB' : 'IG'} ${e.at === null ? '-' : formatLocal(e.at, 'Asia/Kolkata')}`),
      ['01 IG Sat 28 Nov 00:30', '01 FB Sat 28 Nov 00:30', '02 IG Sat 28 Nov 05:30'],
    );
  });
});

describe('Facebook in a campaign profile', () => {
  const channels: ChannelLike[] = [
    { id: IG, connectorId: 'instagram', displayName: 'Gigaholics', handle: 'gigaholics' },
    { id: FB, connectorId: 'facebook', displayName: 'Gigaholics', handle: null },
  ];
  function folder(post: Record<string, unknown>): string {
    const dir = mkdtempSync(join(tmpdir(), 'cloudy-push-fbp-'));
    mkdirSync(join(dir, 'x'));
    writeFileSync(join(dir, 'campaign.profile.json'), JSON.stringify({ slug: 'brand', name: 'Brand', post }));
    return dir;
  }
  const post = {
    schema: 2,
    cloudy_campaign: 'Brand',
    gate: 'none',
    route: { instagram: 'cloudy', facebook: 'cloudy' },
    channels: ['@gigaholics', 'gigaholics-facebook'],
    caption: { parts: ['hook', 'hashtags'], max_chars: 500, emoji: 'some' },
    hashtag_count: [0, 5],
    disclosure: { in_caption: false, platform_label: false },
  };

  it('names a Page as <name>-facebook and routes Facebook to Cloudy', () => {
    const p = loadProfile(folder(post));
    const ch = resolveChannels(p.post, channels);
    assert.deepEqual(ch, { ids: [IG, FB], problems: [] });
    const { details: d, problems } = detailsFromProfile(p, ch.ids, null);
    assert.deepEqual(problems, []);
    assert.deepEqual(d.platforms, { instagram: 'cloudy', facebook: 'cloudy' });
  });
});
