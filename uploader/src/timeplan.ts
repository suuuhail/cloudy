/**
 * The time planner (upload-automation-plan.md §4): a fixed program, so the same input always gives
 * the same plan. It works in the audience's time zone (posting-rules.json `timezone`) and returns
 * UTC instants, so the PC's own time zone never matters and clock changes are handled.
 */

const MINUTE = 60_000;
const DAY_MINUTES = 24 * 60;
/** Planned times are rounded up to this many minutes. */
export const SLOT_MINUTES = 5;

/** A window of the day, in minutes after local midnight: a post may start at `start` and before `end` (end ≤ 1440). */
export interface Window {
  start: number;
  end: number;
}

/** "HH:MM-HH:MM" (end may be 24:00; a window may not cross midnight). */
export function parseWindow(text: string): Window {
  const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(text.trim());
  if (!m) throw new Error(`"${text}" is not a window like 07:00-12:30`);
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  if (Number(m[2]) > 59 || Number(m[4]) > 59 || start >= DAY_MINUTES || end > DAY_MINUTES || end <= start) {
    throw new Error(`"${text}" is not a window inside one day (the end must come after the start)`);
  }
  return { start, end };
}

/**
 * "HH:MM": one posting time (a slot). It is a window from that time, `spreadMinutes` long (one
 * planning step by default, so a post takes the slot exactly or not at all). A longer spread lets
 * two campaigns that share an account post in the same slot a few minutes apart. Slots sit on the
 * 5-minute grid.
 */
export function parseSlot(text: string, spreadMinutes: number = SLOT_MINUTES): Window {
  const m = /^(\d{2}):(\d{2})$/.exec(text.trim());
  if (!m) throw new Error(`"${text}" is not a time like 00:30`);
  const start = Number(m[1]) * 60 + Number(m[2]);
  if (Number(m[2]) > 59 || start >= DAY_MINUTES) throw new Error(`"${text}" is not a time of day`);
  if (start % SLOT_MINUTES !== 0) throw new Error(`"${text}": a posting time must be on the ${SLOT_MINUTES}-minute grid (e.g. 00:30, 05:35)`);
  return { start, end: Math.min(DAY_MINUTES, start + Math.max(SLOT_MINUTES, spreadMinutes)) };
}

/** Minutes the zone is ahead of UTC at this instant (Chicago in winter: -360). */
export function offsetMinutes(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((p) => p.type === type)?.value ?? NaN);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((asUtc - Math.floor(utcMs / 1000) * 1000) / MINUTE);
}

/** A calendar day in the zone. */
export interface LocalDay {
  y: number;
  m: number;
  d: number;
}

export function dayKey(day: LocalDay): string {
  return `${String(day.y).padStart(4, '0')}-${String(day.m).padStart(2, '0')}-${String(day.d).padStart(2, '0')}`;
}

/** The local day and the minutes after local midnight of an instant. */
export function localOf(utcMs: number, timeZone: string): { day: LocalDay; minutes: number } {
  const shifted = new Date(utcMs + offsetMinutes(utcMs, timeZone) * MINUTE);
  return {
    day: { y: shifted.getUTCFullYear(), m: shifted.getUTCMonth() + 1, d: shifted.getUTCDate() },
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  };
}

/**
 * The instant of a local day and time. On the spring-forward day a time that does not exist is
 * moved forward by the gap; on the fall-back day the first of the two instants is taken.
 */
export function utcOf(day: LocalDay, minutes: number, timeZone: string): number {
  const guess = Date.UTC(day.y, day.m - 1, day.d, 0, minutes);
  const first = guess - offsetMinutes(guess, timeZone) * MINUTE;
  const second = guess - offsetMinutes(first, timeZone) * MINUTE;
  const wanted = dayKey(day) + '|' + String(minutes % DAY_MINUTES);
  const matches = [first, second].filter((t) => {
    const l = localOf(t, timeZone);
    return dayKey(l.day) + '|' + String(l.minutes) === wanted;
  });
  // Both match: the fall-back hour, take the first. None: the spring-forward gap, move forward.
  return matches.length > 0 ? Math.min(...matches) : Math.max(first, second);
}

export function nextDay(day: LocalDay): LocalDay {
  const t = new Date(Date.UTC(day.y, day.m - 1, day.d + 1));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

/** The parts two lists of windows share. */
export function intersectWindows(a: readonly Window[], b: readonly Window[]): Window[] {
  const out: Window[] = [];
  for (const x of a) {
    for (const y of b) {
      const start = Math.max(x.start, y.start);
      const end = Math.min(x.end, y.end);
      if (end > start) out.push({ start, end });
    }
  }
  return out.sort((p, q) => p.start - q.start);
}

export interface PlanChannel {
  id: string;
  /** For the table only. */
  label: string;
  /** Posts a day on this channel for this campaign (owner, 2026-11-26: the limit is per campaign). */
  maxPerDay: number;
  /** Least time between two posts of this campaign on this channel. */
  minGapMinutes: number;
  windows: readonly Window[];
}

export interface PlanInput {
  now: number;
  timeZone: string;
  horizonDays: number;
  earliestLeadMinutes: number;
  staggerSameClipMinutes: number;
  /** Only times inside these windows (campaigns whose live link must be submitted soon after posting); null: no limit. */
  attendedWindows: readonly Window[] | null;
  /** The campaign's last posting day (YYYY-MM-DD, local); null: none. */
  endsOn: string | null;
  channels: readonly PlanChannel[];
  /** In posting order. */
  clipIds: readonly string[];
  /** Least time between any two posts on one channel, whatever their campaign (an account shared by campaigns). */
  accountGapMinutes: number;
  /** Times already taken on these channels (other posts in Cloudy); `sameCampaign`: one of this campaign's. */
  booked: readonly { channelId: string; at: number; sameCampaign: boolean }[];
  /** Times this batch already holds (kept as they are): key `${clipId}|${channelId}`. */
  keep: ReadonlyMap<string, number>;
  /** Posts not to plan at all (a clip a channel's platform cannot take): key `${clipId}|${channelId}`. */
  skip?: ReadonlySet<string>;
}

export interface PlanEntry {
  clipId: string;
  channelId: string;
  /** null: no free time before the horizon, the end date or inside the windows. */
  at: number | null;
  kept: boolean;
}

function roundUp(utcMs: number): number {
  const step = SLOT_MINUTES * MINUTE;
  return Math.ceil(utcMs / step) * step;
}

/**
 * Plans one time per clip per channel, clip by clip in order:
 * - inside the channel's windows (and the attended windows when given), in the zone's local time;
 * - no earlier than now + the lead, nor before the same clip's earlier channel + the stagger;
 * - at most `maxPerDay` of this campaign's posts on a channel's local day, `minGapMinutes` from
 *   this campaign's other posts on it and `accountGapMinutes` from any other campaign's, counting
 *   what Cloudy already has booked;
 * - never after the end date or beyond the horizon.
 */
export function planTimes(input: PlanInput): PlanEntry[] {
  const horizonEnd = input.now + input.horizonDays * DAY_MINUTES * MINUTE;
  const taken = new Map<string, { at: number; mine: boolean }[]>();
  const take = (channelId: string, at: number, mine: boolean) => {
    const list = taken.get(channelId) ?? [];
    list.push({ at, mine });
    taken.set(channelId, list);
  };
  for (const b of input.booked) take(b.channelId, b.at, b.sameCampaign);
  for (const [key, at] of input.keep) take(key.split('|')[1] ?? '', at, true);

  const perDay = (channelId: string, day: LocalDay): number =>
    (taken.get(channelId) ?? []).filter((t) => t.mine && dayKey(localOf(t.at, input.timeZone).day) === dayKey(day)).length;
  const accountGap = input.accountGapMinutes * MINUTE;

  const out: PlanEntry[] = [];
  for (const clipId of input.clipIds) {
    const clipTimes: number[] = [];
    for (const ch of input.channels) {
      const kept = input.keep.get(`${clipId}|${ch.id}`);
      if (kept !== undefined) {
        out.push({ clipId, channelId: ch.id, at: kept, kept: true });
        clipTimes.push(kept);
      }
    }
    for (const ch of input.channels) {
      if (input.keep.has(`${clipId}|${ch.id}`) || input.skip?.has(`${clipId}|${ch.id}`)) continue;
      const windows = input.attendedWindows ? intersectWindows(ch.windows, input.attendedWindows) : [...ch.windows].sort((a, b) => a.start - b.start);
      let earliest = input.now + input.earliestLeadMinutes * MINUTE;
      for (const t of clipTimes) earliest = Math.max(earliest, t + input.staggerSameClipMinutes * MINUTE);
      earliest = roundUp(earliest);

      let found: number | null = null;
      let day = localOf(earliest, input.timeZone).day;
      const gap = ch.minGapMinutes * MINUTE;
      for (let n = 0; n <= input.horizonDays + 1 && found === null; n++, day = nextDay(day)) {
        if (input.endsOn !== null && dayKey(day) > input.endsOn) break;
        if (perDay(ch.id, day) >= ch.maxPerDay) continue;
        for (const w of windows) {
          const winEnd = utcOf(day, w.end, input.timeZone);
          let t = roundUp(Math.max(utcOf(day, w.start, input.timeZone), earliest));
          while (t < winEnd && t <= horizonEnd) {
            const clash = (taken.get(ch.id) ?? []).map((b) => ({ at: b.at, need: b.mine ? gap : accountGap })).filter((b) => Math.abs(b.at - t) < b.need);
            if (clash.length === 0) break;
            t = roundUp(Math.max(...clash.map((b) => b.at + b.need)));
          }
          if (t < winEnd && t <= horizonEnd && dayKey(localOf(t, input.timeZone).day) === dayKey(day)) {
            found = t;
            break;
          }
        }
      }
      if (found !== null) {
        take(ch.id, found, true);
        clipTimes.push(found);
      }
      out.push({ clipId, channelId: ch.id, at: found, kept: false });
    }
  }
  return out;
}

/** "Wed 26 Nov 19:30" in the zone. */
export function formatLocal(utcMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(utcMs)).replace(',', '');
}
