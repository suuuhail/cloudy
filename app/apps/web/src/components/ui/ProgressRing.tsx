import { motion } from 'motion/react';
import { useId, type ReactNode } from 'react';
import { SPRING_SOFT } from '../../lib/motion';

export interface ProgressRingProps {
  /** 0..1 */
  value: number;
  size?: number;
  stroke?: number;
  /** Solid colour instead of the accent gradient. */
  color?: string;
  /** Accessible description, e.g. "3 of 4 channels healthy". */
  label: string;
  children?: ReactNode;
  /** `progressbar` for work in progress, `img` for a status gauge. */
  role?: 'progressbar' | 'img';
}

/** Circular progress / health ring with the accent gradient. */
export function ProgressRing({ value, size = 44, stroke = 4, color, label, children, role = 'img' }: ProgressRingProps) {
  const gid = useId();
  const v = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const a11y =
    role === 'progressbar'
      ? { role: 'progressbar' as const, 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(v * 100) }
      : { role: 'img' as const, 'aria-label': label };
  return (
    <span className="relative inline-flex shrink-0 items-center justify-center" style={{ width: size, height: size }} {...a11y}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" aria-hidden="true">
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="var(--cc-accent-from)" />
            <stop offset="100%" stopColor="var(--cc-accent-to)" />
          </linearGradient>
        </defs>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgba(148,163,184,0.25)" strokeWidth={stroke} />
        <motion.circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={color ?? `url(#${gid})`}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={c}
          initial={false}
          animate={{ strokeDashoffset: c * (1 - v) }}
          transition={SPRING_SOFT}
        />
      </svg>
      {children ? <span className="absolute inset-0 flex items-center justify-center">{children}</span> : null}
    </span>
  );
}
