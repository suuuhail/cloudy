import { GUEST_MESSAGES, type DeliverySummary } from '@cloudclipp/shared';
import { DndContext, PointerSensor, TouchSensor, useDraggable, useDroppable, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { CalendarDays, CalendarRange, ChevronLeft, ChevronRight, Filter, Globe } from 'lucide-react';
import { createContext, useContext, useEffect, useMemo, useRef, type CSSProperties, type ReactNode } from 'react';
import { ChannelAvatar, channelLabel } from '../../components/ChannelAvatar';
import { ProblemPanel } from '../../components/RouteStates';
import { Button, GlassPanel, IconButton, Popover, Segmented, Select, StateDot, ToggleChip, useToast } from '../../components/ui';
import { cn } from '../../lib/cn';
import { useDeliveryAction } from '../../lib/delivery-actions';
import { channelsQuery, deliveriesQuery } from '../../lib/queries';
import type { CalendarSearch } from '../../lib/search';
import { useGuest, useTimeZone } from '../../lib/session';
import { STATE_LOOK, toneColor } from '../../lib/states';
import { atDayMinutes, dayKey, formatTime, fromZoneInputs, minutesOfDay, moveToDayKeepingTime, zoneAbbrev } from '../../lib/time';
import { useNow } from '../../lib/use-now';
import { FILTER_STATES, parseStates } from '../deliveries/DeliveriesScreen';
import { dayLabel, draggedMinutes, isSameMonth, layoutLanes, monthGrid, PX_PER_MIN, rangeTitle, shiftAnchor, visibleRange, weekDays, type CalendarView } from './calendar-utils';
import { PageHeader } from '../../components/PageHeader';

const DRAG_HINT_ID = 'calendar-drag-hint';

/** When the last drag ended: the browser fires a click on the chip's link right after a drop. */
const DragEndedAt = createContext<{ current: number }>({ current: 0 });

function canDrag(d: DeliverySummary): boolean {
  return d.allowedActions.includes('reschedule');
}

/** A delivery chip: channel avatar, time, state colour. Draggable when the state allows a reschedule. */
function DeliveryChip({ d, tz, compact, style, className }: { d: DeliverySummary; tz: string; compact?: boolean; style?: CSSProperties; className?: string }) {
  const draggable = canDrag(d);
  const { setNodeRef, listeners, transform, isDragging } = useDraggable({ id: d.id, data: { delivery: d }, disabled: !draggable });
  const dragEndedAt = useContext(DragEndedAt);
  const color = toneColor(STATE_LOOK[d.state].tone);
  return (
    <div
      ref={setNodeRef}
      {...(draggable ? listeners : {})}
      style={{
        ...style,
        ...(transform ? { transform: `translate3d(${transform.x}px, ${transform.y}px, 0)` } : {}),
        borderLeftColor: color,
        backgroundColor: `color-mix(in srgb, ${color} 9%, white)`,
      }}
      className={cn(
        // No position class here: the week view positions chips absolutely through `className`.
        // No overflow clipping either, so the link's focus ring stays visible.
        'group rounded-lg border border-l-[3px] border-white/80 shadow-sm',
        draggable ? 'cursor-grab touch-none active:cursor-grabbing' : 'cursor-default',
        isDragging && 'z-30 opacity-90 shadow-lift',
        className,
      )}
    >
      <Link
        to="/deliveries/$id"
        params={{ id: d.id }}
        aria-describedby={draggable ? DRAG_HINT_ID : undefined}
        aria-label={`${formatTime(d.dueAt, tz)} ${channelLabel(d.channel)}, ${STATE_LOOK[d.state].label}`}
        onClick={(e) => {
          if (isDragging || Date.now() - dragEndedAt.current < 300) e.preventDefault();
        }}
        className={cn('cc-focus flex h-full min-w-0 items-center gap-1.5 [--cc-focus-radius:8px]', compact ? 'px-1.5 py-0.5' : 'px-2 py-1')}
      >
        <ChannelAvatar channel={d.channel} size={compact ? 16 : 20} />
        <span className="cc-tabular shrink-0 font-mono text-[11px] font-semibold text-ink">{formatTime(d.dueAt, tz)}</span>
        {!compact ? <span className="min-w-0 truncate text-[11px] text-ink-2">{d.captionSnippet || channelLabel(d.channel)}</span> : null}
        <StateDot state={d.state} className="ml-auto" />
      </Link>
    </div>
  );
}

function DayColumn({ day, children, today }: { day: string; children: ReactNode; today: boolean }) {
  const { setNodeRef, isOver } = useDroppable({ id: day });
  return (
    <div ref={setNodeRef} className={cn('relative border-l border-hairline', today && 'bg-violet-50/40', isOver && 'bg-cyan-50/60')} style={{ height: 24 * 60 * PX_PER_MIN }}>
      {children}
    </div>
  );
}

function WeekView({ days, items, tz, todayKey, now }: { days: string[]; items: DeliverySummary[]; tz: string; todayKey: string; now: number }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Start at 07:00 (or an hour before now when today is visible).
    const el = scrollRef.current;
    if (!el) return;
    const minutes = days.includes(todayKey) ? Math.max(0, minutesOfDay(now, tz) - 60) : 7 * 60;
    el.scrollTop = minutes * PX_PER_MIN;
    // only on mount / week change
  }, [days.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  const byDay = useMemo(() => {
    const m = new Map<string, DeliverySummary[]>();
    for (const d of items) {
      const k = dayKey(d.dueAt, tz);
      m.set(k, [...(m.get(k) ?? []), d]);
    }
    return m;
  }, [items, tz]);
  const nowTop = minutesOfDay(now, tz) * PX_PER_MIN;

  return (
    <div className="overflow-hidden rounded-card border border-white/70 bg-white/60">
      <div className="grid grid-cols-[3.5rem_repeat(7,minmax(7rem,1fr))] border-b border-hairline bg-white/70">
        <div />
        {days.map((day) => {
          const l = dayLabel(day);
          const isToday = day === todayKey;
          return (
            <div key={day} className="border-l border-hairline px-2 py-2 text-center">
              <p className="text-[11px] font-bold tracking-wider text-muted-strong uppercase">{l.weekday}</p>
              <p className={cn('mx-auto mt-0.5 flex h-7 w-7 items-center justify-center rounded-full text-sm font-extrabold', isToday ? 'cc-accent-bg text-white' : 'text-ink')}>{l.date}</p>
            </div>
          );
        })}
      </div>
      <div ref={scrollRef} className="cc-scroll max-h-[68vh] overflow-auto">
        <div className="grid min-w-[52rem] grid-cols-[3.5rem_repeat(7,minmax(7rem,1fr))]">
          <div className="relative" style={{ height: 24 * 60 * PX_PER_MIN }} aria-hidden="true">
            {Array.from({ length: 24 }, (_, h) => (
              <span key={h} className="absolute right-2 -translate-y-1/2 font-mono text-[10px] text-muted-strong" style={{ top: h * 60 * PX_PER_MIN }}>
                {h === 0 ? '' : `${String(h).padStart(2, '0')}:00`}
              </span>
            ))}
          </div>
          {days.map((day) => (
            <DayColumn key={day} day={day} today={day === todayKey}>
              {Array.from({ length: 24 }, (_, h) => (
                <span key={h} className="pointer-events-none absolute inset-x-0 border-t border-hairline/70" style={{ top: h * 60 * PX_PER_MIN }} aria-hidden="true" />
              ))}
              {day === todayKey ? (
                <span className="pointer-events-none absolute inset-x-0 z-20 flex items-center" style={{ top: nowTop }} aria-hidden="true">
                  <span className="cc-accent-bg -ml-1 h-2.5 w-2.5 rounded-full" />
                  <span className="cc-accent-bg h-0.5 flex-1" />
                </span>
              ) : null}
              {layoutLanes(byDay.get(day) ?? [], (d) => d.dueAt, tz).map(({ item, lane, lanes, top }) => (
                <DeliveryChip
                  key={item.id}
                  d={item}
                  tz={tz}
                  compact={lanes > 1}
                  className="absolute z-10"
                  style={{ top, height: 26, left: `calc(${(lane / lanes) * 100}% + 2px)`, width: `calc(${100 / lanes}% - 4px)` }}
                />
              ))}
            </DayColumn>
          ))}
        </div>
      </div>
    </div>
  );
}

function MonthCell({ day, anchor, items, tz, todayKey, onMore }: { day: string; anchor: string; items: DeliverySummary[]; tz: string; todayKey: string; onMore: () => void }) {
  const { setNodeRef, isOver } = useDroppable({ id: day });
  const shown = items.slice(0, 3);
  const extra = items.length - shown.length;
  const l = dayLabel(day);
  return (
    <div ref={setNodeRef} className={cn('flex min-h-16 min-w-0 flex-col gap-1 border-t border-l border-hairline p-1 md:min-h-28 md:p-1.5', !isSameMonth(day, anchor) && 'bg-slate-50/50', isOver && 'bg-cyan-50/70')}>
      <span className={cn('flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold', day === todayKey ? 'cc-accent-bg text-white' : isSameMonth(day, anchor) ? 'text-ink' : 'text-muted-strong')}>
        {l.date}
        <span className="sr-only">
          {' '}
          {l.month}, {items.length} posts
        </span>
      </span>
      {/* Phones: state dots and a count that opens the week. Wider screens: draggable chips. */}
      {items.length ? (
        <button type="button" onClick={onMore} className="cc-focus flex flex-wrap items-center gap-0.5 rounded-md p-0.5 text-left md:hidden" aria-label={`${items.length} posts on ${l.date} ${l.month}: open the week`}>
          {items.slice(0, 4).map((d) => (
            <StateDot key={d.id} state={d.state} />
          ))}
          {items.length > 4 ? <span className="text-[10px] font-bold text-tone-violet">+{items.length - 4}</span> : null}
        </button>
      ) : null}
      <div className="hidden flex-col gap-1 md:flex">
        {shown.map((d) => (
          <DeliveryChip key={d.id} d={d} tz={tz} compact className="h-6" />
        ))}
        {extra > 0 ? (
          <button type="button" onClick={onMore} className="cc-focus rounded-md px-1.5 text-left text-[11px] font-bold text-tone-violet hover:bg-white/70">
            +{extra} more
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** Calendar (ui.md §3.4): week (15-minute snap) and month views, drag to reschedule, now line, filters. */
export function CalendarScreen({ search }: { search: CalendarSearch }) {
  const tz = useTimeZone();
  const guest = useGuest();
  const navigate = useNavigate();
  const toast = useToast();
  const now = useNow(30_000);
  const channels = useSuspenseQuery(channelsQuery).data.items;
  const view: CalendarView = search.view ?? 'week';
  const todayKey = dayKey(now, tz);
  const anchor = search.date ?? todayKey;
  const states = parseStates(search.state);
  const { first, afterLast } = visibleRange(anchor, view);
  const from = fromZoneInputs(first, '00:00', tz)?.toISOString();
  const to = fromZoneInputs(afterLast, '00:00', tz)?.toISOString();

  const q = useQuery({
    ...deliveriesQuery({ ...(from ? { from } : {}), ...(to ? { to } : {}), ...(search.channelId ? { channelId: search.channelId } : {}), ...(states.length ? { state: states } : {}), limit: 1000 }),
    placeholderData: (prev) => prev,
  });
  const items = useMemo(
    () =>
      (q.data?.items ?? []).filter(
        (d) => (!from || Date.parse(d.dueAt) >= Date.parse(from)) && (!to || Date.parse(d.dueAt) < Date.parse(to)) && (!search.channelId || d.channel.id === search.channelId) && (!states.length || states.includes(d.state)),
      ),
    [q.data, from, to, search.channelId, search.state], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const reschedule = useDeliveryAction();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }), useSensor(TouchSensor, { activationConstraint: { delay: 220, tolerance: 6 } }));

  const go = (next: Partial<CalendarSearch>) => {
    const merged: CalendarSearch = { ...search, ...next };
    const clean: CalendarSearch = {};
    if (merged.view && merged.view !== 'week') clean.view = merged.view;
    if (merged.date && merged.date !== todayKey) clean.date = merged.date;
    if (merged.channelId) clean.channelId = merged.channelId;
    if (merged.state) clean.state = merged.state;
    void navigate({ to: '/calendar', search: clean, replace: true });
  };

  const dragEndedAt = useRef(0);
  const onDragEnd = (e: DragEndEvent) => {
    dragEndedAt.current = Date.now();
    const d = (e.active.data.current as { delivery?: DeliverySummary } | undefined)?.delivery;
    const day = e.over ? String(e.over.id) : null;
    if (!d || !day) return;
    const at = view === 'week' ? atDayMinutes(day, draggedMinutes(minutesOfDay(d.dueAt, tz), e.delta.y), tz) : moveToDayKeepingTime(d.dueAt, day, tz);
    if (!at || Math.abs(at.getTime() - new Date(d.dueAt).getTime()) < 60_000) return;
    if (at.getTime() < Date.now()) {
      toast.error('That time has passed', 'Drop it on a future time, or open the post and choose Publish now.');
      return;
    }
    if (guest && at.getTime() >= guest.endsAt) {
      toast.error(GUEST_MESSAGES.timeLimit);
      return;
    }
    reschedule.mutate({ id: d.id, body: { action: 'reschedule', at: at.toISOString() } });
  };

  const byDay = useMemo(() => {
    const m = new Map<string, DeliverySummary[]>();
    for (const d of items.slice().sort((a, b) => a.dueAt.localeCompare(b.dueAt))) {
      const k = dayKey(d.dueAt, tz);
      m.set(k, [...(m.get(k) ?? []), d]);
    }
    return m;
  }, [items, tz]);

  return (
    <div className="mx-auto max-w-[96rem] space-y-4">
      <PageHeader
        eyebrow="Flight plan"
        title="Calendar"
        actions={
        <Segmented
          label="Calendar view"
          value={view}
          onValueChange={(v) => go({ view: v })}
          options={[
            { value: 'week', label: 'Week', icon: <CalendarRange size={14} aria-hidden="true" /> },
            { value: 'month', label: 'Month', icon: <CalendarDays size={14} aria-hidden="true" /> },
          ]}
        />
        }
      />

      <GlassPanel pad="sm" className="flex flex-wrap items-center gap-2 px-3">
        <IconButton label={view === 'week' ? 'Previous week' : 'Previous month'} icon={<ChevronLeft size={18} />} onClick={() => go({ date: shiftAnchor(anchor, view, -1) })} />
        <Button size="sm" variant="soft" onClick={() => go({ date: todayKey })}>
          Today
        </Button>
        <IconButton label={view === 'week' ? 'Next week' : 'Next month'} icon={<ChevronRight size={18} />} onClick={() => go({ date: shiftAnchor(anchor, view, 1) })} />
        <h2 className="ml-1 text-lg font-extrabold text-ink" aria-live="polite">
          {rangeTitle(anchor, view)}
        </h2>
        <span className="inline-flex items-center gap-1 rounded-pill bg-white/70 px-2.5 py-1 text-xs font-semibold text-ink-2">
          <Globe size={12} aria-hidden="true" /> {tz} <span className="font-mono text-muted-strong">{zoneAbbrev(tz)}</span>
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Select
            aria-label="Filter by channel"
            value={search.channelId ?? ''}
            onValueChange={(v) => go({ channelId: v || undefined })}
            placeholder="All channels"
            options={channels.map((c) => ({ value: c.id, label: c.displayName }))}
            className="h-9 w-48"
          />
          <Popover
            label="Filter by state"
            width="w-80"
            trigger={(props) => (
              <Button {...props} size="sm" variant={states.length ? 'primary' : 'soft'} icon={<Filter size={14} />}>
                States{states.length ? ` (${states.length})` : ''}
              </Button>
            )}
          >
            <div className="flex flex-wrap gap-1.5 p-1.5" role="group" aria-label="States">
              {FILTER_STATES.map((s) => (
                <ToggleChip
                  key={s}
                  tone={STATE_LOOK[s].tone}
                  selected={states.includes(s)}
                  onSelectedChange={(on) => {
                    const next = on ? [...states, s] : states.filter((x) => x !== s);
                    go({ state: next.length ? next.join(',') : undefined });
                  }}
                >
                  {STATE_LOOK[s].label}
                </ToggleChip>
              ))}
            </div>
          </Popover>
        </div>
      </GlassPanel>

      <p id={DRAG_HINT_ID} className="sr-only">
        Drag with a mouse or touch to reschedule. With a keyboard, open the post and use Reschedule.
      </p>

      {q.isError ? (
        <GlassPanel>
          <ProblemPanel compact error={q.error} onRetry={() => void q.refetch()} />
        </GlassPanel>
      ) : null}

      <DragEndedAt.Provider value={dragEndedAt}>
      <DndContext sensors={sensors} onDragEnd={onDragEnd} onDragCancel={() => (dragEndedAt.current = Date.now())}>
        {view === 'week' ? (
          <WeekView days={weekDays(anchor)} items={items} tz={tz} todayKey={todayKey} now={now} />
        ) : (
          <div className="overflow-hidden rounded-card border border-white/70 bg-white/60">
            <div>
              <div className="grid grid-cols-7 bg-white/70">
                {weekDays(anchor).map((d) => (
                  <p key={d} className="px-2 py-2 text-center text-[11px] font-bold tracking-wider text-muted-strong uppercase">
                    {dayLabel(d).weekday}
                  </p>
                ))}
              </div>
              <div className="grid grid-cols-7 border-r border-b border-hairline">
                {monthGrid(anchor).map((day) => (
                  <MonthCell key={day} day={day} anchor={anchor} items={byDay.get(day) ?? []} tz={tz} todayKey={todayKey} onMore={() => go({ view: 'week', date: day })} />
                ))}
              </div>
            </div>
          </div>
        )}
      </DndContext>
      </DragEndedAt.Provider>
      <GlassPanel pad="sm" className="px-4">
        <p className="text-xs text-ink-2">
          <span className="font-semibold text-ink">Tip:</span> drag a post to move it. {view === 'week' ? 'It snaps to 15 minutes.' : 'It keeps its time of day.'} Posts that are publishing or finished stay put.
        </p>
      </GlassPanel>
    </div>
  );
}
