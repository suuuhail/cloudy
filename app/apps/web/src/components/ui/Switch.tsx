import { motion } from 'motion/react';
import { useId, type ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { SPRING } from '../../lib/motion';

export interface SwitchProps {
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  id?: string;
  className?: string;
}

/** On/off switch: a <button role="switch"> with a visible label. */
export function Switch({ checked, onCheckedChange, label, description, disabled, id, className }: SwitchProps) {
  const auto = useId();
  const switchId = id ?? `sw${auto}`;
  const descId = description ? `${switchId}-desc` : undefined;
  return (
    <div className={cn('flex items-start justify-between gap-4', className)}>
      <div className="min-w-0">
        <label htmlFor={switchId} className="text-sm font-semibold text-ink">
          {label}
        </label>
        {description ? (
          <p id={descId} className="text-xs text-muted-strong">
            {description}
          </p>
        ) : null}
      </div>
      <button
        id={switchId}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-describedby={descId}
        disabled={disabled}
        onClick={() => onCheckedChange(!checked)}
        className={cn(
          'cc-focus relative inline-flex h-7 w-12 shrink-0 items-center rounded-pill border border-hairline p-0.5 transition-colors [--cc-focus-radius:999px] disabled:opacity-50',
          checked ? 'cc-accent-bg' : 'bg-slate-200/80',
        )}
      >
        <motion.span
          className="block h-5.5 w-5.5 rounded-full bg-white shadow-md"
          initial={false}
          animate={{ x: checked ? 20 : 0 }}
          transition={SPRING}
          aria-hidden="true"
        />
      </button>
    </div>
  );
}
