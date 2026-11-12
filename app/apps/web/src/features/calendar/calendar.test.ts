import type { Attempt, Part, StateChange } from '@cloudclipp/shared';
import { describe, expect, it } from 'vitest';
import { buildTimeline } from '../deliveries/timeline';
import { CHIP_MIN, draggedMinutes, layoutLanes, monthGrid, PX_PER_MIN, rangeTitle, shiftAnchor, visibleRange, weekDays } from './calendar-utils';

describe('calendar grid', () => {
  it('builds Monday-first weeks and 6-week month grids', () => {
    expect(weekDays('2026-11-12')).toEqual(['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15']);
    const grid = monthGrid('2026-11-12');
    expect(grid).toHaveLength(42);
    expect(grid[0]).toBe('2026-10-26');
    expect(visibleRange('2026-11-12', 'week')).toEqual({ first: '2026-11-09', afterLast: '2026-11-16' });
    expect(shiftAnchor('2026-01-31', 'month', 1)).toBe('2026-02-28');
    expect(shiftAnchor('2026-11-12', 'week', -1)).toBe('2026-11-05');
    expect(rangeTitle('2026-11-12', 'month')).toBe('November 2026');
    expect(rangeTitle('2026-11-12', 'week')).toBe('9 – 15 Nov 2026');
  });

  it('snaps drags to 15 minutes and stays inside the day', () => {
    expect(draggedMinutes(9 * 60, 15 * PX_PER_MIN)).toBe(9 * 60 + 15);
    expect(draggedMinutes(9 * 60, 7 * PX_PER_MIN)).toBe(9 * 60);
    expect(draggedMinutes(30, -100 * PX_PER_MIN)).toBe(0);
    expect(draggedMinutes(23 * 60, 300 * PX_PER_MIN)).toBe(24 * 60 - 15);
  });

  it('lays overlapping chips side by side', () => {
    const tz = 'UTC';
    const items = ['2026-11-12T09:00:00Z', '2026-11-12T09:10:00Z', '2026-11-12T12:00:00Z'];
    const laid = layoutLanes(items, (x) => x, tz);
    const at = (iso: string) => laid.find((l) => l.item === iso);
    expect(at(items[0] ?? '')).toMatchObject({ lane: 0, lanes: 2, top: 9 * 60 * PX_PER_MIN });
    expect(at(items[1] ?? '')).toMatchObject({ lane: 1, lanes: 2 });
    expect(at(items[2] ?? '')).toMatchObject({ lane: 0, lanes: 1 });
    expect(CHIP_MIN).toBeGreaterThan(10);
  });
});

describe('delivery timeline', () => {
  it('orders state changes and attempts, state first on ties', () => {
    const t = '2026-11-12T10:00:00.000Z';
    const changes: StateChange[] = [
      { id: 'a0000000-0000-4000-8000-000000000001', fromState: 'ready', toState: 'publishing', reason: null, actor: 'engine', at: t },
      { id: 'a0000000-0000-4000-8000-000000000002', fromState: 'scheduled', toState: 'ready', reason: null, actor: 'engine', at: '2026-11-12T09:55:00.000Z' },
      { id: 'a0000000-0000-4000-8000-000000000003', fromState: 'publishing', toState: 'published', reason: null, actor: 'engine', at: '2026-11-12T10:00:02.000Z' },
    ];
    const attempts: Attempt[] = [
      {
        id: 'b0000000-0000-4000-8000-000000000001',
        partId: 'c0000000-0000-4000-8000-000000000001',
        attemptNo: 1,
        outcome: 'accepted',
        errorKind: null,
        platformCode: null,
        message: null,
        responseExcerpt: null,
        dispatchedAt: t,
        deadlineAt: t,
        resolvedAt: t,
        platformId: 'p1',
        permalink: 'https://example.com/p1',
      },
    ];
    const parts: Part[] = [{ id: 'c0000000-0000-4000-8000-000000000001', seq: 1, kind: 'root', state: 'live', delayAfterPrevSeconds: 0, platformId: 'p1', permalink: null, acceptedAt: t, preparedExpiresAt: null }];
    const tl = buildTimeline(changes, attempts, parts);
    expect(tl.map((e) => e.kind)).toEqual(['state', 'state', 'attempt', 'state']);
    const attempt = tl[2];
    expect(attempt?.kind === 'attempt' && attempt.partSeq).toBe(1);
  });
});
