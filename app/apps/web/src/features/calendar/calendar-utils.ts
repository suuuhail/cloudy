/**
 * Calendar grid helpers (ui.md §3.4). Days are "yyyy-MM-dd" strings in the workspace time zone;
 * arithmetic happens on plain calendar dates, and instants are converted with lib/time.
 */
import { addDays, addMonths, addWeeks, endOfMonth, format, isValid, parse, startOfMonth, startOfWeek } from 'date-fns';
import { minutesOfDay } from '../../lib/time';

export type CalendarView = 'week' | 'month';

/** Pixels per minute in the week view (48 px per hour). */
export const PX_PER_MIN = 0.8;
export const SNAP_MIN = 15;
/** Visual height of a chip in minutes (chips shorter than this would be unreadable). */
export const CHIP_MIN = 30;

function toDay(d: Date): string {
  return format(d, 'yyyy-MM-dd');
}

export function parseDay(day: string): Date {
  const d = parse(day, 'yyyy-MM-dd', new Date(2000, 0, 1));
  return isValid(d) ? d : new Date();
}

/** The 7 days (Monday first) of the week containing `day`. */
export function weekDays(day: string): string[] {
  const start = startOfWeek(parseDay(day), { weekStartsOn: 1 });
  return Array.from({ length: 7 }, (_, i) => toDay(addDays(start, i)));
}

/** 6 × 7 days covering the month of `day` (Monday first). */
export function monthGrid(day: string): string[] {
  const start = startOfWeek(startOfMonth(parseDay(day)), { weekStartsOn: 1 });
  return Array.from({ length: 42 }, (_, i) => toDay(addDays(start, i)));
}

export function isSameMonth(day: string, anchor: string): boolean {
  return day.slice(0, 7) === anchor.slice(0, 7);
}

/** Next / previous week or month. */
export function shiftAnchor(day: string, view: CalendarView, dir: 1 | -1): string {
  const d = parseDay(day);
  return toDay(view === 'week' ? addWeeks(d, dir) : addMonths(d, dir));
}

/** First day and the day after the last visible day. */
export function visibleRange(day: string, view: CalendarView): { first: string; afterLast: string } {
  const days = view === 'week' ? weekDays(day) : monthGrid(day);
  const last = days[days.length - 1] ?? day;
  return { first: days[0] ?? day, afterLast: toDay(addDays(parseDay(last), 1)) };
}

export function rangeTitle(day: string, view: CalendarView): string {
  if (view === 'month') return format(parseDay(day), 'MMMM yyyy');
  const days = weekDays(day);
  const a = parseDay(days[0] ?? day);
  const b = parseDay(days[6] ?? day);
  return a.getMonth() === b.getMonth() ? `${format(a, 'd')} – ${format(b, 'd MMM yyyy')}` : `${format(a, 'd MMM')} – ${format(b, 'd MMM yyyy')}`;
}

export function dayLabel(day: string): { weekday: string; date: string; month: string } {
  const d = parseDay(day);
  return { weekday: format(d, 'EEE'), date: format(d, 'd'), month: format(d, 'MMM') };
}

export function monthEndDay(day: string): string {
  return toDay(endOfMonth(parseDay(day)));
}

export interface Laid<T> {
  item: T;
  lane: number;
  lanes: number;
  top: number;
}

/**
 * Side-by-side lanes for overlapping chips in one day column. Items are placed in the first lane
 * free at their start; each cluster of overlapping items shares its lane count.
 */
export function layoutLanes<T>(items: readonly T[], startOf: (t: T) => string, tz: string): Laid<T>[] {
  const sorted = items.map((item) => ({ item, start: minutesOfDay(startOf(item), tz) })).sort((a, b) => a.start - b.start);
  const out: Laid<T>[] = [];
  let cluster: Laid<T>[] = [];
  let laneEnds: number[] = [];
  let clusterEnd = -1;
  const flush = () => {
    const lanes = Math.max(1, laneEnds.length);
    for (const l of cluster) l.lanes = lanes;
    out.push(...cluster);
    cluster = [];
    laneEnds = [];
  };
  for (const s of sorted) {
    if (s.start >= clusterEnd) flush();
    let lane = laneEnds.findIndex((end) => end <= s.start);
    if (lane < 0) {
      lane = laneEnds.length;
      laneEnds.push(0);
    }
    laneEnds[lane] = s.start + CHIP_MIN;
    clusterEnd = Math.max(clusterEnd, s.start + CHIP_MIN);
    cluster.push({ item: s.item, lane, lanes: 1, top: s.start * PX_PER_MIN });
  }
  flush();
  return out;
}

/** New minutes-of-day after dragging `deltaY` pixels in the week view, snapped to 15 minutes. */
export function draggedMinutes(originalMinutes: number, deltaY: number): number {
  const raw = originalMinutes + deltaY / PX_PER_MIN;
  const snapped = Math.round(raw / SNAP_MIN) * SNAP_MIN;
  return Math.min(24 * 60 - SNAP_MIN, Math.max(0, snapped));
}
