import type { ComponentPropsWithRef, ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { Tooltip } from './Tooltip';

export type IconButtonProps = Omit<ComponentPropsWithRef<'button'>, 'aria-label' | 'children'> & {
  /** Accessible name; also shown as the tooltip. */
  label: string;
  icon: ReactNode;
  size?: 'sm' | 'md' | 'lg';
  variant?: 'ghost' | 'glass' | 'accent';
  tooltip?: boolean;
  tooltipSide?: 'top' | 'bottom' | 'left' | 'right';
  /** Small count badge (e.g. unread notifications). */
  badge?: number;
};

const SIZE = { sm: 'h-8 w-8', md: 'h-10 w-10', lg: 'h-12 w-12' } as const;
const VARIANT = {
  ghost: 'text-ink-2 hover:bg-white/70 hover:text-ink',
  glass: 'cc-glass text-ink-2 hover:text-ink',
  accent: 'cc-accent-bg text-white',
} as const;

/** Icon-only <button> with an accessible name and tooltip. */
export function IconButton({ label, icon, size = 'md', variant = 'ghost', tooltip = true, tooltipSide = 'bottom', badge, className, type = 'button', ...rest }: IconButtonProps) {
  const button = (
    <button
      type={type}
      aria-label={badge ? `${label} (${badge})` : label}
      className={cn(
        'cc-focus cc-press relative inline-flex shrink-0 items-center justify-center rounded-control disabled:cursor-not-allowed disabled:opacity-40',
        SIZE[size],
        VARIANT[variant],
        className,
      )}
      {...rest}
    >
      {icon}
      {badge ? (
        <span className="cc-accent-bg absolute -top-1 -right-1 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-[10px] font-bold text-white ring-2 ring-white" aria-hidden="true">
          {badge > 99 ? '99+' : badge}
        </span>
      ) : null}
    </button>
  );
  return tooltip ? (
    <Tooltip content={label} side={tooltipSide}>
      {button}
    </Tooltip>
  ) : (
    button
  );
}
