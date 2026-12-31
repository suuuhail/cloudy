import type { Channel, DeliverySummary } from '@cloudclipp/shared';
import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Activity, AlertTriangle, ArrowRight, CheckCircle2, Hourglass, PlugZap, RadioTower, Rocket, Satellite, Siren } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import type { ReactNode } from 'react';
import { ChannelAvatar, channelLabel } from '../../components/ChannelAvatar';
import { MediaThumb } from '../../components/MediaThumb';
import { ProblemPanel } from '../../components/RouteStates';
import { buttonClass, Countdown, EmptyState, GlassPanel, PanelTitle, ProgressRing, Skeleton, StateChip } from '../../components/ui';
import { cn } from '../../lib/cn';
import { connectorUi } from '../../lib/connector-ui';
import { riseIn, stagger } from '../../lib/motion';
import { channelsQuery, deliveriesQuery } from '../../lib/queries';
import { useGuest, useTimeZone } from '../../lib/session';
import { healthNeedsReconnect, HEALTH_LOOK, NEEDS_YOU_STATES, UPCOMING_STATES } from '../../lib/states';
import { dayKey, formatDateTime, fromZoneInputs, relative } from '../../lib/time';
import { useNow } from '../../lib/use-now';
import { PageHeader } from '../../components/PageHeader';

const MISSED_WINDOW_MS = 7 * 24 * 3600 * 1000;

function HudTile({ label, icon, value, sub, tone, children }: { label: string; icon: ReactNode; value: ReactNode; sub?: ReactNode; tone?: 'orange'; children?: ReactNode }) {
  return (
    <motion.div variants={riseIn}>
      <GlassPanel className="flex h-full items-center gap-4">
        <span
          className={cn('flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl text-white shadow-lg', tone === 'orange' ? 'bg-tone-orange shadow-orange-500/25' : 'cc-accent-bg shadow-violet-500/25')}
          aria-hidden="true"
        >
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[11px] font-bold tracking-wider text-muted-strong uppercase">{label}</p>
          <p className={cn('cc-tabular truncate text-2xl font-extrabold tracking-tight', tone === 'orange' ? 'text-tone-orange' : 'text-ink')}>{value}</p>
          {sub ? <p className="truncate text-xs text-ink-2">{sub}</p> : null}
        </div>
        {children}
      </GlassPanel>
    </motion.div>
  );
}

function QueueCard({ d, tz }: { d: DeliverySummary; tz: string }) {
  return (
    <motion.li variants={riseIn} layout>
      <Link to="/deliveries/$id" params={{ id: d.id }} className="cc-glass cc-lift cc-focus flex h-full gap-3 rounded-card p-3 [--cc-focus-radius:20px]">
        <MediaThumb key={d.thumbnailAssetId ?? 'none'} assetId={d.thumbnailAssetId} className="h-[4.5rem] w-[4.5rem] shrink-0 rounded-xl" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 items-center gap-2">
            <ChannelAvatar channel={d.channel} size={22} />
            <span className="min-w-0 flex-1 truncate text-xs font-bold text-ink">{channelLabel(d.channel)}</span>
            <Countdown target={d.dueAt} timeZone={tz} prefix="T− " pastLabel="due" className="shrink-0 text-xs font-bold text-ink" />
          </div>
          <p className="line-clamp-2 text-sm leading-snug text-ink-2">{d.captionSnippet || <span className="italic text-muted-strong">No caption</span>}</p>
          <div className="mt-auto flex items-center justify-between gap-2 pt-1">
            <StateChip state={d.state} />
            <span className="truncate font-mono text-[11px] text-muted-strong">{formatDateTime(d.dueAt, tz)}</span>
          </div>
        </div>
      </Link>
    </motion.li>
  );
}

interface Attention {
  key: string;
  title: string;
  detail: string;
  action: ReactNode;
  icon: ReactNode;
}

function attentionFor(d: DeliverySummary, tz: string): Attention {
  const label = d.state === 'blocked' ? 'Fix it' : d.state === 'needs_review' ? 'Resolve' : d.state === 'partially_published' ? 'Resume or skip' : 'Review';
  return {
    key: d.id,
    title: `${channelLabel(d.channel)} · ${formatDateTime(d.dueAt, tz)}`,
    detail: d.stateReason ?? d.captionSnippet,
    icon: <StateChip state={d.state} />,
    action: (
      <Link to="/deliveries/$id" params={{ id: d.id }} className={buttonClass({ size: 'sm', variant: 'soft' })}>
        {label}
      </Link>
    ),
  };
}

function attentionForChannel(c: Channel, guest: boolean): Attention {
  return {
    key: c.id,
    title: `${c.displayName} ${HEALTH_LOOK[c.health].label.toLowerCase()}`,
    detail: c.healthReason ?? 'Reconnect to keep publishing.',
    icon: <ChannelAvatar channel={c} size={26} />,
    action: guest ? null : (
      <Link to="/channels" className={buttonClass({ size: 'sm', variant: 'soft' })}>
        Reconnect
      </Link>
    ),
  };
}

/** Dashboard, "Mission control" (ui.md §3.2). A guest of the demo has no Channels page to go to. */
export function DashboardScreen() {
  const tz = useTimeZone();
  const guest = useGuest() !== null;
  const now = useNow(30_000);
  const channels = useSuspenseQuery(channelsQuery).data.items;
  const today = dayKey(now, tz);
  const startOfToday = fromZoneInputs(today, '00:00', tz)?.toISOString();

  const upcoming = useQuery(deliveriesQuery({ state: [...UPCOMING_STATES], limit: 200 }));
  const needs = useQuery(deliveriesQuery({ state: [...NEEDS_YOU_STATES], limit: 200 }));
  const live = useQuery({ ...deliveriesQuery({ state: ['published'], ...(startOfToday ? { from: startOfToday } : {}), limit: 500 }), enabled: Boolean(startOfToday) });

  // Filter by state here too, so the panels stay right whatever the server returns.
  const queue = (upcoming.data?.items ?? [])
    .filter((d) => UPCOMING_STATES.includes(d.state))
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt))
    .slice(0, 10);
  const next = queue.find((d) => new Date(d.dueAt).getTime() >= now && d.state !== 'blocked' && d.state !== 'paused');
  const liveToday = (live.data?.items ?? []).filter((d) => d.state === 'published' && d.publishedAt && dayKey(d.publishedAt, tz) === today).length;
  const needItems = (needs.data?.items ?? [])
    .filter((d) => NEEDS_YOU_STATES.includes(d.state) && (d.state !== 'missed' || now - new Date(d.dueAt).getTime() < MISSED_WINDOW_MS))
    .sort((a, b) => b.dueAt.localeCompare(a.dueAt));
  const sickChannels = channels.filter((c) => healthNeedsReconnect(c.health) || c.health === 'expiring');
  const healthy = channels.filter((c) => c.health === 'healthy').length;
  const needCount = needItems.length + channels.filter((c) => healthNeedsReconnect(c.health)).length;
  const attention: Attention[] = [...sickChannels.map((c) => attentionForChannel(c, guest)), ...needItems.map((d) => attentionFor(d, tz))];

  return (
    <div className="mx-auto max-w-7xl space-y-6">
      <PageHeader
        eyebrow="Mission control"
        title="Launch deck"
        actions={
          <Link to="/compose" className={buttonClass({ variant: 'primary' })}>
            <Rocket size={16} aria-hidden="true" /> Launch post
          </Link>
        }
      />

      <motion.div variants={stagger} initial="hidden" animate="show" className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <HudTile
          label="Up next"
          icon={<Hourglass size={22} strokeWidth={1.75} />}
          value={upcoming.isPending ? <Skeleton className="mt-1 h-7 w-24" /> : next ? <Countdown target={next.dueAt} timeZone={tz} pastLabel="now" /> : '—'}
          sub={next ? `${channelLabel(next.channel)} · ${formatDateTime(next.dueAt, tz)}` : 'Nothing scheduled'}
        />
        <HudTile label="Live today" icon={<Rocket size={22} strokeWidth={1.75} />} value={live.isPending ? <Skeleton className="mt-1 h-7 w-12" /> : liveToday} sub="posts published today" />
        <HudTile
          label="Needs you"
          icon={<Siren size={22} strokeWidth={1.75} />}
          value={needs.isPending ? <Skeleton className="mt-1 h-7 w-12" /> : needCount}
          sub={needCount > 0 ? 'blocked, review, missed or partial' : 'all clear'}
          {...(needCount > 0 ? { tone: 'orange' as const } : {})}
        />
        <HudTile label="Channels healthy" icon={<Satellite size={22} strokeWidth={1.75} />} value={`${healthy}/${channels.length}`} sub={channels.length ? 'connected channels' : 'no channels yet'}>
          <ProgressRing value={channels.length ? healthy / channels.length : 0} size={48} stroke={5} label={`${healthy} of ${channels.length} channels healthy`} />
        </HudTile>
      </motion.div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
        <GlassPanel as="section" aria-labelledby="queue-title">
          <PanelTitle
            icon={<Rocket size={16} strokeWidth={2} className="text-tone-violet" aria-hidden="true" />}
            action={
              <Link to="/calendar" className="cc-focus inline-flex items-center gap-1 rounded-md text-xs font-bold text-tone-violet hover:underline">
                Calendar <ArrowRight size={13} />
              </Link>
            }
          >
            <span id="queue-title">Launch queue</span>
          </PanelTitle>
          {upcoming.isPending ? (
            <div className="grid grid-cols-1 gap-3 2xl:grid-cols-2">
              {Array.from({ length: 4 }, (_, i) => (
                <Skeleton key={i} rounded="card" className="h-24" />
              ))}
            </div>
          ) : upcoming.isError ? (
            <ProblemPanel compact error={upcoming.error} onRetry={() => void upcoming.refetch()} />
          ) : queue.length === 0 ? (
            <EmptyState
              icon={<Rocket size={22} strokeWidth={1.75} />}
              title="The launch queue is empty"
              action={
                <Link to="/compose" className={buttonClass({ variant: 'primary' })}>
                  Launch a post
                </Link>
              }
            >
              Write once, pick your channels and schedule it. Upcoming posts line up here.
            </EmptyState>
          ) : (
            <motion.ul variants={stagger} initial="hidden" animate="show" className="grid grid-cols-1 gap-3 2xl:grid-cols-2">
              <AnimatePresence initial={false}>
                {queue.map((d) => (
                  <QueueCard key={d.id} d={d} tz={tz} />
                ))}
              </AnimatePresence>
            </motion.ul>
          )}
        </GlassPanel>

        <GlassPanel as="section" aria-labelledby="attention-title">
          <PanelTitle icon={<AlertTriangle size={16} strokeWidth={2} className="text-tone-orange" aria-hidden="true" />}>
            <span id="attention-title">Needs attention</span>
          </PanelTitle>
          {needs.isError ? (
            <ProblemPanel compact error={needs.error} onRetry={() => void needs.refetch()} />
          ) : needs.isPending ? (
            <div className="space-y-2">
              <Skeleton className="h-14" />
              <Skeleton className="h-14" />
            </div>
          ) : attention.length === 0 ? (
            <EmptyState compact icon={<CheckCircle2 size={20} strokeWidth={1.75} />} title="All systems go">
              Nothing is blocked or waiting for you.
            </EmptyState>
          ) : (
            <ul className="space-y-2">
              {attention.slice(0, 12).map((a) => (
                <li key={a.key} className="flex items-center gap-3 rounded-control border border-white/70 bg-white/60 p-2.5">
                  <span className="shrink-0">{a.icon}</span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-bold text-ink">{a.title}</p>
                    <p className="line-clamp-2 text-xs text-ink-2">{a.detail}</p>
                  </div>
                  <span className="shrink-0">{a.action}</span>
                </li>
              ))}
            </ul>
          )}
        </GlassPanel>
      </div>

      <GlassPanel as="section" aria-labelledby="health-title">
        <PanelTitle
          icon={<Activity size={16} strokeWidth={2} className="text-tone-emerald" aria-hidden="true" />}
          action={
            guest ? null : (
              <Link to="/channels" className="cc-focus inline-flex items-center gap-1 rounded-md text-xs font-bold text-tone-violet hover:underline">
                Channels <ArrowRight size={13} />
              </Link>
            )
          }
        >
          <span id="health-title">Channel health</span>
        </PanelTitle>
        {channels.length === 0 ? (
          <EmptyState
            compact
            icon={<PlugZap size={20} strokeWidth={1.75} />}
            title="No channels connected"
            action={
              <Link to="/channels" className={buttonClass({ variant: 'primary', size: 'sm' })}>
                Connect a channel
              </Link>
            }
          >
            Start with a Sandbox channel to watch a post launch end to end.
          </EmptyState>
        ) : (
          <ul className="cc-scroll -mx-1 flex gap-3 overflow-x-auto px-1 pb-1">
            {channels.map((c) => (
              <li key={c.id} className="flex min-w-[15rem] items-center gap-3 rounded-control border border-white/70 bg-white/60 p-3">
                <ChannelAvatar channel={c} size={36} health={c.health} decorative={false} />
                <div className="min-w-0">
                  <p className="truncate text-sm font-bold text-ink">{c.displayName}</p>
                  <p className="truncate text-xs text-ink-2">
                    {c.tokenExpiresAt ? `Token expires ${relative(c.tokenExpiresAt, now)}` : HEALTH_LOOK[c.health].label}
                  </p>
                  <p className="cc-tabular truncate text-xs text-muted-strong">
                    {c.quota ? `${Math.max(0, c.quota.total - c.quota.used)} ${connectorUi(c.connectorId).quotaNoun}` : 'Quota unknown'}
                  </p>
                </div>
              </li>
            ))}
            {guest ? null : (
              <li className="flex shrink-0 items-center">
                <Link to="/channels" className={buttonClass({ variant: 'ghost', size: 'sm' })} aria-label="Manage channels">
                  <RadioTower size={15} strokeWidth={1.75} aria-hidden="true" /> Manage
                </Link>
              </li>
            )}
          </ul>
        )}
      </GlassPanel>
    </div>
  );
}
