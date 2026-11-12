import { getPlatform, truncateText, type Channel } from '@cloudclipp/shared';
import { Bookmark, ChevronLeft, ChevronRight, Heart, MessageCircle, MoreHorizontal, Play, Send, ThumbsUp } from 'lucide-react';
import { useState, type ComponentType, type ReactNode } from 'react';
import { MediaThumb } from '../../components/MediaThumb';
import { PlatformIcon } from '../../components/PlatformIcon';
import { Avatar, Chip } from '../../components/ui';
import { cn } from '../../lib/cn';
import { connectorUi, type PreviewKind } from '../../lib/connector-ui';

export interface PreviewMedia {
  id: string;
  kind: 'image' | 'video';
}

export interface PreviewProps {
  channel: Channel;
  text: string;
  settings: Record<string, unknown>;
  media: readonly PreviewMedia[];
  cutoff: number;
  notes: readonly string[];
}

/** Caption with "…more" truncation at the platform's cutoff. Plain React text, never HTML. */
function Truncated({ text, cutoff, lead }: { text: string; cutoff: number; lead?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const short = truncateText(text, cutoff, 'graphemes');
  const cut = short.length < text.length;
  return (
    <p className="text-[13px] leading-snug whitespace-pre-wrap text-ink">
      {lead}
      {open || !cut ? text : short.trimEnd()}
      {cut ? (
        <button type="button" onClick={() => setOpen((o) => !o)} className="cc-focus ml-1 rounded font-semibold text-muted-strong hover:text-ink">
          {open ? 'less' : '… more'}
        </button>
      ) : null}
    </p>
  );
}

function Pager({ count, index, setIndex }: { count: number; index: number; setIndex: (i: number) => void }) {
  if (count < 2) return null;
  return (
    <>
      <button type="button" aria-label="Previous media" disabled={index === 0} onClick={() => setIndex(index - 1)} className="cc-focus absolute top-1/2 left-2 -translate-y-1/2 rounded-full bg-white/85 p-1 shadow disabled:opacity-0">
        <ChevronLeft size={16} />
      </button>
      <button type="button" aria-label="Next media" disabled={index === count - 1} onClick={() => setIndex(index + 1)} className="cc-focus absolute top-1/2 right-2 -translate-y-1/2 rounded-full bg-white/85 p-1 shadow disabled:opacity-0">
        <ChevronRight size={16} />
      </button>
      <span className="absolute top-2 right-2 rounded-full bg-ink/70 px-2 py-0.5 text-[10px] font-bold text-white">
        {index + 1}/{count}
      </span>
      <span className="absolute bottom-2 left-1/2 flex -translate-x-1/2 gap-1" aria-hidden="true">
        {Array.from({ length: count }, (_, i) => (
          <span key={i} className={cn('h-1.5 w-1.5 rounded-full', i === index ? 'bg-white' : 'bg-white/50')} />
        ))}
      </span>
    </>
  );
}

function handleOf(c: Channel): string {
  return (c.handle ?? c.displayName).replace(/^@/, '');
}

/** Square feed post: avatar, handle, media carousel, actions, caption (Instagram-style). */
function SquareFeed({ channel, text, media, cutoff }: PreviewProps) {
  const [index, setIndex] = useState(0);
  const m = media[Math.min(index, Math.max(0, media.length - 1))];
  return (
    <div className="overflow-hidden rounded-control border border-hairline bg-white">
      <div className="flex items-center gap-2 px-3 py-2">
        <Avatar name={channel.displayName} src={channel.avatarUrl} size={28} decorative />
        <span className="flex-1 truncate text-[13px] font-bold text-ink">{handleOf(channel)}</span>
        <MoreHorizontal size={16} className="text-ink-2" aria-hidden="true" />
      </div>
      <div className="relative aspect-square bg-slate-100">
        {m ? <MediaThumb key={m.id} assetId={m.id} kind={m.kind} className="h-full w-full" /> : <div className="flex h-full items-center justify-center text-xs text-muted-strong">Add media</div>}
        <Pager count={media.length} index={index} setIndex={setIndex} />
      </div>
      <div className="flex items-center gap-3.5 px-3 pt-2.5 text-ink" aria-hidden="true">
        <Heart size={20} strokeWidth={1.75} />
        <MessageCircle size={20} strokeWidth={1.75} />
        <Send size={20} strokeWidth={1.75} />
        <Bookmark size={20} strokeWidth={1.75} className="ml-auto" />
      </div>
      <div className="px-3 pt-1.5 pb-3">
        {text ? <Truncated text={text} cutoff={cutoff} lead={<span className="mr-1 font-bold">{handleOf(channel)}</span>} /> : <p className="text-[13px] text-muted-strong italic">No caption</p>}
      </div>
    </div>
  );
}

/** Video card: 16:9 media, title, channel, description (YouTube-style). */
function VideoCard({ channel, text, settings, media, cutoff, notes }: PreviewProps) {
  const m = media.find((x) => x.kind === 'video') ?? media[0];
  const title = typeof settings.title === 'string' && settings.title.trim() ? settings.title : 'Untitled video';
  return (
    <div className="overflow-hidden rounded-control border border-hairline bg-white">
      <div className="relative aspect-video bg-slate-900">
        {m ? <MediaThumb key={m.id} assetId={m.id} kind={m.kind} className="h-full w-full object-contain" /> : null}
        <span className="absolute inset-0 flex items-center justify-center" aria-hidden="true">
          <span className="flex h-11 w-11 items-center justify-center rounded-full bg-black/55 text-white">
            <Play size={20} fill="currentColor" />
          </span>
        </span>
        {notes.length ? (
          <span className="absolute top-2 left-2 flex flex-wrap gap-1">
            {notes.map((n) => (
              <Chip key={n} tone="rose">
                {n}
              </Chip>
            ))}
          </span>
        ) : null}
      </div>
      <div className="flex gap-2.5 p-3">
        <Avatar name={channel.displayName} src={channel.avatarUrl} size={32} decorative />
        <div className="min-w-0 flex-1">
          <p className="line-clamp-2 text-sm font-bold text-ink">{title}</p>
          <p className="text-xs text-ink-2">{channel.displayName}</p>
          {text ? (
            <div className="mt-1.5 rounded-lg bg-slate-50 p-2">
              <Truncated text={text} cutoff={cutoff} />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** Text-first feed post (Sandbox). */
function TextFeed({ channel, text, media, cutoff }: PreviewProps) {
  return (
    <div className="rounded-control border border-hairline bg-white p-3">
      <div className="flex gap-2.5">
        <Avatar name={channel.displayName} src={channel.avatarUrl} size={34} decorative />
        <div className="min-w-0 flex-1">
          <p className="text-[13px]">
            <span className="font-bold text-ink">{channel.displayName}</span> <span className="text-muted-strong">@{handleOf(channel)} · now</span>
          </p>
          {text ? <Truncated text={text} cutoff={cutoff} /> : <p className="text-[13px] text-muted-strong italic">No text</p>}
          {media.length ? (
            <div className={cn('mt-2 grid gap-1 overflow-hidden rounded-xl', media.length > 1 ? 'grid-cols-2' : 'grid-cols-1')}>
              {media.slice(0, 4).map((m) => (
                <MediaThumb key={m.id} assetId={m.id} kind={m.kind} className="aspect-video w-full" />
              ))}
            </div>
          ) : null}
          <div className="mt-2 flex gap-5 text-muted-strong" aria-hidden="true">
            <MessageCircle size={15} />
            <ThumbsUp size={15} />
            <Send size={15} />
          </div>
        </div>
      </div>
    </div>
  );
}

const PREVIEWS: Readonly<Record<PreviewKind, ComponentType<PreviewProps>>> = {
  'square-feed': SquareFeed,
  'video-card': VideoCard,
  'text-feed': TextFeed,
};

/** Simplified platform previews, rendered from data as React elements (ui.md §3.3). */
export function ChannelPreview(props: Omit<PreviewProps, 'cutoff'>) {
  const ui = connectorUi(props.channel.connectorId);
  const cutoff = getPlatform(props.channel.connectorId).preview?.truncateAtChars ?? ui.previewCutoff;
  const Render = PREVIEWS[ui.previewKind];
  return (
    <figure className="space-y-1.5">
      <figcaption className="flex items-center gap-1.5 text-xs font-bold text-ink-2">
        <PlatformIcon id={props.channel.connectorId} size={11} />
        {props.channel.displayName}
      </figcaption>
      <Render {...props} cutoff={cutoff} />
    </figure>
  );
}
