import type { MediaListItem, MediaUse } from '@cloudclipp/shared';
import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Archive, CalendarClock, Eraser, Film, HardDrive, ImageIcon, Images, Timer, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { MediaThumb } from '../../components/MediaThumb';
import { PageHeader } from '../../components/PageHeader';
import { Button, buttonClass, Chip, ConfirmDialog, EmptyState, Field, GlassPanel, Input, PanelTitle, Segmented, Select, Switch, useToast } from '../../components/ui';
import { RemoveCampaignFiles } from '../campaigns/CampaignCleanUp';
import type { Tone } from '../../lib/states';
import { api, ApiError } from '../../lib/api';
import { cn } from '../../lib/cn';
import { mediaListQuery, qk } from '../../lib/queries';
import { useTimeZone } from '../../lib/session';
import { formatDateTime } from '../../lib/time';

const MB = 1024 * 1024;

function size(bytes: number): string {
  if (bytes >= 1024 * MB) return `${(bytes / (1024 * MB)).toFixed(1)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(bytes >= 10 * MB ? 0 : 1)} MB`;
  return bytes > 0 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : '0 MB';
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** What an upload takes on the server: the file plus its fixed copies (0 once removed). */
function footprint(item: MediaListItem): number {
  return item.use === 'freed' ? 0 : item.bytes + item.copiesBytes;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

const USE_LOOK: Record<MediaUse, { tone: Tone; text: (item: MediaListItem) => string }> = {
  unused: { tone: 'emerald', text: () => 'Not in any post' },
  in_use: { tone: 'amber', text: () => 'In a post not sent yet' },
  kept: { tone: 'slate', text: (item) => (item.posts > 0 ? `Kept for ${plural(item.posts, 'past post')}` : 'Kept for a past post') },
  freed: { tone: 'violet', text: () => 'Removed from the server; its posts keep their record' },
};

/** The thumbnail loads only once its row scrolls near the screen (a page can list hundreds of videos). */
function LazyThumb({ item, label }: { item: MediaListItem; label: string }) {
  const ref = useRef<HTMLAnchorElement>(null);
  if (item.use === 'freed') {
    return (
      <span className="block h-16 w-12 shrink-0 overflow-hidden rounded-xl">
        <MediaThumb assetId={null} className="h-16 w-12" />
      </span>
    );
  }
  return <LazyThumbLink item={item} label={label} linkRef={ref} />;
}

function LazyThumbLink({ item, label, linkRef: ref }: { item: MediaListItem; label: string; linkRef: RefObject<HTMLAnchorElement | null> }) {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (seen || !el) return undefined;
    if (typeof IntersectionObserver === 'undefined') {
      setSeen(true);
      return undefined;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setSeen(true);
          io.disconnect();
        }
      },
      { rootMargin: '300px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [seen]);
  return (
    <a
      ref={ref}
      href={item.contentUrl}
      target="_blank"
      rel="noopener noreferrer"
      className="cc-focus block h-16 w-12 shrink-0 overflow-hidden rounded-xl bg-slate-200/70 [--cc-focus-radius:12px]"
      title="Open the file in a new tab"
      aria-label={`Open ${label} in a new tab`}
    >
      {seen ? <MediaThumb assetId={item.id} kind={item.kind} className="h-16 w-12" /> : null}
    </a>
  );
}

function MediaRow({ item, onDelete, onFree, campaignName }: { item: MediaListItem; onDelete: () => void; onFree: () => void; campaignName: (id: string) => string | null }) {
  const tz = useTimeZone();
  const look = USE_LOOK[item.use];
  const name = item.originalName ?? (item.kind === 'video' ? 'Video' : 'Image');
  const facts = [
    item.width && item.height ? `${item.width}×${item.height}` : null,
    item.durationMs !== null ? duration(item.durationMs) : null,
    `uploaded ${formatDateTime(item.createdAt, tz)}`,
  ].filter((x): x is string => x !== null);
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
      <LazyThumb item={item} label={name} />
      <div className="min-w-0 flex-1 basis-56">
        <p className="flex items-center gap-1.5 text-sm font-bold text-ink">
          {item.kind === 'video' ? <Film size={14} className="shrink-0 text-ink-2" aria-hidden="true" /> : <ImageIcon size={14} className="shrink-0 text-ink-2" aria-hidden="true" />}
          <span className="truncate">{name}</span>
        </p>
        <p className="truncate text-xs text-muted-strong">{facts.join(' · ')}</p>
        <div className="mt-1 flex flex-wrap gap-1">
          <Chip tone={look.tone}>{look.text(item)}</Chip>
          {item.freeRequested ? <Chip tone="rose">Removed once its posts finish</Chip> : null}
          {item.campaignIds.map((id) => {
            const n = campaignName(id);
            return n ? (
              <Chip key={id} tone="cyan">
                {n}
              </Chip>
            ) : null;
          })}
        </div>
      </div>
      <div className="flex w-full items-center justify-end gap-3 sm:w-auto">
        <div className="min-w-28 text-right">
          <p className="text-sm font-bold text-ink">{size(footprint(item))}</p>
          <p className="text-xs text-ink-2">
            {item.use === 'freed' ? `was ${size(item.bytes + item.copiesBytes)}` : item.copies > 0 ? `with ${plural(item.copies, 'fixed copy', 'fixed copies')}` : 'no fixed copies'}
          </p>
        </div>
        <div className="flex w-24 justify-end">
          {item.use === 'unused' ? (
            <Button variant="ghost" size="sm" icon={<Trash2 size={15} />} onClick={onDelete} className="text-tone-rose" aria-label={`Delete ${name}`}>
              Delete
            </Button>
          ) : item.use === 'kept' ? (
            <Button variant="ghost" size="sm" icon={<Eraser size={15} />} onClick={onFree} className="text-tone-rose" aria-label={`Remove ${name} from the server`}>
              Remove
            </Button>
          ) : null}
        </div>
      </div>
    </li>
  );
}

function StorageSummary({ usedBytes, limitMb, groups }: { usedBytes: number; limitMb: number | null; groups: Record<MediaUse, { n: number; bytes: number }> }) {
  const pct = limitMb === null ? 0 : limitMb === 0 ? (usedBytes > 0 ? 100 : 0) : Math.min(100, (usedBytes / (limitMb * MB)) * 100);
  return (
    <GlassPanel as="section" aria-labelledby="media-storage-title">
      <PanelTitle icon={<HardDrive size={16} strokeWidth={2} className="text-tone-violet" aria-hidden="true" />}>
        <span id="media-storage-title">Storage on the server</span>
      </PanelTitle>
      <p className="text-sm text-ink-2">
        <span className="font-bold text-ink">{size(usedBytes)}</span>
        {limitMb === null ? ' used · no limit' : ` of ${size(limitMb * MB)} used`}
      </p>
      {limitMb !== null ? (
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-pill bg-slate-200/80" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-label="Storage used">
          <div className={cn('h-full rounded-pill', pct >= 90 ? 'bg-tone-rose' : pct >= 70 ? 'bg-tone-amber' : 'bg-tone-emerald')} style={{ width: `${pct}%` }} />
        </div>
      ) : null}
      <div className="mt-3 flex flex-wrap gap-1.5">
        <Chip tone="emerald" icon={<Trash2 size={12} aria-hidden="true" />}>
          Can delete: {plural(groups.unused.n, 'file')} · {size(groups.unused.bytes)}
        </Chip>
        <Chip tone="amber" icon={<CalendarClock size={12} aria-hidden="true" />}>
          In posts not sent yet: {plural(groups.in_use.n, 'file')} · {size(groups.in_use.bytes)}
        </Chip>
        <Chip tone="slate" icon={<Archive size={12} aria-hidden="true" />}>
          Kept for past posts: {plural(groups.kept.n, 'file')} · {size(groups.kept.bytes)}
        </Chip>
        {groups.freed.n > 0 ? (
          <Chip tone="violet" icon={<Eraser size={12} aria-hidden="true" />}>
            Removed, record kept: {plural(groups.freed.n, 'file')}
          </Chip>
        ) : null}
      </div>
      <p className="mt-3 text-xs text-ink-2">
        Each upload is kept with the fixed copies Cloudy made for posting. You can delete files no post uses, and remove the files of past posts: the posts keep their record and link. A file in a post
        that is not sent yet stays until that post is finished.
      </p>
    </GlassPanel>
  );
}

type Show = 'unused' | 'kept' | 'all';
type Order = 'newest' | 'largest';

/**
 * How long files stay (ADR 0019 §3): files of finished posts are removed this many days after
 * their last post finished, unused uploads this many days after upload. 0: never.
 */
function KeepDaysPanel({ keepDays }: { keepDays: number }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [days, setDays] = useState(String(keepDays > 0 ? keepDays : 30));
  const [on, setOn] = useState(keepDays > 0);
  useEffect(() => {
    setDays(String(keepDays > 0 ? keepDays : 30));
    setOn(keepDays > 0);
  }, [keepDays]);
  const n = Number(days);
  const valid = Number.isInteger(n) && n >= 1 && n <= 365;
  const wanted = on ? n : 0;
  const save = useMutation({
    mutationFn: (keep: number) => api.putMediaSettings({ body: { keepDays: keep } }),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: qk.mediaList });
      toast.success('Saved', res.keepDays > 0 ? `Files are removed ${plural(res.keepDays, 'day')} after their last post finished.` : 'Files are never removed by themselves.');
    },
    onError: (err) => toast.problem(err, 'Could not save'),
  });
  const changed = on ? !valid || n !== keepDays : keepDays !== 0;
  return (
    <GlassPanel as="section" aria-labelledby="media-keep-title">
      <PanelTitle icon={<Timer size={16} strokeWidth={2} className="text-tone-amber" aria-hidden="true" />}>
        <span id="media-keep-title">Remove files automatically</span>
      </PanelTitle>
      <div className="flex flex-wrap items-end gap-4">
        <Switch checked={on} onCheckedChange={setOn} label={on ? 'On' : 'Never'} description={on ? 'Cloudy removes old files once a day' : 'Files stay until you remove them'} />
        {on ? (
          <Field label="After (days)" hint="1 to 365. 30 unless you change it.">
            <Input type="number" min={1} max={365} value={days} onChange={(e) => setDays(e.target.value)} className="w-28" />
          </Field>
        ) : null}
        <Button variant="secondary" size="sm" disabled={!changed || (on && !valid) || save.isPending} onClick={() => save.mutate(wanted)}>
          Save
        </Button>
      </div>
      <p className="mt-3 text-xs text-ink-2">
        {on && valid
          ? `The file of a post is removed ${plural(n, 'day')} after the last post that has it finished (posted, failed, missed or cancelled); the post keeps its record and link. An upload no post uses is deleted ${plural(n, 'day')} after it was uploaded. Files of posts not sent yet always stay.`
          : on
            ? 'Enter a number of days from 1 to 365.'
            : 'Nothing is removed by itself. You can still delete or remove files here by hand.'}
      </p>
    </GlassPanel>
  );
}

/**
 * The Media page: every upload this workspace keeps on the server, with its fixed copies; delete
 * the ones no post uses (DELETE /api/media/:id), remove the files of past posts (ADR 0018), remove
 * a whole campaign's files (ADR 0019 §2), and choose how long files stay (ADR 0019 §3).
 */
export function MediaScreen() {
  const { data } = useSuspenseQuery(mediaListQuery);
  const qc = useQueryClient();
  const toast = useToast();
  const [campaignId, setCampaignId] = useState('');
  const campaignNames = useMemo(() => new Map(data.campaigns.map((c) => [c.id, c.removed ? `${c.name} (removed)` : c.name])), [data.campaigns]);
  const chosen = data.campaigns.find((c) => c.id === campaignId) ?? null;
  const inScope = useMemo(() => (chosen ? data.items.filter((i) => i.campaignIds.includes(chosen.id)) : data.items), [data.items, chosen]);
  const groups = useMemo(() => {
    const g: Record<MediaUse, { n: number; bytes: number }> = { unused: { n: 0, bytes: 0 }, in_use: { n: 0, bytes: 0 }, kept: { n: 0, bytes: 0 }, freed: { n: 0, bytes: 0 } };
    for (const item of data.items) {
      g[item.use].n += 1;
      g[item.use].bytes += footprint(item);
    }
    return g;
  }, [data.items]);
  const [show, setShow] = useState<Show>(() => (data.items.some((i) => i.use === 'unused') ? 'unused' : 'all'));
  const [order, setOrder] = useState<Order>('newest');
  const [deleting, setDeleting] = useState<MediaListItem | null>(null);
  const [freeing, setFreeing] = useState<MediaListItem | null>(null);
  const [deletingAll, setDeletingAll] = useState(false);

  const shown = useMemo(() => {
    const list = show === 'all' ? [...inScope] : inScope.filter((i) => i.use === show);
    if (order === 'largest') list.sort((a, b) => footprint(b) - footprint(a));
    return list;
  }, [inScope, show, order]);
  const unused = useMemo(() => data.items.filter((i) => i.use === 'unused'), [data.items]);
  const scopeCount = (use: MediaUse) => inScope.filter((i) => i.use === use).length;

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: qk.mediaList });
    void qc.invalidateQueries({ queryKey: qk.me });
    void qc.invalidateQueries({ queryKey: qk.users });
  };

  const removeOne = useMutation({
    mutationFn: (item: MediaListItem) => api.deleteMedia({ params: { id: item.id } }),
    onSuccess: (_res, item) => {
      toast.success('Deleted', `${size(footprint(item))} freed on the server.`);
      setDeleting(null);
      refresh();
    },
    onError: (err) => {
      toast.problem(err, 'Could not delete the file');
      setDeleting(null);
      refresh();
    },
  });

  const freeOne = useMutation({
    mutationFn: (item: MediaListItem) => api.freeMedia({ params: { id: item.id } }),
    onSuccess: (_res, item) => {
      toast.success('File removed', `${size(footprint(item))} freed on the server. Its posts keep their record.`);
      setFreeing(null);
      refresh();
    },
    onError: (err) => {
      toast.problem(err, 'Could not remove the file');
      setFreeing(null);
      refresh();
    },
  });

  // One request per file, in turn, through the same delete as a single file: each keeps its rules.
  const removeAll = useMutation({
    mutationFn: async (items: readonly MediaListItem[]) => {
      let done = 0;
      let freed = 0;
      const failed: string[] = [];
      for (const item of items) {
        try {
          await api.deleteMedia({ params: { id: item.id } });
          done += 1;
          freed += footprint(item);
        } catch (err) {
          failed.push(err instanceof ApiError ? (err.detail ?? err.title) : 'The request failed.');
        }
      }
      return { done, freed, failed };
    },
    onSuccess: ({ done, freed, failed }) => {
      setDeletingAll(false);
      refresh();
      if (failed.length === 0) toast.success(`Deleted ${plural(done, 'file')}`, `${size(freed)} freed on the server.`);
      else toast.problem(new Error(failed[0]), `Deleted ${done}, could not delete ${failed.length}`);
    },
  });

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <PageHeader
        eyebrow="Storage"
        title="Media"
        actions={
          chosen ? (
            <RemoveCampaignFiles campaignId={chosen.id} name={chosen.name} />
          ) : unused.length > 0 ? (
            <Button variant="secondary" icon={<Trash2 size={16} />} onClick={() => setDeletingAll(true)} className="text-tone-rose">
              Delete all unused ({size(groups.unused.bytes)})
            </Button>
          ) : null
        }
      />
      <StorageSummary usedBytes={data.storage.usedBytes} limitMb={data.storage.limitMb} groups={groups} />
      <KeepDaysPanel keepDays={data.retention.keepDays} />
      <GlassPanel as="section" aria-labelledby="media-list-title">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
          <PanelTitle icon={<Images size={16} strokeWidth={2} className="text-tone-cyan" aria-hidden="true" />}>
            <span id="media-list-title">Your uploads</span>
          </PanelTitle>
          <div className="flex flex-wrap items-center gap-2">
            {data.campaigns.length > 0 ? (
              <Select
                aria-label="Campaign"
                value={campaignId}
                onValueChange={setCampaignId}
                className="h-8 text-xs"
                options={[{ value: '', label: 'Every campaign' }, ...data.campaigns.map((c) => ({ value: c.id, label: campaignNames.get(c.id) ?? c.name }))]}
              />
            ) : null}
            <Segmented<Show>
              label="Which files"
              size="sm"
              value={show}
              onValueChange={setShow}
              options={[
                { value: 'unused', label: `Can delete (${scopeCount('unused')})` },
                { value: 'kept', label: `Past posts (${scopeCount('kept')})` },
                { value: 'all', label: `All (${inScope.length})` },
              ]}
            />
            <Segmented<Order>
              label="Order"
              size="sm"
              value={order}
              onValueChange={setOrder}
              options={[
                { value: 'newest', label: 'Newest' },
                { value: 'largest', label: 'Largest' },
              ]}
            />
          </div>
        </div>
        {chosen ? (
          <p className="mb-2 text-xs text-ink-2">
            Showing the files of {campaignNames.get(chosen.id)}. <span className="font-semibold">Remove this campaign&rsquo;s files</span> cancels its posts not sent yet and removes its files from
            the server; posts already live keep their record and link.
          </p>
        ) : null}
        {data.more ? <p className="mb-2 text-xs text-ink-2">Showing the newest {data.items.length} of {data.total.count} uploads.</p> : null}
        {data.items.length === 0 ? (
          <EmptyState
            compact
            icon={<Images size={22} />}
            title="No media yet"
            action={
              <Link to="/compose" className={buttonClass({ variant: 'secondary', size: 'sm' })}>
                Open Compose
              </Link>
            }
          >
            Files you upload in Compose are kept here until you delete them.
          </EmptyState>
        ) : shown.length === 0 ? (
          <EmptyState compact icon={<Archive size={22} />} title="Nothing here">
            {show === 'unused' ? 'Every file here is in a post.' : show === 'kept' ? 'No file of a past post is kept.' : 'No files.'} Switch to All to see every file.
          </EmptyState>
        ) : (
          <ul className="divide-y divide-hairline">
            {shown.map((item) => (
              <MediaRow key={item.id} item={item} onDelete={() => setDeleting(item)} onFree={() => setFreeing(item)} campaignName={(id) => campaignNames.get(id) ?? null} />
            ))}
          </ul>
        )}
      </GlassPanel>

      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        onConfirm={() => deleting && removeOne.mutate(deleting)}
        title={`Delete ${deleting?.originalName ?? 'this file'}?`}
        body={`It is removed from your server with its fixed copies, freeing ${size(deleting ? footprint(deleting) : 0)}. This cannot be undone.`}
        confirmLabel="Delete for good"
        tone="danger"
        busy={removeOne.isPending}
      />
      <ConfirmDialog
        open={freeing !== null}
        onClose={() => setFreeing(null)}
        onConfirm={() => freeing && freeOne.mutate(freeing)}
        title={`Remove ${freeing?.originalName ?? 'this file'} from the server?`}
        body={`Its file and fixed copies are removed, freeing ${size(freeing ? footprint(freeing) : 0)}. The ${plural(freeing?.posts ?? 0, 'post')} that had it keep their record and live link, but cannot be posted again from Cloudy. This cannot be undone.`}
        confirmLabel="Remove the file"
        tone="danger"
        busy={freeOne.isPending}
      />
      <ConfirmDialog
        open={deletingAll}
        onClose={() => setDeletingAll(false)}
        onConfirm={() => removeAll.mutate(unused)}
        title={`Delete ${plural(unused.length, 'unused file')}?`}
        body={`Every file no post uses is removed from your server with its fixed copies, freeing about ${size(groups.unused.bytes)}. This cannot be undone.`}
        confirmLabel="Delete them for good"
        tone="danger"
        busy={removeAll.isPending}
      />
    </div>
  );
}
