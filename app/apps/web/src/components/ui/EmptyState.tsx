import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';

export interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
  compact?: boolean;
}

/** Friendly "nothing here yet" block with an optional next step. */
export function EmptyState({ icon, title, children, action, className, compact }: EmptyStateProps) {
  return (
    <div className={cn('flex flex-col items-center justify-center text-center', compact ? 'gap-2 py-6' : 'gap-3 py-12', className)}>
      {icon ? (
        <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white/80 text-tone-violet shadow-[0_6px_20px_rgba(124,58,237,0.15)]" aria-hidden="true">
          {icon}
        </span>
      ) : null}
      <h3 className="text-base font-bold text-ink">{title}</h3>
      {children ? <div className="max-w-sm text-sm leading-relaxed text-ink-2">{children}</div> : null}
      {action ? <div className="mt-1">{action}</div> : null}
    </div>
  );
}
