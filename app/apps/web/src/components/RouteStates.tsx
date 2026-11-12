import { useQueryErrorResetBoundary } from '@tanstack/react-query';
import { Link, useRouter, type ErrorComponentProps } from '@tanstack/react-router';
import { AlertTriangle, Compass, RefreshCw, Wrench } from 'lucide-react';
import { useEffect } from 'react';
import { ApiError } from '../lib/api';
import { buttonClass, Button, EmptyState, GlassPanel, Skeleton, problemText } from './ui';

/** Route-level loading state (ui.md §4). */
export function RoutePending() {
  return (
    <div className="space-y-4 py-2" role="status" aria-label="Loading">
      <Skeleton className="h-8 w-56" />
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => (
          <Skeleton key={i} rounded="card" className="h-28" />
        ))}
      </div>
      <Skeleton rounded="card" className="h-72" />
    </div>
  );
}

/** Inline problem panel for a failed query or action. */
export function ProblemPanel({ error, onRetry, compact }: { error: unknown; onRetry?: () => void; compact?: boolean }) {
  const { title, detail } = problemText(error, 'Could not load this');
  const notBuilt = error instanceof ApiError && error.status === 501;
  return (
    <div role="alert" className={compact ? 'flex items-start gap-3 rounded-control border border-tone-amber/30 bg-white/70 p-3' : 'flex flex-col items-center gap-3 py-10 text-center'}>
      <span className={compact ? 'mt-0.5 text-tone-amber' : 'flex h-12 w-12 items-center justify-center rounded-2xl bg-white/80 text-tone-amber shadow'} aria-hidden="true">
        {notBuilt ? <Wrench size={compact ? 16 : 22} strokeWidth={1.75} /> : <AlertTriangle size={compact ? 16 : 22} strokeWidth={1.75} />}
      </span>
      <div className={compact ? 'min-w-0 flex-1' : 'max-w-md'}>
        <p className="text-sm font-bold text-ink">{notBuilt ? 'This part of the server is still being built' : title}</p>
        {detail ? <p className="mt-0.5 text-xs leading-snug break-words text-ink-2">{detail}</p> : null}
      </div>
      {onRetry ? (
        <Button size="sm" variant="soft" icon={<RefreshCw size={14} />} onClick={onRetry}>
          Try again
        </Button>
      ) : null}
    </div>
  );
}

/** Route-level error boundary: shows problem details with a retry. */
export function RouteError({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const queryReset = useQueryErrorResetBoundary();
  useEffect(() => {
    queryReset.reset();
  }, [queryReset]);
  return (
    <GlassPanel pad="lg" className="mx-auto mt-6 max-w-2xl">
      <ProblemPanel
        error={error}
        onRetry={() => {
          reset();
          void router.invalidate();
        }}
      />
    </GlassPanel>
  );
}

export function NotFound() {
  return (
    <GlassPanel pad="lg" className="mx-auto mt-6 max-w-xl">
      <EmptyState
        icon={<Compass size={22} strokeWidth={1.75} />}
        title="Off the map"
        action={
          <Link to="/" className={buttonClass({ variant: 'primary' })}>
            Back to mission control
          </Link>
        }
      >
        That page does not exist.
      </EmptyState>
    </GlassPanel>
  );
}
