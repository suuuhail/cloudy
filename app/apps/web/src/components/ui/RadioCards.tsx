import { Check } from 'lucide-react';
import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from '../../lib/cn';

export interface RadioOption<V extends string = string> {
  value: V;
  label: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
}

export interface RadioCardsProps<V extends string = string> {
  /** `undefined` means nothing chosen yet (e.g. made-for-kids has no default). */
  value: V | undefined;
  onValueChange: (value: V) => void;
  options: readonly RadioOption<V>[];
  /** Accessible group name (visible label elsewhere: pass labelledBy instead). */
  label?: string;
  labelledBy?: string;
  describedBy?: string;
  invalid?: boolean;
  columns?: 1 | 2 | 3 | 4 | 5;
  size?: 'sm' | 'md';
  id?: string;
  className?: string;
}

/** Columns follow the space the group gets (container queries), not the viewport. */
const COLS = { 1: 'grid-cols-1', 2: 'grid-cols-1 @xs:grid-cols-2', 3: 'grid-cols-1 @md:grid-cols-3', 4: 'grid-cols-2 @lg:grid-cols-4', 5: 'grid-cols-2 @lg:grid-cols-5' } as const;

/** Arrow-key navigation for radio groups (WAI-ARIA radio pattern: arrows move and select). */
function useRovingRadios<V extends string>(options: readonly RadioOption<V>[], value: V | undefined, onValueChange: (v: V) => void) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const enabled = options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);
  const selectedIndex = options.findIndex((o) => o.value === value);
  const tabIndexFor = (i: number) => (selectedIndex >= 0 ? (i === selectedIndex ? 0 : -1) : i === enabled[0] ? 0 : -1);
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!delta || enabled.length === 0) return;
    e.preventDefault();
    const pos = enabled.indexOf(i);
    const next = enabled[(pos + delta + enabled.length) % enabled.length];
    if (next === undefined) return;
    const opt = options[next];
    if (!opt) return;
    onValueChange(opt.value);
    refs.current[next]?.focus();
  };
  return { refs, tabIndexFor, onKeyDown };
}

/** Choice cards (role="radiogroup"). Nothing is pre-selected unless `value` is set. */
export function RadioCards<V extends string = string>({ value, onValueChange, options, label, labelledBy, describedBy, invalid, columns = 2, size = 'md', id, className }: RadioCardsProps<V>) {
  const { refs, tabIndexFor, onKeyDown } = useRovingRadios(options, value, onValueChange);
  return (
    <div className="@container">
    <div
      id={id}
      role="radiogroup"
      aria-label={labelledBy ? undefined : label}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      aria-invalid={invalid || undefined}
      className={cn('grid gap-2', COLS[columns], className)}
    >
      {options.map((o, i) => {
        const checked = o.value === value;
        return (
          <button
            key={o.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            disabled={o.disabled}
            tabIndex={tabIndexFor(i)}
            onClick={() => onValueChange(o.value)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={cn(
              'cc-focus cc-press flex items-start gap-3 rounded-control border text-left disabled:cursor-not-allowed disabled:opacity-50',
              size === 'sm' ? 'px-3 py-2' : 'px-3.5 py-3',
              checked ? 'border-transparent bg-white shadow-[0_0_0_2px_var(--cc-accent-from),0_8px_22px_rgba(124,58,237,0.14)]' : 'border-hairline bg-white/60 hover:bg-white',
              invalid && !checked && 'border-tone-rose/50',
            )}
          >
            {o.icon ? <span className={cn('mt-0.5 shrink-0', checked ? 'text-tone-violet' : 'text-ink-2')}>{o.icon}</span> : null}
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold text-ink">{o.label}</span>
              {o.description ? <span className="mt-0.5 block text-xs leading-snug text-muted-strong">{o.description}</span> : null}
            </span>
            <span
              className={cn('mt-0.5 flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full border', checked ? 'cc-accent-bg border-transparent text-white' : 'border-slate-300 bg-white')}
              aria-hidden="true"
            >
              {checked ? <Check size={11} strokeWidth={3} /> : null}
            </span>
          </button>
        );
      })}
    </div>
    </div>
  );
}

export interface SegmentedProps<V extends string = string> {
  value: V;
  onValueChange: (value: V) => void;
  options: readonly { value: V; label: ReactNode; icon?: ReactNode }[];
  label: string;
  size?: 'sm' | 'md';
  className?: string;
}

/** Compact segmented control (radiogroup) for view switches and modes. */
export function Segmented<V extends string = string>({ value, onValueChange, options, label, size = 'md', className }: SegmentedProps<V>) {
  const opts: RadioOption<V>[] = options.map((o) => ({ value: o.value, label: o.label }));
  const { refs, tabIndexFor, onKeyDown } = useRovingRadios(opts, value, onValueChange);
  const groupId = useId();
  return (
    <div role="radiogroup" aria-label={label} id={groupId} className={cn('inline-flex rounded-control border border-hairline bg-white/60 p-1', className)}>
      {options.map((o, i) => {
        const checked = o.value === value;
        return (
          <button
            key={o.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={tabIndexFor(i)}
            onClick={() => onValueChange(o.value)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={cn(
              'cc-focus cc-press inline-flex items-center gap-1.5 rounded-[10px] font-semibold [--cc-focus-radius:10px]',
              size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-8 px-3.5 text-sm',
              checked ? 'bg-white text-ink shadow-sm' : 'text-ink-2 hover:text-ink',
            )}
          >
            {o.icon}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
