import { cn } from '../../lib/cn';
import { formatCountdown, formatStamp } from '../../lib/time';
import { useNow } from '../../lib/use-now';

export interface CountdownProps {
  /** Target instant (ISO string or Date). */
  target: string | Date;
  /** Workspace time zone, for the tooltip with the absolute time. */
  timeZone?: string;
  /** Text when the target has passed (default "now"). Set to null to count up ("3m ago"). */
  pastLabel?: string | null;
  prefix?: string;
  className?: string;
}

/** Live ticking countdown with tabular numbers (HUD figures). */
export function Countdown({ target, timeZone, pastLabel = 'now', prefix, className }: CountdownProps) {
  const now = useNow(1000);
  const t = typeof target === 'string' ? new Date(target) : target;
  const past = t.getTime() <= now;
  const text = past && pastLabel !== null ? pastLabel : formatCountdown(t, now);
  return (
    <time dateTime={t.toISOString()} title={timeZone ? `${formatStamp(t, timeZone)} (${timeZone})` : t.toISOString()} className={cn('cc-tabular font-mono', className)}>
      {prefix}
      {text}
    </time>
  );
}
