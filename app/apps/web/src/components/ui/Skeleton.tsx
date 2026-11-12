import { cn } from '../../lib/cn';

/** Loading placeholder block. */
export function Skeleton({ className, rounded = 'control' }: { className?: string; rounded?: 'control' | 'card' | 'full' }) {
  return <span aria-hidden="true" className={cn('cc-skeleton block', rounded === 'card' ? 'rounded-card' : rounded === 'full' ? 'rounded-full' : 'rounded-control', className)} />;
}

/** Several text-line skeletons. */
export function SkeletonLines({ lines = 3, className }: { lines?: number; className?: string }) {
  return (
    <span className={cn('flex flex-col gap-2', className)} aria-hidden="true">
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton key={i} className={cn('h-3', i === lines - 1 ? 'w-2/3' : 'w-full')} />
      ))}
    </span>
  );
}
