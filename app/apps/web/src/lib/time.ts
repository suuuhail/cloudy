/**
 * Time helpers (ui.md §4: date-fns + date-fns-tz). Instants travel as UTC ISO strings; everything the
 * owner sees or types is in the workspace time zone, labelled with the zone.
 *
 * "Wall" dates are JS Dates whose *local* fields equal the zone's wall-clock time (toZonedTime). Do
 * calendar arithmetic on wall dates, then convert back with fromWall().
 */
import { addMinutes, differenceInCalendarDays, format, formatDistanceStrict, isValid, parse } from 'date-fns';
import { formatInTimeZone, fromZonedTime, toZonedTime } from 'date-fns-tz';

export type Instant = Date | string | number;

function toDate(v: Instant): Date {
  return v instanceof Date ? v : new Date(v);
}

/** Wall-clock view of an instant in `tz`. */
export function toWall(instant: Instant, tz: string): Date {
  return toZonedTime(toDate(instant), tz);
}

/** UTC instant of a wall-clock date in `tz`. */
export function fromWall(wall: Date, tz: string): Date {
  return fromZonedTime(wall, tz);
}

export function formatInZone(instant: Instant, tz: string, pattern: string): string {
  const d = toDate(instant);
  if (!isValid(d)) return '—';
  return formatInTimeZone(d, tz, pattern);
}

/** "Tue 12 Nov, 14:30" in the zone. */
export function formatDateTime(instant: Instant, tz: string): string {
  return formatInZone(instant, tz, 'EEE d MMM, HH:mm');
}

/** "14:30" in the zone. */
export function formatTime(instant: Instant, tz: string): string {
  return formatInZone(instant, tz, 'HH:mm');
}

/** Machine-precise timestamp for timelines: "2026-11-12 14:30:05". */
export function formatStamp(instant: Instant, tz: string): string {
  return formatInZone(instant, tz, 'yyyy-MM-dd HH:mm:ss');
}

/** Short zone label, e.g. "GMT" / "CET" (falls back to the IANA name). */
export function zoneAbbrev(tz: string, at: Instant = Date.now()): string {
  try {
    return formatInTimeZone(toDate(at), tz, 'zzz');
  } catch {
    return tz;
  }
}

/** yyyy-MM-dd and HH:mm strings for an instant in the zone (for date/time inputs). */
export function toZoneInputs(instant: Instant, tz: string): { date: string; time: string } {
  return { date: formatInZone(instant, tz, 'yyyy-MM-dd'), time: formatInZone(instant, tz, 'HH:mm') };
}

/** Parses date + time inputs typed in the zone into a UTC instant, or null when invalid. */
export function fromZoneInputs(date: string, time: string, tz: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return null;
  const wall = parse(`${date} ${time}`, 'yyyy-MM-dd HH:mm', new Date(0));
  if (!isValid(wall)) return null;
  const utc = fromZonedTime(wall, tz);
  return isValid(utc) ? utc : null;
}

/** Day key (yyyy-MM-dd) of an instant in the zone. */
export function dayKey(instant: Instant, tz: string): string {
  return formatInZone(instant, tz, 'yyyy-MM-dd');
}

/** Minutes since local midnight of an instant in the zone. */
export function minutesOfDay(instant: Instant, tz: string): number {
  const w = toWall(instant, tz);
  return w.getHours() * 60 + w.getMinutes();
}

/**
 * Moves an instant to another day (yyyy-MM-dd in the zone) keeping its wall-clock time of day
 * (ui.md §3.4, month view drag).
 */
export function moveToDayKeepingTime(instant: Instant, targetDay: string, tz: string): Date | null {
  return fromZoneInputs(targetDay, formatInZone(instant, tz, 'HH:mm'), tz);
}

/** Sets the wall-clock minutes-of-day on a given day in the zone, snapped to `snap` minutes. */
export function atDayMinutes(day: string, minutes: number, tz: string, snap = 15): Date | null {
  const clamped = Math.min(24 * 60 - snap, Math.max(0, Math.round(minutes / snap) * snap));
  const wall = parse(day, 'yyyy-MM-dd', new Date(0));
  if (!isValid(wall)) return null;
  return fromZonedTime(addMinutes(wall, clamped), tz);
}

/** Countdown parts for a target instant. */
export function countdownParts(target: Instant, now: number = Date.now()): { past: boolean; days: number; hours: number; minutes: number; seconds: number; totalMs: number } {
  const totalMs = toDate(target).getTime() - now;
  const abs = Math.abs(totalMs);
  const s = Math.floor(abs / 1000);
  return {
    past: totalMs < 0,
    days: Math.floor(s / 86400),
    hours: Math.floor((s % 86400) / 3600),
    minutes: Math.floor((s % 3600) / 60),
    seconds: s % 60,
    totalMs,
  };
}

/** "2d 4h", "3h 12m", "4m 05s", "12s". */
export function formatCountdown(target: Instant, now: number = Date.now()): string {
  const p = countdownParts(target, now);
  let core: string;
  if (p.days > 0) core = `${p.days}d ${p.hours}h`;
  else if (p.hours > 0) core = `${p.hours}h ${String(p.minutes).padStart(2, '0')}m`;
  else if (p.minutes > 0) core = `${p.minutes}m ${String(p.seconds).padStart(2, '0')}s`;
  else core = `${p.seconds}s`;
  return p.past ? `${core} ago` : core;
}

/** "in 3 days" / "5 minutes ago". */
export function relative(target: Instant, now: number = Date.now()): string {
  const d = toDate(target);
  if (!isValid(d)) return '—';
  const s = formatDistanceStrict(d, now);
  return d.getTime() >= now ? `in ${s}` : `${s} ago`;
}

/** Whole days until an instant (negative when past). */
export function daysUntil(target: Instant, now: number = Date.now()): number {
  return differenceInCalendarDays(toDate(target), now);
}

/** Every IANA zone the browser knows (for the workspace settings select). */
export function listTimeZones(): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  try {
    const zones = intl.supportedValuesOf?.('timeZone') ?? [];
    return zones.includes('UTC') ? zones : ['UTC', ...zones];
  } catch {
    return ['UTC'];
  }
}

export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export { format };
