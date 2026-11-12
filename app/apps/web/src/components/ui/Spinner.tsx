import { cn } from '../../lib/cn';

/** Small loading indicator (decorative; pair it with text or aria-busy). */
export function Spinner({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className={cn('animate-spin motion-reduce:animate-none', className)} aria-hidden="true">
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

/** Keyboard key cap. */
export function Kbd({ children }: { children: string }) {
  return <kbd className="inline-flex min-w-6 items-center justify-center rounded-md border border-hairline bg-white/80 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-ink-2 shadow-sm">{children}</kbd>;
}
