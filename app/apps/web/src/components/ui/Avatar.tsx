import { useState, type ReactNode } from 'react';
import { cn } from '../../lib/cn';

export interface AvatarProps {
  name: string;
  src?: string | null;
  size?: number;
  /** Small badge in the bottom-right corner (e.g. platform icon). */
  badge?: ReactNode;
  className?: string;
  /** Decorative when the name is shown next to it. */
  decorative?: boolean;
}

function initials(name: string): string {
  const parts = name.replace(/^@/, '').trim().split(/\s+/).filter(Boolean);
  const a = parts[0]?.[0] ?? '?';
  const b = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : (parts[0]?.[1] ?? '');
  return (a + b).toUpperCase();
}

/** Hue from the name, so fallback avatars are stable and distinct. */
function hue(name: string): number {
  let h = 0;
  for (const ch of name) h = (h * 31 + (ch.codePointAt(0) ?? 0)) % 360;
  return h;
}

/** Round avatar with an initials fallback. */
export function Avatar({ name, src, size = 36, badge, className, decorative }: AvatarProps) {
  const [failed, setFailed] = useState(false);
  const showImg = src && !failed;
  const h = hue(name);
  return (
    <span className={cn('relative inline-flex shrink-0', className)} style={{ width: size, height: size }} role={decorative ? undefined : 'img'} aria-label={decorative ? undefined : name} aria-hidden={decorative || undefined}>
      {showImg ? (
        <img src={src} alt="" width={size} height={size} referrerPolicy="no-referrer" onError={() => setFailed(true)} className="h-full w-full rounded-full object-cover ring-2 ring-white" />
      ) : (
        <span
          className="flex h-full w-full items-center justify-center rounded-full font-bold text-white ring-2 ring-white"
          style={{ background: `linear-gradient(135deg, hsl(${h} 70% 58%), hsl(${(h + 50) % 360} 72% 52%))`, fontSize: Math.max(10, size * 0.36) }}
        >
          {initials(name)}
        </span>
      )}
      {badge ? <span className="absolute -right-1 -bottom-1">{badge}</span> : null}
    </span>
  );
}
