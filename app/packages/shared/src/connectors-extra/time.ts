/**
 * Calendar-window helpers for daily platform quotas (engine.md §11.2 "daily windows";
 * platforms/youtube.md §4: the upload and unit quotas reset at midnight Pacific Time).
 *
 * Pure (Intl only), so the server (error mapping, quota display) and the web (channel card) agree.
 */

/** IANA zone of YouTube's daily quota reset (platforms/youtube.md §4, VERIFY in the spec). */
export const YOUTUBE_QUOTA_RESET_TZ = 'America/Los_Angeles';

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Wall-clock fields of `date` in `timeZone`. */
function wallClock(date: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = formatterFor(timeZone).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((p) => p.type === type)?.value ?? '0');
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

/** Offset of `timeZone` from UTC at `date`, in milliseconds (local = utc + offset). */
export function zoneOffsetMs(date: Date, timeZone: string): number {
  const w = wallClock(date, timeZone);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  const truncated = Math.floor(date.getTime() / 1000) * 1000;
  return asUtc - truncated;
}

/** The UTC instant at which the wall clock in `timeZone` shows 00:00 on the given local date. */
function localMidnightUtc(year: number, month: number, day: number, timeZone: string): Date {
  const wall = Date.UTC(year, month - 1, day, 0, 0, 0);
  // Two passes settle the offset across a DST change.
  let guess = wall - zoneOffsetMs(new Date(wall), timeZone);
  guess = wall - zoneOffsetMs(new Date(guess), timeZone);
  return new Date(guess);
}

/** Start (00:00 local) of the calendar day containing `now` in `timeZone`. */
export function startOfDayInZone(now: Date, timeZone: string): Date {
  const w = wallClock(now, timeZone);
  return localMidnightUtc(w.year, w.month, w.day, timeZone);
}

/** The next 00:00 in `timeZone` strictly after `now` (when a calendar-day quota resets). */
export function nextMidnightInZone(now: Date, timeZone: string): Date {
  const w = wallClock(now, timeZone);
  // Date.UTC normalises day overflow (e.g. Jan 32 -> Feb 1).
  const next = new Date(Date.UTC(w.year, w.month - 1, w.day + 1));
  return localMidnightUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), timeZone);
}
