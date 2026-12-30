import type { Notification } from '@cloudclipp/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { AlertTriangle, Bell, BellOff, CheckCircle2, Info, XCircle } from 'lucide-react';
import { api } from '../../lib/api';
import { cn } from '../../lib/cn';
import { notificationsQuery, qk } from '../../lib/queries';
import { useGuest } from '../../lib/session';
import { relative } from '../../lib/time';
import { EmptyState, IconButton, Popover, Skeleton, useToast } from '../../components/ui';
import { ProblemPanel } from '../../components/RouteStates';

const LEVEL_ICON = {
  info: <Info size={16} strokeWidth={1.75} className="text-tone-indigo" />,
  success: <CheckCircle2 size={16} strokeWidth={1.75} className="text-tone-emerald" />,
  warning: <AlertTriangle size={16} strokeWidth={1.75} className="text-tone-amber" />,
  error: <XCircle size={16} strokeWidth={1.75} className="text-tone-rose" />,
} as const;

/** Bell with unread count and a popover list (ui.md §2). */
export function NotificationsBell() {
  const q = useQuery(notificationsQuery);
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const guest = useGuest();
  const unread = q.data?.unreadCount ?? 0;

  const markRead = useMutation({
    mutationFn: (body: { ids: string[] } | { all: true }) => api.markNotificationsRead({ body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.notifications }),
    onError: (err) => toast.problem(err, 'Could not mark as read'),
  });

  const open = (n: Notification, close: () => void) => {
    if (!n.readAt) markRead.mutate({ ids: [n.id] });
    close();
    const s = n.subject;
    if (s?.kind === 'delivery') void navigate({ to: '/deliveries/$id', params: { id: s.id } });
    else if (s?.kind === 'channel' && !guest) void navigate({ to: '/channels' });
    else if (s?.kind === 'piece') void navigate({ to: '/compose', search: { pieceId: s.id } });
    else if (s?.kind === 'campaign') void navigate({ to: '/campaigns/$id', params: { id: s.id } });
  };

  return (
    <Popover
      label="Notifications"
      width="w-[22rem]"
      trigger={(props) => <IconButton {...props} label="Notifications" icon={<Bell size={19} strokeWidth={1.75} />} badge={unread || undefined} variant="glass" />}
    >
      {(close) => (
        <div className="flex max-h-[70vh] flex-col">
          <div className="flex items-center justify-between px-2 pt-1 pb-2">
            <h2 className="text-sm font-extrabold text-ink">Notifications</h2>
            <button
              type="button"
              disabled={unread === 0 || markRead.isPending}
              onClick={() => markRead.mutate({ all: true })}
              className="cc-focus rounded-md px-2 py-1 text-xs font-bold text-tone-violet hover:bg-white disabled:opacity-40"
            >
              Mark all read
            </button>
          </div>
          <div className="cc-scroll -mx-1 min-h-0 flex-1 overflow-y-auto px-1">
            {q.isPending ? (
              <div className="space-y-2 p-2">
                <Skeleton className="h-12" />
                <Skeleton className="h-12" />
              </div>
            ) : q.isError ? (
              <ProblemPanel compact error={q.error} onRetry={() => void q.refetch()} />
            ) : q.data.items.length === 0 ? (
              <EmptyState compact icon={<BellOff size={20} strokeWidth={1.75} />} title="All quiet">
                Alerts about your posts and channels appear here.
              </EmptyState>
            ) : (
              <ul className="space-y-1">
                {q.data.items.map((n) => (
                  <li key={n.id}>
                    <button
                      type="button"
                      onClick={() => open(n, close)}
                      className={cn('cc-focus flex w-full items-start gap-3 rounded-control px-2.5 py-2 text-left hover:bg-white/80', !n.readAt && 'bg-white/60')}
                    >
                      <span className="mt-0.5 shrink-0">{LEVEL_ICON[n.level]}</span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2">
                          <span className="truncate text-sm font-bold text-ink">{n.title}</span>
                          {!n.readAt ? <span className="cc-accent-bg h-2 w-2 shrink-0 rounded-full" aria-label="unread" /> : null}
                        </span>
                        <span className="line-clamp-2 block text-xs text-ink-2">{n.body}</span>
                        <span className="mt-0.5 block font-mono text-[10.5px] text-muted-strong">{relative(n.createdAt)}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </Popover>
  );
}
