import type { ReactNode } from 'react';
import { cn } from '../lib/cn';

/**
 * Screen title strip. It is a glass panel because text never sits directly on the aurora (ui.md §1).
 */
export function PageHeader({ eyebrow, title, actions, children, className }: { eyebrow: string; title: string; actions?: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <header className={cn('cc-glass flex flex-wrap items-center justify-between gap-3 rounded-card px-4 py-3 sm:px-5', className)}>
      <div className="min-w-0">
        <p className="text-[11px] font-bold tracking-wider text-tone-violet uppercase">{eyebrow}</p>
        <h1 className="truncate text-2xl font-extrabold tracking-tight text-ink sm:text-[1.75rem]">{title}</h1>
        {children}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}
