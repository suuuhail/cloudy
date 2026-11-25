import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatLocal, intersectWindows, localOf, offsetMinutes, parseSlot, parseWindow, planTimes, utcOf, type PlanInput } from '../src/timeplan';

const TZ = 'America/Chicago';
const at = (iso: string) => Date.parse(iso);
const local = (t: number | null) => (t === null ? null : formatLocal(t, TZ));

function input(over: Partial<PlanInput> = {}): PlanInput {
  return {
    now: at('2026-12-01T12:00:00Z'), // 06:00 in Houston
    timeZone: TZ,
    horizonDays: 7,
    earliestLeadMinutes: 120,
    staggerSameClipMinutes: 60,
    accountGapMinutes: 10,
    attendedWindows: null,
    endsOn: null,
    channels: [
      { id: 'ig', label: 'IG', maxPerDay: 2, minGapMinutes: 240, windows: [parseWindow('12:00-13:00'), parseWindow('19:30-22:30')] },
      { id: 'yt', label: 'YT', maxPerDay: 3, minGapMinutes: 180, windows: [parseWindow('07:00-09:00'), parseWindow('12:00-13:00'), parseWindow('19:30-22:30')] },
    ],
    clipIds: ['01', '02', '03'],
    booked: [],
    keep: new Map(),
    ...over,
  };
}

describe('time zone helpers', () => {
  it('know Houston in winter and summer', () => {
    assert.equal(offsetMinutes(at('2026-12-01T12:00:00Z'), TZ), -360);
    assert.equal(offsetMinutes(at('2027-06-01T12:00:00Z'), TZ), -300);
  });
  it('turn a local time into the right instant across the clock change', () => {
    assert.equal(new Date(utcOf({ y: 2027, m: 3, d: 13 }, 19 * 60 + 30, TZ)).toISOString(), '2027-03-14T01:30:00.000Z');
    assert.equal(new Date(utcOf({ y: 2027, m: 3, d: 14 }, 19 * 60 + 30, TZ)).toISOString(), '2027-03-15T00:30:00.000Z');
    // 02:30 does not exist on 14 March 2027 in Houston: moved forward.
    assert.equal(localOf(utcOf({ y: 2027, m: 3, d: 14 }, 2 * 60 + 30, TZ), TZ).minutes, 3 * 60 + 30);
  });
  it('parse and intersect windows', () => {
    assert.deepEqual(parseWindow('07:00-12:30'), { start: 420, end: 750 });
    assert.throws(() => parseWindow('22:00-02:00'));
    assert.throws(() => parseWindow('7-12'));
    assert.deepEqual(intersectWindows([parseWindow('12:00-13:00'), parseWindow('19:30-22:30')], [parseWindow('07:00-12:30'), parseWindow('19:30-23:00')]), [
      { start: 720, end: 750 },
      { start: 1170, end: 1350 },
    ]);
  });
});

describe('planTimes', () => {
  it('fills windows in order, with the lead, gaps, daily limits and the stagger', () => {
    const plan = planTimes(input());
    assert.deepEqual(
      plan.map((e) => [e.clipId, e.channelId, local(e.at)]),
      [
        ['01', 'ig', 'Tue 01 Dec 12:00'],
        ['01', 'yt', 'Tue 01 Dec 19:30'], // an hour after Instagram, and a window ends before its end time
        ['02', 'ig', 'Tue 01 Dec 19:30'],
        ['02', 'yt', 'Wed 02 Dec 07:00'], // 22:30 would be the window's end
        ['03', 'ig', 'Wed 02 Dec 12:00'], // two a day on Instagram
        ['03', 'yt', 'Wed 02 Dec 19:30'], // 3 h after 07:00 is 10:00; 13:00 is the window's end
      ],
    );
  });

  it('never plans before now plus the lead', () => {
    const plan = planTimes(input({ now: at('2026-12-01T17:30:00Z') })); // 11:30 Houston: 12:00 is too close
    assert.equal(local(plan[0]?.at ?? null), 'Tue 01 Dec 19:30');
  });

  it("counts this campaign's posts already booked on the channel", () => {
    const booked = [
      { channelId: 'ig', at: utcOf({ y: 2026, m: 12, d: 1 }, 12 * 60, TZ), sameCampaign: true },
      { channelId: 'ig', at: utcOf({ y: 2026, m: 12, d: 1 }, 20 * 60, TZ), sameCampaign: true },
    ];
    const plan = planTimes(input({ booked, channels: [input().channels[0]!], clipIds: ['01'] }));
    assert.equal(local(plan[0]?.at ?? null), 'Wed 02 Dec 12:00'); // the day is full (2 a day)
  });

  it('keeps the gap from a booked post later the same window', () => {
    const booked = [{ channelId: 'ig', at: utcOf({ y: 2026, m: 12, d: 1 }, 21 * 60, TZ), sameCampaign: true }];
    const plan = planTimes(input({ booked, channels: [input().channels[0]!], clipIds: ['01', '02'] }));
    assert.deepEqual(plan.map((e) => local(e.at)), ['Tue 01 Dec 12:00', 'Wed 02 Dec 12:00']);
  });

  it('only uses the attended windows when the campaign needs a quick submission', () => {
    const plan = planTimes(input({ attendedWindows: [parseWindow('19:30-23:00')], clipIds: ['01'] }));
    assert.deepEqual(plan.map((e) => local(e.at)), ['Tue 01 Dec 19:30', 'Tue 01 Dec 20:30']);
  });

  it('stops at the end date and the horizon', () => {
    const plan = planTimes(input({ endsOn: '2026-12-01', clipIds: ['01', '02', '03'] }));
    assert.equal(plan.filter((e) => e.channelId === 'ig' && e.at !== null).length, 2);
    assert.ok(plan.some((e) => e.at === null));
    const short = planTimes(input({ horizonDays: 1, channels: [{ ...input().channels[0]!, maxPerDay: 1 }], clipIds: ['01', '02', '03'] }));
    // One day ahead ends Wednesday 06:00 in Houston; one post a day: only Tuesday noon fits.
    assert.deepEqual(short.map((e) => local(e.at)), ['Tue 01 Dec 12:00', null, null]);
  });

  it('keeps times the batch already holds, and plans around them', () => {
    const kept = utcOf({ y: 2026, m: 12, d: 1 }, 12 * 60, TZ);
    const plan = planTimes(input({ keep: new Map([['01|ig', kept]]), channels: [input().channels[0]!], clipIds: ['01', '02'] }));
    assert.deepEqual(
      plan.map((e) => [e.clipId, local(e.at), e.kept]),
      [
        ['01', 'Tue 01 Dec 12:00', true],
        ['02', 'Tue 01 Dec 19:30', false],
      ],
    );
  });

  it('gives the same plan for the same input', () => {
    assert.deepEqual(planTimes(input()), planTimes(input()));
  });
});

describe('exact posting times (slots)', () => {
  const IST = 'Asia/Kolkata';
  const slots = ['00:30', '05:30', '09:00'].map((t) => parseSlot(t, 30));
  const istInput = (over: Partial<PlanInput> = {}): PlanInput =>
    input({
      now: at('2026-11-25T12:00:00Z'), // 17:30 IST
      timeZone: IST,
      horizonDays: 21,
      staggerSameClipMinutes: 0,
      channels: [
        { id: 'ig', label: 'IG', maxPerDay: 3, minGapMinutes: 180, windows: slots },
        { id: 'yt', label: 'YT', maxPerDay: 3, minGapMinutes: 180, windows: slots },
      ],
      clipIds: ['01', '02', '03', '04'],
      ...over,
    });

  it('parse on the 5-minute grid only', () => {
    assert.deepEqual(parseSlot('05:30'), { start: 330, end: 335 });
    assert.deepEqual(parseSlot('05:30', 30), { start: 330, end: 360 });
    assert.deepEqual(parseSlot('23:45', 30), { start: 1425, end: 1440 });
    assert.throws(() => parseSlot('05:32'), /5-minute grid/);
    assert.throws(() => parseSlot('24:00'));
    assert.throws(() => parseSlot('5:30'));
  });

  it('give each clip one slot, the same on both channels, three a day', () => {
    const plan = planTimes(istInput());
    assert.deepEqual(
      plan.map((e) => [e.clipId, e.channelId, e.at === null ? null : formatLocal(e.at, IST)]),
      [
        ['01', 'ig', 'Thu 26 Nov 00:30'],
        ['01', 'yt', 'Thu 26 Nov 00:30'],
        ['02', 'ig', 'Thu 26 Nov 05:30'],
        ['02', 'yt', 'Thu 26 Nov 05:30'],
        ['03', 'ig', 'Thu 26 Nov 09:00'],
        ['03', 'yt', 'Thu 26 Nov 09:00'],
        ['04', 'ig', 'Fri 27 Nov 00:30'],
        ['04', 'yt', 'Fri 27 Nov 00:30'],
      ],
    );
    // 00:30 IST is 19:00 in London and 05:30 IST is 19:00 in New York (winter time).
    assert.equal(formatLocal(at('2026-11-25T19:00:00Z'), 'Europe/London'), 'Wed 25 Nov 19:00');
    assert.equal(formatLocal(plan[2]?.at ?? 0, 'America/New_York'), 'Wed 25 Nov 19:00');
  });

  it('skip a slot that is too close, and go 10 minutes after another campaign on a shared account', () => {
    const plan = planTimes(istInput({ now: at('2026-11-25T18:00:00Z'), booked: [{ channelId: 'ig', at: at('2026-11-26T00:00:00Z'), sameCampaign: false }], clipIds: ['01'] }));
    // 23:30 IST now: 00:30 is inside the 2-hour lead. Another campaign holds Instagram at 05:30, so
    // this one goes at 05:40; its YouTube post never goes before its Instagram post.
    assert.deepEqual(
      plan.map((e) => [e.channelId, e.at === null ? null : formatLocal(e.at, IST)]),
      [
        ['ig', 'Thu 26 Nov 05:40'],
        ['yt', 'Thu 26 Nov 05:40'],
      ],
    );
  });

  it('give every campaign its own three a day on a shared account', () => {
    // Another campaign already holds all three Instagram slots of Thursday.
    const theirs = ['2026-11-25T19:00:00Z', '2026-11-26T00:00:00Z', '2026-11-26T03:30:00Z'].map((t) => ({ channelId: 'ig', at: at(t), sameCampaign: false }));
    const plan = planTimes(istInput({ booked: theirs, channels: [istInput().channels[0]!], clipIds: ['01', '02', '03', '04'] }));
    assert.deepEqual(
      plan.map((e) => (e.at === null ? null : formatLocal(e.at, IST))),
      ['Thu 26 Nov 00:40', 'Thu 26 Nov 05:40', 'Thu 26 Nov 09:10', 'Fri 27 Nov 00:30'],
    );
    // This campaign's own posts fill its day: a fourth waits for the next day.
    const mine = theirs.map((b) => ({ ...b, sameCampaign: true }));
    assert.equal(formatLocal(planTimes(istInput({ booked: mine, channels: [istInput().channels[0]!], clipIds: ['01'] }))[0]?.at ?? 0, IST), 'Fri 27 Nov 00:30');
  });
});
