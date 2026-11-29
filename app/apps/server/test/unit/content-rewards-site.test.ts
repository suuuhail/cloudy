/**
 * Content Rewards' addresses and words (src/submissions/content-rewards/site.ts): the pure parts.
 * The pages themselves are tried in content-rewards-steps.test.ts, on a stand-in served locally.
 */
import { describe, expect, it } from 'vitest';
import { campaignIdFromUrl, campaignUrl, linkForms, looksSignedOut, postFromLink, scrubHtml, WORDS } from '../../src/submissions/content-rewards/site';

const ID = '40046522-56d9-45ad-9198-faea8eca90c6';

describe('campaign links', () => {
  it('takes only https campaign pages on contentrewards.com', () => {
    expect(campaignIdFromUrl(`https://contentrewards.com/c/campaigns/${ID}`)).toBe(ID);
    expect(campaignIdFromUrl(` https://www.contentrewards.com/c/campaigns/${ID.toUpperCase()}/ `)).toBe(ID);
    expect(campaignIdFromUrl(`http://contentrewards.com/c/campaigns/${ID}`)).toBeNull();
    expect(campaignIdFromUrl(`https://contentrewards.com.evil.example/c/campaigns/${ID}`)).toBeNull();
    expect(campaignIdFromUrl(`https://contentrewards.com/c/campaigns/${ID}/submit`)).toBeNull();
    expect(campaignIdFromUrl('https://contentrewards.com/c/campaigns/not-an-id')).toBeNull();
    expect(campaignIdFromUrl('not a link')).toBeNull();
    expect(campaignUrl(ID)).toBe(`https://contentrewards.com/c/campaigns/${ID}`);
  });
});

describe('post links', () => {
  it('reads the platform and the post id of Instagram, YouTube and TikTok links', () => {
    expect(postFromLink('https://www.instagram.com/reel/DRabc123_-x/')).toEqual({ platform: 'instagram', id: 'DRabc123_-x' });
    expect(postFromLink('https://instagram.com/p/DRabc123/?igsh=xyz')).toEqual({ platform: 'instagram', id: 'DRabc123' });
    expect(postFromLink('https://www.instagram.com/gigaholics/reel/DRabc123/')).toEqual({ platform: 'instagram', id: 'DRabc123' });
    expect(postFromLink('https://youtu.be/dQw4w9WgXcQ')).toEqual({ platform: 'youtube', id: 'dQw4w9WgXcQ' });
    expect(postFromLink('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toEqual({ platform: 'youtube', id: 'dQw4w9WgXcQ' });
    expect(postFromLink('https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=3')).toEqual({ platform: 'youtube', id: 'dQw4w9WgXcQ' });
    expect(postFromLink('https://www.tiktok.com/@someone/video/7312345678901234567')).toEqual({ platform: 'tiktok', id: '7312345678901234567' });
  });

  it('reads the video id of Facebook reel and video links (ADR 0017)', () => {
    // The form Cloudy stores: Meta's permalink_url made a full link (connectors/facebook).
    expect(postFromLink('https://www.facebook.com/reel/1234567890123/')).toEqual({ platform: 'facebook', id: '1234567890123' });
    expect(postFromLink('https://facebook.com/reels/1234567890123')).toEqual({ platform: 'facebook', id: '1234567890123' });
    expect(postFromLink('https://m.facebook.com/reel/1234567890123/?s=yWDuG2&fs=e')).toEqual({ platform: 'facebook', id: '1234567890123' });
    expect(postFromLink('https://web.facebook.com/reel/1234567890123/')).toEqual({ platform: 'facebook', id: '1234567890123' });
    expect(postFromLink('https://www.facebook.com/gtavispeedrunner/videos/1234567890123/')).toEqual({ platform: 'facebook', id: '1234567890123' });
    expect(postFromLink('https://www.facebook.com/videos/1234567890123/')).toEqual({ platform: 'facebook', id: '1234567890123' });
    expect(postFromLink('https://www.facebook.com/watch/?v=1234567890123')).toEqual({ platform: 'facebook', id: '1234567890123' });
  });

  it('refuses Facebook links that name no video', () => {
    expect(postFromLink('https://www.facebook.com/gtavispeedrunner')).toBeNull();
    expect(postFromLink('https://www.facebook.com/share/r/1AbCdEfGh/')).toBeNull();
    expect(postFromLink('https://fb.watch/abcDEF123/')).toBeNull();
    expect(postFromLink('https://www.facebook.com/reel/not-a-number/')).toBeNull();
    expect(postFromLink('https://www.facebook.com/a/b/videos/1234567890123/')).toBeNull();
    expect(postFromLink('https://www.facebook.com/123456789_987654321')).toBeNull();
    expect(postFromLink('https://facebook.com.evil.example/reel/1234567890123/')).toBeNull();
  });

  it('refuses links that are not one post', () => {
    expect(postFromLink('https://www.instagram.com/gigaholics/')).toBeNull();
    expect(postFromLink('https://www.youtube.com/@gigaholics')).toBeNull();
    expect(postFromLink('https://youtu.be/short')).toBeNull();
    expect(postFromLink('https://example.com/reel/DRabc123/')).toBeNull();
    expect(postFromLink('ftp://youtu.be/dQw4w9WgXcQ')).toBeNull();
  });

  it('tries both forms of a YouTube link, and other links as given', () => {
    expect(linkForms('https://youtu.be/dQw4w9WgXcQ')).toEqual(['https://youtu.be/dQw4w9WgXcQ', 'https://www.youtube.com/shorts/dQw4w9WgXcQ']);
    expect(linkForms('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toEqual(['https://www.youtube.com/shorts/dQw4w9WgXcQ', 'https://youtu.be/dQw4w9WgXcQ']);
    expect(linkForms(' https://www.instagram.com/reel/DRabc123/ ')).toEqual(['https://www.instagram.com/reel/DRabc123/']);
  });
});

describe('what a page shows', () => {
  it('knows a sign-in page by its password field, its address, or an e-mail field with sign-in words', () => {
    expect(looksSignedOut('https://contentrewards.com/c/campaigns', { password: true, email: false }, '')).toBe(true);
    expect(looksSignedOut('https://contentrewards.com/login?next=/c/campaigns', { password: false, email: false }, '')).toBe(true);
    expect(looksSignedOut('https://contentrewards.com/sign-in', { password: false, email: false }, '')).toBe(true);
    expect(looksSignedOut('https://contentrewards.com/c/campaigns', { password: false, email: true }, 'Log in to Content Rewards\nEmail')).toBe(true);
    expect(looksSignedOut('https://contentrewards.com/c/campaigns', { password: false, email: false }, 'Your campaigns\nSign in with Google')).toBe(false);
    expect(looksSignedOut('https://contentrewards.com/c/submissions', { password: false, email: false }, 'Your submissions')).toBe(false);
  });

  it('matches the words of the recording', () => {
    expect(WORDS.submitClip.test('Submit clip')).toBe(true);
    expect(WORDS.submitClip.test('Submit clips now')).toBe(false);
    expect(WORDS.agreement.test("I've read the requirements and accept that non-compliant clips may be auto-rejected.")).toBe(true);
    expect(WORDS.agreement.test('I’ve read the requirements')).toBe(true);
    expect(WORDS.checkRecent.test('Posted within the last 30 minutes')).toBe(true);
    expect(WORDS.cantSubmit.test("42 posts can't be submitted ›")).toBe(true);
    expect(WORDS.cantSubmit.test('1 post can’t be submitted')).toBe(true);
  });

  it('has second ways to know the window\'s parts (ADR 0016), never too wide', () => {
    // The window of 2026-11-27.
    expect(WORDS.checkNotSubmitted.test('Not already submitted to any campaign')).toBe(true);
    expect(WORDS.checkNotSubmitted.test('Not already submitted to a campaign')).toBe(true);
    expect(WORDS.checkLinked.test('Posted from one of your linked accounts')).toBe(true);
    expect(WORDS.linkHint.test('https://www.tiktok.com/@username/video...')).toBe(true);
    expect(WORDS.linkHint.test('Paste a link')).toBe(false);
    expect(WORDS.linkFieldName.test('Submit clip link')).toBe(true);
    expect(WORDS.linkFieldName.test('Video URL')).toBe(true);
    expect(WORDS.linkFieldName.test('Search campaigns')).toBe(false);
    // The campaign page's button: other words for "Submit clip", never a bare "Submit".
    for (const yes of ['Submit a clip', 'Submit your clip', 'Submit content', 'Submit clips']) expect(WORDS.submitClipOther.test(yes), yes).toBe(true);
    for (const no of ['Submit', 'Submissions', 'Submit clip link', 'Submit an application']) expect(WORDS.submitClipOther.test(no), no).toBe(false);
    // The window's own send button (looked for only inside the window).
    for (const yes of ['Submit', 'Submit link', 'Submit a clip', 'Submit clip link']) expect(WORDS.sendOther.test(yes), yes).toBe(true);
    for (const no of ['Submissions', 'Cancel', 'Submit an application form']) expect(WORDS.sendOther.test(no), no).toBe(false);
    expect(WORDS.agreementOther.test('I agree to the terms')).toBe(true);
    expect(WORDS.agreementOther.test('Remember me')).toBe(false);
  });

  it('keeps a page\'s structure and drops its scripts, styles, inline pictures and field values', () => {
    const html = '<div class="x"><script>window.__DATA__={"token":"secret"}</script><style>.a{}</style><img src="data:image/png;base64,AAAA"><input value="https://youtu.be/x" placeholder="Paste a link"><svg><path d="M0"/></svg></div>';
    const out = scrubHtml(html);
    expect(out).not.toContain('secret');
    expect(out).not.toContain('base64');
    expect(out).not.toContain('youtu.be');
    expect(out).toContain('placeholder="Paste a link"');
    expect(out).toContain('<div class="x">');
  });
});
