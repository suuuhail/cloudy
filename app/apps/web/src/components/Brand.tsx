import { Cloud } from 'lucide-react';
import { cn } from '../lib/cn';

/** Fixed, slowly drifting aurora behind everything (ui.md §1). Paused with reduced motion. */
export function Aurora() {
  return (
    <div className="cc-aurora" aria-hidden="true">
      <span />
      <span />
      <span />
    </div>
  );
}

/** "CloudClipp" wordmark with the gradient tile. */
export function Logo({ compact, className }: { compact?: boolean; className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-2.5', className)}>
      <span className="cc-accent-bg inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-white shadow-[0_6px_18px_rgba(124,58,237,0.35)]" aria-hidden="true">
        <Cloud size={19} strokeWidth={2.2} />
      </span>
      {compact ? <span className="sr-only">CloudClipp</span> : <span className="cc-accent-text text-xl font-extrabold tracking-tight">CloudClipp</span>}
    </span>
  );
}
