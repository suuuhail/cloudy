import { CalendarClock, Info, Rocket, Save, Zap } from 'lucide-react';
import { motion } from 'motion/react';
import { useState, type ReactNode } from 'react';
import { Burst } from '../../components/Burst';
import { DateTimeField, type DateTimeValue } from '../../components/DateTimeField';
import { Button, Segmented } from '../../components/ui';
import { cn } from '../../lib/cn';
import { SPRING } from '../../lib/motion';
import type { ScheduleMode } from './draft';
import { SCHEDULE_ID } from './issues';

/**
 * The Launch button (ui.md §1): accent gradient; on a successful launch a short gradient sweep and a
 * particle burst play (nothing moves with reduced motion).
 */
export function LaunchButton({ label, disabled, loading, onClick, burstKey, describedBy }: { label: string; disabled: boolean; loading: boolean; onClick: () => void; burstKey: number; describedBy?: string }) {
  return (
    <span className="relative inline-flex">
      <motion.button
        type="button"
        onClick={onClick}
        disabled={disabled || loading}
        aria-disabled={disabled || undefined}
        aria-describedby={describedBy}
        aria-busy={loading || undefined}
        whileTap={disabled ? {} : { scale: 0.97 }}
        transition={SPRING}
        className="cc-accent-bg cc-focus relative inline-flex h-12 items-center gap-2 rounded-control px-6 text-base font-extrabold text-white shadow-[0_10px_30px_rgba(124,58,237,0.32)] disabled:cursor-not-allowed disabled:opacity-45 disabled:shadow-none"
      >
        <span className="cc-sweep" data-active={burstKey > 0 ? 'true' : 'false'} key={burstKey} aria-hidden="true" />
        <Rocket size={19} strokeWidth={2.2} aria-hidden="true" className={cn(loading && 'animate-pulse')} />
        <span className="relative">{loading ? 'Launching…' : label}</span>
      </motion.button>
      <Burst burstKey={burstKey} count={16} spread={80} />
    </span>
  );
}

export interface ScheduleBarProps {
  mode: ScheduleMode;
  onModeChange: (m: ScheduleMode) => void;
  when: DateTimeValue;
  onWhenChange: (v: DateTimeValue) => void;
  timeZone: string;
  whenError: string | null;
  notes: readonly string[];
  canLaunch: boolean;
  launching: boolean;
  savingDraft: boolean;
  onLaunch: () => void;
  onSaveDraft: () => void;
  burstKey: number;
  editing: boolean;
  lockedReasonId: string;
  /** More Launch fields, shown above the buttons (the campaign selector). */
  extra?: ReactNode;
}

/** Schedule bar (ui.md §3.3): Post now / Schedule / Save draft, with the zone shown. */
export function ScheduleBar(p: ScheduleBarProps) {
  const [showNotes, setShowNotes] = useState(true);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-4">
        <div>
          <p className="mb-1.5 text-xs font-bold text-ink-2">When</p>
          <Segmented
            label="When to publish"
            value={p.mode}
            onValueChange={p.onModeChange}
            options={[
              { value: 'now', label: 'Post now', icon: <Zap size={14} aria-hidden="true" /> },
              { value: 'at', label: 'Schedule', icon: <CalendarClock size={14} aria-hidden="true" /> },
            ]}
          />
        </div>
        {p.mode === 'at' ? <DateTimeField id={SCHEDULE_ID} value={p.when} onChange={p.onWhenChange} timeZone={p.timeZone} label="Publish at" error={p.whenError} /> : null}
      </div>

      {p.notes.length && showNotes ? (
        <ul className="space-y-1">
          {p.notes.map((n) => (
            <li key={n} className="flex items-start gap-2 rounded-lg bg-cyan-50/70 px-2.5 py-1.5 text-xs text-ink-2">
              <Info size={14} className="mt-0.5 shrink-0 text-tone-cyan" aria-hidden="true" />
              {n}
            </li>
          ))}
          <li>
            <button type="button" onClick={() => setShowNotes(false)} className="cc-focus rounded text-[11px] font-semibold text-muted-strong hover:text-ink">
              Hide notes
            </button>
          </li>
        </ul>
      ) : null}

      {p.extra}

      <div className="flex flex-wrap items-center justify-end gap-3 border-t border-hairline pt-4">
        <Button variant="secondary" icon={<Save size={16} />} loading={p.savingDraft} onClick={p.onSaveDraft}>
          {p.editing ? 'Save as draft' : 'Save draft'}
        </Button>
        <LaunchButton label={p.mode === 'now' ? (p.editing ? 'Update & launch now' : 'Launch now') : p.editing ? 'Update schedule' : 'Schedule launch'} disabled={!p.canLaunch} loading={p.launching} onClick={p.onLaunch} burstKey={p.burstKey} describedBy={p.lockedReasonId} />
      </div>
    </div>
  );
}
