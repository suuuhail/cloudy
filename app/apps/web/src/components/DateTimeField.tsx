import { Globe } from 'lucide-react';
import { useId } from 'react';
import { zoneAbbrev } from '../lib/time';
import { Input } from './ui';

export interface DateTimeValue {
  /** yyyy-MM-dd in `timeZone`. */
  date: string;
  /** HH:mm in `timeZone`. */
  time: string;
}

/**
 * Date + time inputs in the workspace time zone, with the zone shown next to them (ui.md §4: label
 * the zone near every date control).
 */
export function DateTimeField({ value, onChange, timeZone, label = 'Date and time', error, id }: { value: DateTimeValue; onChange: (v: DateTimeValue) => void; timeZone: string; label?: string; error?: string | null; id?: string }) {
  const auto = useId();
  const base = id ?? `dt${auto}`;
  const zoneId = `${base}-zone`;
  const errId = `${base}-err`;
  return (
    <fieldset className="min-w-0">
      <legend className="mb-1.5 text-xs font-bold text-ink-2">{label}</legend>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={base}
          type="date"
          aria-label="Date"
          aria-describedby={[zoneId, error ? errId : ''].filter(Boolean).join(' ')}
          aria-invalid={error ? true : undefined}
          value={value.date}
          onChange={(e) => onChange({ ...value, date: e.target.value })}
          wrapperClassName="w-40"
        />
        <Input
          type="time"
          step={60}
          aria-label="Time"
          aria-describedby={[zoneId, error ? errId : ''].filter(Boolean).join(' ')}
          aria-invalid={error ? true : undefined}
          value={value.time}
          onChange={(e) => onChange({ ...value, time: e.target.value })}
          wrapperClassName="w-32"
        />
        <span id={zoneId} className="inline-flex items-center gap-1.5 rounded-pill border border-hairline bg-white/70 px-2.5 py-1 text-xs font-semibold text-ink-2">
          <Globe size={12} strokeWidth={2} aria-hidden="true" />
          {timeZone} <span className="font-mono text-muted-strong">{zoneAbbrev(timeZone)}</span>
        </span>
      </div>
      {error ? (
        <p id={errId} className="mt-1.5 text-xs font-semibold text-tone-rose" role="alert">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}
