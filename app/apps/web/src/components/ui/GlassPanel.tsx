import type { ComponentPropsWithRef, ElementType, ReactNode } from 'react';
import { cn } from '../../lib/cn';

type PanelTag = 'div' | 'section' | 'article' | 'aside' | 'header' | 'footer' | 'nav' | 'li' | 'form';

export type GlassPanelProps<T extends PanelTag = 'div'> = {
  as?: T;
  /** Stronger fill and shadow (dialogs, popovers, the focused card). */
  strong?: boolean;
  /** Lift 2 px with a stronger shadow on hover (cards). */
  lift?: boolean;
  /** Padding preset. */
  pad?: 'none' | 'sm' | 'md' | 'lg';
  /** Corner radius preset: card (20 px) or control (14 px). */
  radius?: 'card' | 'control';
  children?: ReactNode;
} & Omit<ComponentPropsWithRef<T>, 'as'>;

const PAD = { none: '', sm: 'p-3', md: 'p-4 sm:p-5', lg: 'p-5 sm:p-7' } as const;

/** Frosted glass surface (ui.md §1). Text on it reaches 4.5:1 (fill ≥ 0.55). */
export function GlassPanel<T extends PanelTag = 'div'>({ as, strong, lift, pad = 'md', radius = 'card', className, children, ...rest }: GlassPanelProps<T>) {
  const Tag = (as ?? 'div') as ElementType;
  return (
    <Tag
      className={cn(strong ? 'cc-glass-strong' : 'cc-glass', lift && 'cc-lift', radius === 'card' ? 'rounded-card' : 'rounded-control', PAD[pad], className)}
      {...rest}
    >
      {children}
    </Tag>
  );
}

/** Section heading used inside panels. */
export function PanelTitle({ children, action, icon, className }: { children: ReactNode; action?: ReactNode; icon?: ReactNode; className?: string }) {
  return (
    <div className={cn('mb-3 flex items-center justify-between gap-3', className)}>
      <h2 className="flex items-center gap-2 text-sm font-bold tracking-wide text-ink uppercase">
        {icon}
        {children}
      </h2>
      {action}
    </div>
  );
}
