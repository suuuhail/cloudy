import { createContext, useContext, useId, type AriaAttributes, type ComponentPropsWithRef, type ReactNode } from 'react';
import { cn } from '../../lib/cn';

interface FieldCtx {
  id: string;
  describedBy: string | undefined;
  invalid: boolean;
}
const FieldContext = createContext<FieldCtx | null>(null);

export interface FieldProps {
  label: ReactNode;
  /** Visible hint under the control. */
  hint?: ReactNode;
  error?: string | null | undefined;
  required?: boolean;
  /** Content on the right of the label (counter, help link). */
  aside?: ReactNode;
  className?: string;
  /** Use a given id for the control (to let issues jump to it). */
  id?: string;
  /** Render the label visually hidden. */
  hideLabel?: boolean;
  children: ReactNode;
}

/** Label + control + hint + error, wired with htmlFor / aria-describedby / aria-invalid. */
export function Field({ label, hint, error, required, aside, className, id, hideLabel, children }: FieldProps) {
  const auto = useId();
  const controlId = id ?? `f${auto}`;
  const hintId = hint ? `${controlId}-hint` : undefined;
  const errorId = error ? `${controlId}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;
  return (
    <FieldContext.Provider value={{ id: controlId, describedBy, invalid: Boolean(error) }}>
      <div className={cn('flex flex-col gap-1.5', className)}>
        <div className={cn('flex items-baseline justify-between gap-2', hideLabel && 'sr-only')}>
          <label htmlFor={controlId} className="text-xs font-bold text-ink-2">
            {label}
            {required ? (
              <span className="text-tone-rose" aria-hidden="true">
                {' '}
                *
              </span>
            ) : null}
          </label>
          {aside}
        </div>
        {children}
        {hint ? (
          <p id={hintId} className="text-xs text-muted-strong">
            {hint}
          </p>
        ) : null}
        {error ? (
          <p id={errorId} className="text-xs font-semibold text-tone-rose" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </FieldContext.Provider>
  );
}

/** Ids from the surrounding <Field>, if any. */
export function useFieldControl(props: { id?: string; 'aria-describedby'?: string; 'aria-invalid'?: AriaAttributes['aria-invalid'] }) {
  const ctx = useContext(FieldContext);
  return {
    id: props.id ?? ctx?.id,
    'aria-describedby': props['aria-describedby'] ?? ctx?.describedBy,
    'aria-invalid': props['aria-invalid'] ?? (ctx?.invalid ? true : undefined),
  };
}

const CONTROL =
  'w-full rounded-control border border-hairline bg-white/75 text-sm text-ink placeholder:text-muted-strong shadow-[inset_0_1px_2px_rgba(15,23,42,0.04)] transition-colors hover:bg-white aria-[invalid=true]:border-tone-rose/60 disabled:opacity-60';

export type InputProps = ComponentPropsWithRef<'input'> & { leading?: ReactNode; trailing?: ReactNode; wrapperClassName?: string };

export function Input({ className, leading, trailing, wrapperClassName, ...rest }: InputProps) {
  const a11y = useFieldControl(rest);
  return (
    <div className={cn('cc-field flex items-center', wrapperClassName)}>
      {leading ? <span className="pointer-events-none absolute left-3 text-muted-strong">{leading}</span> : null}
      <input {...rest} {...a11y} className={cn(CONTROL, 'h-10 px-3', leading ? 'pl-9' : '', trailing ? 'pr-10' : '', className)} />
      {trailing ? <span className="absolute right-2 flex items-center">{trailing}</span> : null}
    </div>
  );
}

export function Textarea({ className, ...rest }: ComponentPropsWithRef<'textarea'>) {
  const a11y = useFieldControl(rest);
  return (
    <div className="cc-field">
      <textarea {...rest} {...a11y} className={cn(CONTROL, 'min-h-24 resize-y px-3 py-2.5 leading-relaxed', className)} />
    </div>
  );
}

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export type SelectProps = Omit<ComponentPropsWithRef<'select'>, 'onChange' | 'value'> & {
  value: string;
  onValueChange: (value: string) => void;
  options: readonly SelectOption[];
  /** Adds an empty first option. */
  placeholder?: string;
};

/** Native <select> (accessible and keyboard-friendly everywhere), styled as glass. */
export function Select({ value, onValueChange, options, placeholder, className, ...rest }: SelectProps) {
  const a11y = useFieldControl(rest);
  return (
    <div className="cc-field">
      <select {...rest} {...a11y} value={value} onChange={(e) => onValueChange(e.target.value)} className={cn(CONTROL, 'h-10 appearance-none bg-[length:16px] bg-[right_0.75rem_center] bg-no-repeat pr-9 pl-3', className)} style={{ backgroundImage: CHEVRON }}>
        {placeholder !== undefined ? <option value="">{placeholder}</option> : null}
        {options.map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

const CHEVRON = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23475569' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")`;
