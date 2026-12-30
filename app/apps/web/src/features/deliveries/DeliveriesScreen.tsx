import { DELIVERY_STATES, type DeliveryState, type DeliverySubmission, type VerificationState } from '@cloudclipp/shared';
import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { BadgeCheck, CircleDashed, ListChecks, ShieldAlert, ShieldOff } from 'lucide-react';
import type { ReactNode } from 'react';
import { ChannelAvatar, channelLabel } from '../../components/ChannelAvatar';
import { CopyButton } from '../../components/CopyButton';
import { ProblemPanel } from '../../components/RouteStates';
import { buttonClass, Chip, EmptyState, GlassPanel, Select, StateChip, ToggleChip, Tooltip } from '../../components/ui';
import { cn } from '../../lib/cn';
import { channelsQuery, deliveriesQuery } from '../../lib/queries';
import { useGuest, useTimeZone } from '../../lib/session';
import { STATE_LOOK, VERIFICATION_LOOK } from '../../lib/states';
import { formatDateTime, zoneAbbrev } from '../../lib/time';
import type { DeliveriesSearch } from '../../lib/search';
import { PageHeader } from '../../components/PageHeader';
import { SUBMISSION_LOOK } from '../submissions/SubmissionsScreen';

/** States offered as filters (approval states are not used in M1). */
export const FILTER_STATES: readonly DeliveryState[] = DELIVERY_STATES.filter((s) => s !== 'awaiting_approval' && s !== 'changes_requested');

const VERIFY_ICON: Record<VerificationState, ReactNode> = {
  pending: <CircleDashed size={16} strokeWidth={1.75} className="text-tone-slate" />,
  verified: <BadgeCheck size={16} strokeWidth={1.75} className="text-tone-emerald" />,
  vanished: <ShieldAlert size={16} strokeWidth={1.75} className="text-tone-rose" />,
  unverifiable: <ShieldOff size={16} strokeWidth={1.75} className="text-tone-gray" />,
};

export function parseStates(v: string | undefined): DeliveryState[] {
  if (!v) return [];
  return v.split(',').filter((s): s is DeliveryState => (DELIVERY_STATES as readonly string[]).includes(s));
}

/** Deliveries list (ui.md §3.5): filterable table with state, channel, due time, caption and verification. */
export function DeliveriesScreen({ search }: { search: DeliveriesSearch }) {
  const tz = useTimeZone();
  // Campaigns and their submissions are not part of the guest demo (ADR 0023).
  const guest = useGuest() !== null;
  const navigate = useNavigate();
  const states = parseStates(search.state);
  const channels = useSuspenseQuery(channelsQuery).data.items;
  const q = useQuery({
    ...deliveriesQuery({ ...(states.length ? { state: states } : {}), ...(search.channelId ? { channelId: search.channelId } : {}) }),
    placeholderData: (prev) => prev,
  });

  const setSearch = (next: DeliveriesSearch) => void navigate({ to: '/deliveries', search: next, replace: true });
  const toggleState = (s: DeliveryState, on: boolean) => {
    const set = new Set(states);
    if (on) set.add(s);
    else set.delete(s);
    const state = [...set].join(',');
    setSearch({ ...(state ? { state } : {}), ...(search.channelId ? { channelId: search.channelId } : {}) });
  };

  const items = (q.data?.items ?? [])
    .filter((d) => (!states.length || states.includes(d.state)) && (!search.channelId || d.channel.id === search.channelId))
    .sort((a, b) => b.dueAt.localeCompare(a.dueAt));

  return (
    <div className="mx-auto max-w-7xl space-y-5">
      <PageHeader eyebrow="Flight log" title="Deliveries" />

      <GlassPanel className="space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="w-64 max-w-full">
            <label htmlFor="dl-channel" className="mb-1.5 block text-xs font-bold text-ink-2">
              Channel
            </label>
            <Select
              id="dl-channel"
              value={search.channelId ?? ''}
              onValueChange={(v) => setSearch({ ...(search.state ? { state: search.state } : {}), ...(v ? { channelId: v } : {}) })}
              placeholder="All channels"
              options={channels.map((c) => ({ value: c.id, label: `${c.displayName}${c.handle ? ` (@${c.handle.replace(/^@/, '')})` : ''}` }))}
            />
          </div>
          {states.length || search.channelId ? (
            <button type="button" onClick={() => setSearch({})} className="cc-focus h-10 rounded-control px-3 text-xs font-bold text-tone-violet hover:bg-white/70">
              Clear filters
            </button>
          ) : null}
        </div>
        <div role="group" aria-label="Filter by state" className="flex flex-wrap gap-1.5">
          {FILTER_STATES.map((s) => (
            <ToggleChip key={s} selected={states.includes(s)} onSelectedChange={(on) => toggleState(s, on)} tone={STATE_LOOK[s].tone}>
              {STATE_LOOK[s].label}
            </ToggleChip>
          ))}
        </div>
      </GlassPanel>

      <GlassPanel pad="none" className="overflow-hidden">
        {q.isError ? (
          <div className="p-4">
            <ProblemPanel compact error={q.error} onRetry={() => void q.refetch()} />
          </div>
        ) : items.length === 0 && !q.isPending ? (
          <EmptyState
            icon={<ListChecks size={22} strokeWidth={1.75} />}
            title={states.length || search.channelId ? 'No deliveries match these filters' : 'No deliveries yet'}
            action={
              <Link to="/compose" className={buttonClass({ variant: 'primary' })}>
                Launch a post
              </Link>
            }
          >
            Each post becomes one delivery per channel, with its own state and timeline.
          </EmptyState>
        ) : (
          <div className="cc-scroll overflow-x-auto">
            <table className={cn('w-full text-left text-sm', guest ? 'min-w-[44rem]' : 'min-w-[62rem]')}>
              <caption className="sr-only">Deliveries, newest due time first. Times in {tz}.</caption>
              <thead className="border-b border-hairline bg-white/50 text-[11px] font-bold tracking-wider text-muted-strong uppercase">
                <tr>
                  <th scope="col" className="px-4 py-3">
                    State
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Channel
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Due <span className="font-mono normal-case">({zoneAbbrev(tz)})</span>
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Caption
                  </th>
                  {guest ? null : (
                    <>
                      <th scope="col" className="px-4 py-3">
                        Campaign
                      </th>
                      <th scope="col" className="px-4 py-3">
                        Submission
                      </th>
                    </>
                  )}
                  <th scope="col" className="px-4 py-3 text-center">
                    <span className="sr-only">Verification</span>
                    <BadgeCheck size={14} aria-hidden="true" className="inline" />
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((d) => (
                  <tr key={d.id} className="border-b border-hairline/70 transition-colors last:border-0 hover:bg-white/60">
                    <td className="px-4 py-2.5">
                      <Link to="/deliveries/$id" params={{ id: d.id }} className="cc-focus inline-flex rounded-pill [--cc-focus-radius:999px]" aria-label={`Open delivery: ${STATE_LOOK[d.state].label}, ${channelLabel(d.channel)}, ${formatDateTime(d.dueAt, tz)}`}>
                        <StateChip state={d.state} />
                      </Link>
                    </td>
                    <td className="px-4 py-2.5">
                      <span className="flex items-center gap-2">
                        <ChannelAvatar channel={d.channel} size={24} />
                        <span className="truncate font-semibold text-ink">{channelLabel(d.channel)}</span>
                      </span>
                    </td>
                    <td className="px-4 py-2.5 font-mono text-xs whitespace-nowrap text-ink-2">{formatDateTime(d.dueAt, tz)}</td>
                    <td className="max-w-[24rem] px-4 py-2.5">
                      <Link to="/deliveries/$id" params={{ id: d.id }} className="cc-focus line-clamp-1 rounded-md text-ink-2 hover:text-ink" tabIndex={-1}>
                        {d.captionSnippet || '—'}
                      </Link>
                    </td>
                    {guest ? null : (
                      <>
                        <td className="max-w-[12rem] px-4 py-2.5">
                          {d.campaign ? (
                            <Chip tone={d.campaign.removed ? 'slate' : 'violet'} className="max-w-full" title={d.campaign.removed ? `${d.campaign.name} (removed from your list)` : d.campaign.name}>
                              <span className="truncate">{d.campaign.name}</span>
                            </Chip>
                          ) : (
                            <span className="text-muted-strong" aria-label="No campaign">
                              —
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-2.5">
                          <SubmissionCell submission={d.submission ?? null} />
                        </td>
                      </>
                    )}
                    <td className="px-4 py-2.5 text-center">
                      <Tooltip content={VERIFICATION_LOOK[d.verification].label}>
                        <span tabIndex={0} className="cc-focus inline-flex rounded-md p-0.5" aria-label={VERIFICATION_LOOK[d.verification].label}>
                          {VERIFY_ICON[d.verification]}
                        </span>
                      </Tooltip>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </GlassPanel>
    </div>
  );
}

/**
 * The post's Content Rewards submission (ADR 0013): its state, and once Content Rewards shows it,
 * its submission ID with a button that copies it in one click (owner, 2026-11-26).
 */
function SubmissionCell({ submission }: { submission: DeliverySubmission | null }) {
  if (!submission) {
    return (
      <span className="text-muted-strong" aria-label="Not submitted to Content Rewards">
        —
      </span>
    );
  }
  const look = SUBMISSION_LOOK[submission.state];
  if (submission.siteSubmissionId) {
    return (
      <span className="inline-flex items-center gap-1" title={submission.siteSubmissionId}>
        <code className="font-mono text-xs text-ink-2">{submission.siteSubmissionId.slice(0, 8)}</code>
        <CopyButton value={submission.siteSubmissionId} label="Copy the Content Rewards submission ID" />
      </span>
    );
  }
  return (
    <Chip tone={look.tone} title={submission.message ?? look.label}>
      {look.label}
    </Chip>
  );
}

export { VERIFY_ICON };
