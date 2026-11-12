import { ImageIcon } from 'lucide-react';
import { useState } from 'react';
import { cn } from '../lib/cn';

/** Authenticated preview URL of an asset (GET /api/media/:id/content). */
export function mediaContentUrl(assetId: string, renditionId?: string): string {
  return `/api/media/${encodeURIComponent(assetId)}/content${renditionId ? `?rendition=${encodeURIComponent(renditionId)}` : ''}`;
}

/**
 * Thumbnail for an asset. Tries it as an image first, then as a video (first frame), then shows a
 * placeholder, so it works from a bare asset id.
 */
export function MediaThumb({ assetId, kind, src, className, alt = '' }: { assetId: string | null; kind?: 'image' | 'video'; src?: string; className?: string; alt?: string }) {
  const [mode, setMode] = useState<'image' | 'video' | 'none'>(kind ?? 'image');
  if (!assetId && !src) return <Placeholder className={className} />;
  const url = src ?? mediaContentUrl(assetId ?? '');
  if (mode === 'none') return <Placeholder className={className} />;
  if (mode === 'video')
    return <video src={url} muted playsInline preload="metadata" className={cn('bg-slate-200 object-cover', className)} onError={() => setMode('none')} aria-label={alt || undefined} />;
  return <img src={url} alt={alt} loading="lazy" className={cn('bg-slate-200 object-cover', className)} onError={() => setMode(kind === 'image' ? 'none' : 'video')} />;
}

function Placeholder({ className }: { className?: string | undefined }) {
  return (
    <span className={cn('flex items-center justify-center bg-gradient-to-br from-violet/15 to-cyan/15 text-tone-violet', className)} aria-hidden="true">
      <ImageIcon size={18} strokeWidth={1.75} />
    </span>
  );
}
