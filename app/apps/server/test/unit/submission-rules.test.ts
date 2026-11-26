/**
 * Content Rewards submissions (ADR 0013): the rules with no database and no browser
 * (src/submissions/rules.ts), and what the site's words mean (content-rewards/site.ts).
 */
import { emptyCampaignDetails, type CampaignDetails } from '@cloudclipp/shared';
import { describe, expect, it } from 'vitest';
import { reasonFromWindowText, reasonKind, sessionEndsAt, siteCampaignNameFromTitle, submissionIdFromName } from '../../src/submissions/content-rewards/site';
import { alertDue, canMove, cleanMessage, deadlineFor, postIdOf, submitTarget, MESSAGE_MAX } from '../../src/submissions/rules';

const CR = 'https://contentrewards.com/c/campaigns/cc01471a-0dd5-471d-95b7-90955b037974';

function details(over: Partial<CampaignDetails> = {}): CampaignDetails {
  return { ...emptyCampaignDetails(), marketplace: 'Content Rewards', submitUrl: CR, gate: 'submit-after-post', submitWithinMinutes: 30, platforms: { instagram: 'cloudy', youtube: 'cloudy', tiktok: 'manual' }, ...over };
}

describe('which campaigns are submitted', () => {
  it('Content Rewards, its campaign link, "link submitted after posting", and the platforms Cloudy posts', () => {
    const t = submitTarget(details());
    expect(t).not.toBeNull();
    expect(t?.campaignUrl).toBe(CR);
    expect([...(t?.platforms ?? [])].sort()).toEqual(['instagram', 'youtube']);
    expect(t?.minutes).toBe(30);
    expect(submitTarget(details({ platforms: { instagram: 'cloudy', youtube: 'manual' } }))?.platforms).toEqual(new Set(['instagram']));
    expect(submitTarget(details({ marketplace: ' content rewards ' }))).not.toBeNull();
  });

  it('nothing else', () => {
    expect(submitTarget(details({ marketplace: 'Another Market' }))).toBeNull();
    expect(submitTarget(details({ gate: 'approve-before-post' }))).toBeNull();
    expect(submitTarget(details({ gate: null }))).toBeNull();
    expect(submitTarget(details({ submitUrl: null }))).toBeNull();
    expect(submitTarget(details({ submitUrl: 'https://example.com/c/campaigns/cc01471a-0dd5-471d-95b7-90955b037974' }))).toBeNull();
    expect(submitTarget(details({ platforms: { tiktok: 'manual' } }))).toBeNull();
  });

  it('takes the site\'s own 30 minutes when the details give no deadline', () => {
    expect(submitTarget(details({ submitWithinMinutes: null }))?.minutes).toBe(30);
    expect(submitTarget(details({ submitWithinMinutes: 45 }))?.minutes).toBe(45);
  });
});

describe('times and messages', () => {
  it('deadline, and the 15-minute alert', () => {
    const live = new Date('2026-11-27T00:30:00Z');
    expect(deadlineFor(live, 30).toISOString()).toBe('2026-11-27T01:00:00.000Z');
    expect(alertDue(live, new Date('2026-11-27T00:44:59Z'))).toBe(false);
    expect(alertDue(live, new Date('2026-11-27T00:45:00Z'))).toBe(true);
  });

  it('a post id from its link, and messages kept short on one line', () => {
    expect(postIdOf('https://www.instagram.com/reel/DgI8pMFifpQ/')).toBe('DgI8pMFifpQ');
    expect(postIdOf('https://youtu.be/N7CsT8VYYyo')).toBe('N7CsT8VYYyo');
    expect(postIdOf('https://example.com/x')).toBeNull();
    expect(cleanMessage('  two\n lines  ')).toBe('two lines');
    expect(cleanMessage('x'.repeat(2000))).toHaveLength(MESSAGE_MAX);
  });

  it('moves only as the spec says; a sent one is never failed, a finished one never moves', () => {
    expect(canMove('waiting', 'working')).toBe(true);
    expect(canMove('working', 'sent')).toBe(true);
    expect(canMove('sent', 'done')).toBe(true);
    expect(canMove('sent', 'failed')).toBe(false);
    expect(canMove('sent', 'working')).toBe(false);
    expect(canMove('needs_you', 'waiting')).toBe(true);
    for (const final of ['done', 'rehearsed', 'missed'] as const) expect(canMove(final, 'waiting')).toBe(false);
  });
});

describe('the site\'s words (site map, 2026-11-26)', () => {
  const window = (reason: string | null) =>
    [
      'No new clips yet',
      'Post your clip, then come back. You have 30 minutes to submit it.',
      'Open TikTok',
      'Open Instagram',
      'Open YouTube',
      "76 posts can't be submitted",
      ...(reason ? [reason] : []),
      'Posted from one of your linked accounts',
      'Not already submitted to a campaign',
      'Posted within the last 30 minutes',
      "I've read the requirements and accept that non-compliant clips may be auto-rejected.",
      'Submit clip',
    ].join('\n\n');

  it('finds the red reason between the fixed lines and the checks, and none when there is none', () => {
    expect(reasonFromWindowText(window('This clip is already in GTA 6 Clipping Campaign - Tokyo Girl. A clip can only earn once.'))).toBe(
      'This clip is already in GTA 6 Clipping Campaign - Tokyo Girl. A clip can only earn once.',
    );
    expect(reasonFromWindowText(window('Posted yesterday. Clips can be submitted for 30 minutes after posting.'))).toBe('Posted yesterday. Clips can be submitted for 30 minutes after posting.');
    expect(reasonFromWindowText(window(null))).toBeNull();
    expect(reasonFromWindowText('Something else entirely')).toBeNull();
  });

  it('tells "already in this campaign" from "already in another", and a late post', () => {
    const tokyo = 'GTA 6 Clipping Campaign - Tokyo Girl';
    const already = 'This clip is already in GTA 6 Clipping Campaign - Tokyo Girl. A clip can only earn once.';
    expect(reasonKind(already, tokyo)).toBe('already_here');
    expect(reasonKind(already, '$20,000+ Social Media Justice Clipping Campaign')).toBe('already_elsewhere');
    expect(reasonKind(already, null)).toBe('already_elsewhere');
    expect(reasonKind('Posted yesterday. Clips can be submitted for 30 minutes after posting.', tokyo)).toBe('too_late');
    expect(reasonKind('This account is not linked.', tokyo)).toBe('other');
  });

  it('reads the campaign name from the page title and the submission id from its button', () => {
    expect(siteCampaignNameFromTitle('$20,000+ Social Media Justice Clipping Campaign | Content Rewards')).toBe('$20,000+ Social Media Justice Clipping Campaign');
    expect(siteCampaignNameFromTitle('Content Rewards')).toBeNull();
    expect(submissionIdFromName('button "Copy Submission ID bd5d069d-538d-4fc8-836f-2f778153ee93": bd5d069d')).toBe('bd5d069d-538d-4fc8-836f-2f778153ee93');
    expect(submissionIdFromName('button "View details"')).toBeNull();
  });

  it('a session ends with the site\'s session cookie, else its latest cookie', () => {
    const end = Date.UTC(2026, 11, 26, 8, 20, 21) / 1000;
    const cookies = [
      { name: '__Host-cr-access-token', domain: 'contentrewards.com', expires: Date.UTC(2026, 10, 27) / 1000 },
      { name: '__Host-cr-session', domain: 'contentrewards.com', expires: end },
      { name: '_ga', domain: '.contentrewards.com', expires: Date.UTC(2027, 11, 31) / 1000 },
      { name: 'other', domain: 'analytics.example', expires: Date.UTC(2030, 0, 1) / 1000 },
    ];
    expect(sessionEndsAt(cookies)?.toISOString()).toBe('2026-12-26T08:20:21.000Z');
    expect(sessionEndsAt(cookies.filter((c) => c.name !== '__Host-cr-session'))?.toISOString()).toBe('2027-12-31T00:00:00.000Z');
    expect(sessionEndsAt([{ name: 'x', domain: 'contentrewards.com', expires: -1 }])).toBeNull();
  });
});
