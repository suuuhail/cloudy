import type { ComponentPropsWithRef, ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { Spinner } from './Spinner';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'soft';
export type ButtonSize = 'sm' | 'md' | 'lg';

const VARIANT: Record<ButtonVariant, string> = {
  primary: 'cc-accent-bg text-white shadow-[0_8px_24px_rgba(124,58,237,0.28)] hover:shadow-[0_10px_30px_rgba(6,182,212,0.32)] hover:brightness-105',
  secondary: 'cc-glass text-ink hover:bg-glass-strong',
  soft: 'bg-white/70 text-ink border border-hairline hover:bg-white',
  ghost: 'text-ink-2 hover:bg-white/60 hover:text-ink',
  danger: 'bg-tone-rose text-white shadow-[0_8px_24px_rgba(225,29,72,0.25)] hover:brightness-110',
};

const SIZE: Record<ButtonSize, string> = {
  sm: 'h-8 px-3 text-xs gap-1.5',
  md: 'h-10 px-4 text-sm gap-2',
  lg: 'h-12 px-6 text-base gap-2.5',
};

/** Shared class string, so router links can look like buttons. */
export function buttonClass(opts: { variant?: ButtonVariant; size?: ButtonSize; block?: boolean; className?: string } = {}): string {
  return cn(
    'cc-focus cc-press inline-flex select-none items-center justify-center rounded-control font-semibold whitespace-nowrap',
    'disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
    VARIANT[opts.variant ?? 'secondary'],
    SIZE[opts.size ?? 'md'],
    opts.block && 'w-full',
    opts.className,
  );
}

export type ButtonProps = ComponentPropsWithRef<'button'> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  block?: boolean;
  /** Shows a spinner and disables the button. */
  loading?: boolean;
  icon?: ReactNode;
  iconRight?: ReactNode;
};

/** A real <button> (ui.md §1): compresses on press, gradient focus ring. */
export function Button({ variant, size, block, loading, icon, iconRight, className, children, disabled, type = 'button', ...rest }: ButtonProps) {
  return (
    <button type={type} className={buttonClass({ variant, size, block, className })} disabled={disabled || loading} aria-busy={loading || undefined} {...rest}>
      {loading ? <Spinner size={size === 'lg' ? 18 : 14} /> : icon}
      {children}
      {iconRight}
    </button>
  );
}
