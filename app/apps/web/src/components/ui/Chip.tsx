import type { DeliveryState } from '@cloudclipp/shared';
import { motion } from 'motion/react';
import type { ComponentPropsWithRef, ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { STATE_LOOK, toneColor, type Tone } from '../../lib/states';

export interface ChipProps {
  tone?: Tone;
  children: ReactNode;
  icon?: ReactNode;
  size?: 'sm' | 'md';
  className?: string;
  title?: string;
}

/** Static label in a tone colour. */
export function Chip({ tone = 'slate', children, icon, size = 'sm', className, title }: ChipProps) {
  const color = toneColor(tone);
  return (
    <span
      title={title}
      className={cn('inline-flex items-center gap-1.5 rounded-pill border font-semibold whitespace-nowrap', size === 'sm' ? 'h-6 px-2.5 text-[11px]' : 'h-7 px-3 text-xs', className)}
      style={{ color, borderColor: `color-mix(in srgb, ${color} 28%, transparent)`, backgroundColor: `color-mix(in srgb, ${color} 10%, white)` }}
    >
      {icon}
      {children}
    </span>
  );
}

export type ToggleChipProps = Omit<ComponentPropsWithRef<'button'>, 'onChange'> & {
  selected: boolean;
  onSelectedChange: (next: boolean) => void;
  tone?: Tone;
  icon?: ReactNode;
};

/** Selectable chip (filters, channel picker): a real button with aria-pressed. */
export function ToggleChip({ selected, onSelectedChange, tone = 'violet', icon, className, children, type = 'button', ...rest }: ToggleChipProps) {
  const color = toneColor(tone);
  return (
    <button
      type={type}
      aria-pressed={selected}
      onClick={() => onSelectedChange(!selected)}
      className={cn(
        'cc-focus cc-press inline-flex h-8 items-center gap-1.5 rounded-pill border px-3 text-xs font-semibold whitespace-nowrap [--cc-focus-radius:999px]',
        selected ? 'shadow-sm' : 'border-hairline bg-white/60 text-ink-2 hover:bg-white',
        className,
      )}
      style={selected ? { color, borderColor: `color-mix(in srgb, ${color} 40%, transparent)`, backgroundColor: `color-mix(in srgb, ${color} 12%, white)` } : undefined}
      {...rest}
    >
      {icon}
      {children}
    </button>
  );
}

/**
 * Delivery state chip (ui.md §1): the colour animates on state change; preparing/publishing shimmer;
 * needs_review has a pulsing dot.
 */
export function StateChip({ state, size = 'sm', className }: { state: DeliveryState; size?: 'sm' | 'md'; className?: string }) {
  const look = STATE_LOOK[state];
  const color = toneColor(look.tone);
  return (
    <motion.span
      layout="position"
      className={cn(
        'inline-flex items-center gap-1.5 rounded-pill border font-semibold whitespace-nowrap',
        size === 'sm' ? 'h-6 px-2.5 text-[11px]' : 'h-7 px-3 text-xs',
        look.shimmer && 'cc-shimmer',
        className,
      )}
      initial={false}
      animate={{
        color,
        borderColor: `color-mix(in srgb, ${color} 30%, transparent)`,
        backgroundColor: `color-mix(in srgb, ${color} 11%, white)`,
      }}
      transition={{ duration: 0.35 }}
    >
      <span className={cn('relative inline-block h-1.5 w-1.5 rounded-full bg-current', look.pulse && 'cc-pulse')} aria-hidden="true" />
      <span className="relative">{look.label}</span>
    </motion.span>
  );
}

/** Small coloured dot (calendar). */
export function StateDot({ state, className }: { state: DeliveryState; className?: string }) {
  const look = STATE_LOOK[state];
  return <span className={cn('inline-block h-2 w-2 shrink-0 rounded-full', look.pulse && 'cc-pulse', className)} style={{ backgroundColor: toneColor(look.tone), color: toneColor(look.tone) }} aria-hidden="true" />;
}
