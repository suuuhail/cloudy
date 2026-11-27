import type { ConnectorId } from '@cloudclipp/shared';
import { FlaskConical } from 'lucide-react';
import type { ReactNode } from 'react';
import { CONNECTOR_UI } from '../lib/connector-ui';
import { cn } from '../lib/cn';

/**
 * Simple, brand-neutral platform glyphs (lucide has no platform logos). A camera outline for
 * Instagram, a play tile for YouTube, a profile-with-lines tile for LinkedIn, a lowercase f in a
 * circle for Facebook, a flask for Sandbox.
 */
const svgProps = (size: number) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.9,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
});

/** Glyph renderers keyed by connector id (data, not platform branches). */
const GLYPHS: Readonly<Record<ConnectorId, (size: number) => ReactNode>> = {
  instagram: (size) => (
    <svg {...svgProps(size)}>
      <rect x="3.5" y="3.5" width="17" height="17" rx="5" />
      <circle cx="12" cy="12" r="3.8" />
      <circle cx="17.2" cy="6.8" r="0.6" fill="currentColor" />
    </svg>
  ),
  youtube: (size) => (
    <svg {...svgProps(size)}>
      <rect x="2.5" y="5.5" width="19" height="13" rx="4" />
      <path d="M10.2 9.4v5.2l4.6-2.6z" fill="currentColor" stroke="none" />
    </svg>
  ),
  linkedin: (size) => (
    <svg {...svgProps(size)}>
      <rect x="3.5" y="3.5" width="17" height="17" rx="3.5" />
      <circle cx="8.2" cy="8.4" r="0.7" fill="currentColor" />
      <path d="M8.2 11.2v5.3M12 16.5v-5.3M12 13.4c0-1.4 1-2.3 2.2-2.3s2 .9 2 2.3v3.1" />
    </svg>
  ),
  facebook: (size) => (
    <svg {...svgProps(size)}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M13.4 20.4v-9.2c0-1.6.9-2.5 2.4-2.5h1M10.6 13h5.2" />
    </svg>
  ),
  sandbox: (size) => <FlaskConical width={size} height={size} strokeWidth={1.9} aria-hidden="true" />,
};

function Glyph({ id, size }: { id: ConnectorId; size: number }) {
  return <>{GLYPHS[id](size)}</>;
}

/** Platform glyph on a soft tile in the connector's colour. */
export function PlatformIcon({ id, size = 14, tile = true, className }: { id: ConnectorId; size?: number; tile?: boolean; className?: string }) {
  const color = CONNECTOR_UI[id].color;
  if (!tile)
    return (
      <span className={cn('inline-flex', className)} style={{ color }}>
        <Glyph id={id} size={size} />
      </span>
    );
  const box = size + 8;
  return (
    <span
      className={cn('inline-flex items-center justify-center rounded-lg bg-white shadow-sm ring-1 ring-white', className)}
      style={{ width: box, height: box, color, backgroundColor: `color-mix(in srgb, ${color} 10%, white)` }}
      aria-hidden="true"
    >
      <Glyph id={id} size={size} />
    </span>
  );
}
