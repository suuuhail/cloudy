import { GUEST_MESSAGES, GUEST_TEXT_MAX, type Channel } from '@cloudclipp/shared';
import { describe, expect, it } from 'vitest';
import { problemText } from '../components/ui';
import { emptyDraft, newTarget, type ComposeDraft } from '../features/compose/draft';
import { collectIssues, EDITOR_ID, overrideId, SCHEDULE_ID } from '../features/compose/issues';
import { ApiError } from './api';
import { demoTimeLeft } from './guest';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe('time left', () => {
  it('counts whole hours, then minutes, and never more than there is', () => {
    const left = (ms: number) => demoTimeLeft(1_000_000_000 + ms, 1_000_000_000);
    expect(left(24 * HOUR)).toBe('24 h left');
    expect(left(24 * HOUR - 1)).toBe('23 h left');
    expect(left(HOUR)).toBe('1 h left');
    expect(left(HOUR - 1)).toBe('59 min left');
    expect(left(MINUTE)).toBe('1 min left');
    expect(left(MINUTE - 1)).toBe('less than a minute left');
    expect(left(-HOUR)).toBe('less than a minute left');
  });
});

describe('the composer’s checks for a guest', () => {
  const now = Date.parse('2026-12-01T10:00:00Z');
  const guest = { endsAt: now + 5 * HOUR };
  const channel = { id: '11111111-1111-4111-8111-111111111111', connectorId: 'sandbox', displayName: 'Demo: reliable', health: 'healthy' } as Channel;
  const draft = (over: Partial<ComposeDraft> = {}): ComposeDraft => ({ ...emptyDraft('UTC'), text: 'Hello', channelIds: [channel.id], targets: { [channel.id]: newTarget(channel, []) }, ...over });
  const issues = (d: ComposeDraft, scheduledAt: number, who: { endsAt: number } | null = guest) =>
    collectIssues({ draft: d, channels: [channel], media: [], uploading: 0, scheduledAt: new Date(scheduledAt), now, guest: who }).filter((i) => i.id.startsWith('guest-') || i.id === 'empty');

  it('a time at or after the end of the demo is refused, a minute before is not', () => {
    const refusal = { id: 'guest-time', severity: 'blocking', message: 'Pick a time before your demo ends.', focusId: SCHEDULE_ID };
    expect(issues(draft(), guest.endsAt)).toEqual([refusal]);
    expect(issues(draft(), guest.endsAt - MINUTE)).toEqual([]);
    expect(issues(draft(), guest.endsAt + 99 * HOUR, null)).toEqual([]);
    // "Post now" has no time.
    expect(issues(draft({ schedule: { mode: 'now', date: '', time: '' } }), guest.endsAt)).toEqual([]);
  });

  it('text over the limit is refused, in the shared text and in a channel’s own', () => {
    const long = 'x'.repeat(GUEST_TEXT_MAX + 1);
    expect(issues(draft({ text: long.slice(1) }), now + HOUR)).toEqual([]);
    expect(issues(draft({ text: long }), now + HOUR)).toEqual([expect.objectContaining({ id: 'guest-text', message: GUEST_MESSAGES.textLimit, focusId: EDITOR_ID })]);
    const own = draft({ targets: { [channel.id]: { overrideOn: true, overrideText: long, settings: {} } } });
    expect(issues(own, now + HOUR)).toEqual([expect.objectContaining({ severity: 'blocking', channelId: channel.id, focusId: overrideId(channel.id) })]);
    expect(issues(own, now + HOUR, null)).toEqual([]);
  });

  it('does not suggest media to someone who cannot add any', () => {
    expect(issues(draft({ text: '' }), now + HOUR).map((i) => i.message)).toEqual(['Write something.']);
    expect(issues(draft({ text: '' }), now + HOUR, null).map((i) => i.message)).toEqual(['Write something or add media.']);
  });
});

describe('the server’s answers', () => {
  it('the guest demo’s own are one sentence; all others keep their title and fields', () => {
    const problem = { type: 'about:blank', title: 'Unprocessable', status: 422, detail: GUEST_MESSAGES.timeLimit, errors: [{ path: 'schedule.at', message: GUEST_MESSAGES.timeLimit }] };
    expect(problemText(new ApiError({ ...problem, code: 'guest_time_limit' }))).toEqual({ title: 'Pick a time before your demo ends.' });
    expect(problemText(new ApiError({ ...problem, code: 'invalid' }))).toEqual({ title: 'Unprocessable', detail: 'Pick a time before your demo ends. schedule.at: Pick a time before your demo ends.' });
  });
});
