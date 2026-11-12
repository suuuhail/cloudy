import { PLATFORMS, worstValidationStatus, type Channel, type MediaAssetResponse, type ValidationStatus } from '@cloudclipp/shared';
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { arrayMove, rectSortingStrategy, SortableContext, sortableKeyboardCoordinates, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CloudUpload, Film, GripVertical, ImageIcon, Trash2, Wand2, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useRef, useState, type DragEvent } from 'react';
import { MediaThumb } from '../../components/MediaThumb';
import { ProblemPanel } from '../../components/RouteStates';
import { Button, Chip, IconButton, ProgressRing, Skeleton, Spinner, Tooltip, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { cn } from '../../lib/cn';
import { connectorUi } from '../../lib/connector-ui';
import { riseIn } from '../../lib/motion';
import { qk } from '../../lib/queries';
import type { Tone } from '../../lib/states';
import type { UploadItem } from './uploads';

export interface TrayEntry {
  id: string;
  data: MediaAssetResponse | undefined;
  error: unknown;
  pending: boolean;
}

const STATUS_LOOK: Record<ValidationStatus, { label: string; tone: Tone }> = {
  pass: { label: 'Ready', tone: 'emerald' },
  fixable: { label: 'Fixable', tone: 'amber' },
  blocking: { label: 'Blocked', tone: 'rose' },
};

function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Pre-flight matrix for one asset (ui.md §3.3): rows are channels; pass / fixable / blocking with reasons. */
function PreflightMatrix({ data, channels }: { data: MediaAssetResponse; channels: readonly Channel[] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const fix = useMutation({
    mutationFn: (channelIds: string[]) => api.fixMedia({ params: { id: data.asset.id }, body: { channelIds } }),
    onSuccess: (res) => {
      qc.setQueryData<MediaAssetResponse>(qk.media(data.asset.id), (old) => {
        if (!old) return old;
        const byId = new Map(old.renditions.map((r) => [r.id, r]));
        for (const r of res.renditions) byId.set(r.id, r);
        return { ...old, renditions: [...byId.values()] };
      });
      void qc.invalidateQueries({ queryKey: qk.media(data.asset.id) });
    },
    onError: (err) => toast.problem(err, 'Could not start the fix'),
  });
  const working = data.renditions.filter((r) => r.status === 'pending' || r.status === 'processing');
  const failed = data.renditions.filter((r) => r.status === 'failed');
  const rows = channels.length ? channels : [];

  if (rows.length === 0) return <p className="text-xs text-muted-strong">Pick channels to see pre-flight checks.</p>;
  return (
    <div className="space-y-2">
      <table className="w-full text-left text-xs">
        <caption className="sr-only">Pre-flight checks for {data.asset.originalName ?? 'this file'}</caption>
        <thead className="sr-only">
          <tr>
            <th scope="col">Channel</th>
            <th scope="col">Result</th>
            <th scope="col">Fix</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((ch) => {
            const row = data.validation.find((v) => v.channelId === ch.id);
            const status = row ? worstValidationStatus(row.results) : null;
            const reasons = row?.results.filter((r) => r.status !== 'pass' || r.severity) ?? [];
            const look = status ? STATUS_LOOK[status] : null;
            const ui = connectorUi(ch.connectorId);
            return (
              <tr key={ch.id} className="border-t border-hairline/70 first:border-0">
                <th scope="row" className="py-1.5 pr-2 font-semibold text-ink">
                  <span className="truncate">
                    {ui.short} · {ch.displayName}
                  </span>
                  {row ? <span className="ml-1 font-normal text-muted-strong">as {row.postTypeId}</span> : null}
                </th>
                <td className="py-1.5 pr-2">
                  {look ? (
                    <Tooltip content={reasons.length ? reasons.map((r) => r.message).join(' · ') : 'All checks pass.'}>
                      <span tabIndex={0} className="cc-focus inline-flex rounded-pill [--cc-focus-radius:999px]">
                        <Chip tone={look.tone}>{look.label}</Chip>
                      </span>
                    </Tooltip>
                  ) : (
                    <Chip tone="gray">Not checked</Chip>
                  )}
                </td>
                <td className="py-1.5 text-right">
                  {status === 'fixable' ? (
                    <Button size="sm" variant="soft" icon={<Wand2 size={13} />} loading={fix.isPending && fix.variables?.includes(ch.id)} disabled={working.length > 0} onClick={() => fix.mutate([ch.id])}>
                      Fix for {PLATFORMS[ch.connectorId].name}
                    </Button>
                  ) : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {working.length ? (
        <p className="flex items-center gap-2 rounded-lg bg-cyan-50/80 px-2.5 py-1.5 text-xs font-semibold text-tone-cyan" role="status">
          <Spinner size={13} /> Making {working.map((r) => r.profile).join(', ')} ({working.some((r) => r.status === 'processing') ? 'processing' : 'queued'})…
        </p>
      ) : null}
      {failed.map((r) => (
        <p key={r.id} className="rounded-lg bg-rose-50/80 px-2.5 py-1.5 text-xs text-tone-rose" role="alert">
          {r.profile} failed{r.error ? `: ${r.error}` : ''}
        </p>
      ))}
    </div>
  );
}

function SortableAsset({ entry, index, channels, onRemove }: { entry: TrayEntry; index: number; channels: readonly Channel[]; onRemove: () => void }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: entry.id });
  const a = entry.data?.asset;
  const name = a?.originalName ?? `Media ${index + 1}`;
  return (
    <li ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} className={cn('relative', isDragging && 'z-10')}>
      <motion.div variants={riseIn} initial="hidden" animate="show" className={cn('cc-glass flex flex-col gap-2.5 rounded-control p-2.5', isDragging && 'shadow-lift')}>
      <div className="flex gap-2.5">
        <div className="relative h-20 w-20 shrink-0 overflow-hidden rounded-xl">
          {a ? <MediaThumb assetId={a.id} kind={a.kind} className="h-full w-full" alt={name} /> : <Skeleton className="h-full w-full" />}
          <span className="absolute top-1 left-1 rounded-md bg-ink/75 px-1.5 text-[10px] font-bold text-white">{index + 1}</span>
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-bold text-ink" title={name}>
            {name}
          </p>
          {a ? (
            <p className="cc-tabular flex flex-wrap items-center gap-x-2 text-xs text-ink-2">
              {a.kind === 'video' ? <Film size={12} aria-hidden="true" /> : <ImageIcon size={12} aria-hidden="true" />}
              {a.width && a.height ? `${a.width}×${a.height}` : null}
              {a.durationMs ? <span>{formatDuration(a.durationMs)}</span> : null}
              <span>{formatBytes(a.bytes)}</span>
            </p>
          ) : null}
          {entry.error ? <ProblemPanel compact error={entry.error} /> : null}
        </div>
        <div className="flex shrink-0 flex-col items-center gap-1">
          <button
            ref={setActivatorNodeRef}
            type="button"
            className="cc-focus flex h-8 w-8 cursor-grab touch-none items-center justify-center rounded-lg text-muted-strong hover:bg-white hover:text-ink active:cursor-grabbing"
            aria-label={`Reorder ${name} (position ${index + 1})`}
            {...attributes}
            {...listeners}
          >
            <GripVertical size={16} />
          </button>
          <IconButton size="sm" label={`Remove ${name}`} icon={<Trash2 size={15} strokeWidth={1.75} />} onClick={onRemove} />
        </div>
      </div>
      {entry.data ? <PreflightMatrix data={entry.data} channels={channels} /> : entry.pending ? <Skeleton className="h-8" /> : null}
      </motion.div>
    </li>
  );
}

function UploadTile({ u, onCancel }: { u: UploadItem; onCancel: () => void }) {
  return (
    <motion.li variants={riseIn} initial="hidden" animate="show" exit="exit" className="cc-glass flex items-center gap-3 rounded-control p-2.5">
      <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-xl bg-slate-100">
        {u.previewUrl ? <MediaThumb assetId={null} src={u.previewUrl} kind={u.kind} className="h-full w-full opacity-70" /> : null}
        <span className="absolute inset-0 flex items-center justify-center">
          <ProgressRing value={u.progress} size={36} stroke={3.5} role="progressbar" label={`Uploading ${u.name}`} />
        </span>
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-bold text-ink">{u.name}</p>
        {u.error ? (
          <p className="text-xs text-tone-rose" role="alert">
            {u.error}
          </p>
        ) : (
          <p className="cc-tabular text-xs text-ink-2">{u.progress >= 1 ? 'Checking the file…' : `Uploading ${Math.round(u.progress * 100)}%`}</p>
        )}
      </div>
      <IconButton size="sm" label={u.error ? `Dismiss ${u.name}` : `Cancel upload of ${u.name}`} icon={<X size={15} />} onClick={onCancel} />
    </motion.li>
  );
}

/**
 * Media dropzone and tray (ui.md §3.3): drag and drop or click; upload progress; thumbnails
 * reorderable (carousels); a pre-flight matrix per asset with fix buttons.
 */
export function MediaTray({
  entries,
  uploads,
  channels,
  onFiles,
  onCancelUpload,
  onReorder,
  onRemove,
}: {
  entries: readonly TrayEntry[];
  uploads: readonly UploadItem[];
  channels: readonly Channel[];
  onFiles: (files: File[]) => void;
  onCancelUpload: (key: string) => void;
  onReorder: (ids: string[]) => void;
  onRemove: (id: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length) onFiles(files);
  };
  const onDragEnd = (e: DragEndEvent) => {
    const from = entries.findIndex((x) => x.id === e.active.id);
    const to = entries.findIndex((x) => x.id === e.over?.id);
    if (from < 0 || to < 0 || from === to) return;
    onReorder(arrayMove(entries.map((x) => x.id), from, to));
  };

  return (
    <div className="space-y-3">
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={onDrop}
        className={cn(
          'flex flex-col items-center justify-center gap-2 rounded-card border-2 border-dashed px-4 py-6 text-center transition-colors',
          over ? 'border-tone-violet bg-violet-50/70' : 'border-slate-300/80 bg-white/45',
        )}
      >
        <span className="cc-accent-bg flex h-11 w-11 items-center justify-center rounded-2xl text-white shadow-lg shadow-violet-500/25" aria-hidden="true">
          <CloudUpload size={21} strokeWidth={1.9} />
        </span>
        <p className="text-sm font-semibold text-ink">Drop images or videos here</p>
        <p className="text-xs text-ink-2">JPEG, PNG, WebP, HEIC up to 30 MB · MP4, MOV, WebM up to 2 GB</p>
        <Button size="sm" variant="soft" onClick={() => inputRef.current?.click()}>
          Choose files
        </Button>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept="image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif,video/mp4,video/quicktime,video/webm"
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = '';
            if (files.length) onFiles(files);
          }}
        />
      </div>

      {uploads.length ? (
        <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2" aria-label="Uploads">
          <AnimatePresence initial={false}>
            {uploads.map((u) => (
              <UploadTile key={u.key} u={u} onCancel={() => onCancelUpload(u.key)} />
            ))}
          </AnimatePresence>
        </ul>
      ) : null}

      {entries.length ? (
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
          <SortableContext items={entries.map((x) => x.id)} strategy={rectSortingStrategy}>
            <ul className="grid grid-cols-1 gap-3 xl:grid-cols-2" aria-label="Attached media, in posting order">
              {entries.map((entry, i) => (
                <SortableAsset key={entry.id} entry={entry} index={i} channels={channels} onRemove={() => onRemove(entry.id)} />
              ))}
            </ul>
          </SortableContext>
        </DndContext>
      ) : null}
    </div>
  );
}
