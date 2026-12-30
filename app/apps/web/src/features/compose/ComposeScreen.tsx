import { targetResultSchema, videoProbeSchema, type Channel, type CreatePieceResponse, type MediaAssetResponse, type PieceDetailResponse, type TargetResult } from '@cloudclipp/shared';
import { useMutation, useQueries, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { CalendarDays, CheckCircle2, Eye, FlaskConical, HardDriveDownload, ListChecks, PenLine, Rocket, RotateCcw, SquarePen } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { CampaignField } from '../../components/CampaignField';
import { ChannelAvatar, channelLabel } from '../../components/ChannelAvatar';
import { PlatformIcon } from '../../components/PlatformIcon';
import { buttonClass, Dialog, GlassPanel, Input, PanelTitle, StateChip, Switch, TabPanel, Tabs, Textarea, useToast } from '../../components/ui';
import { api, ApiError } from '../../lib/api';
import { connectorUi } from '../../lib/connector-ui';
import { EMPTY_DOC } from '../../lib/doc';
import { channelsQuery, mediaQuery, pieceQuery, qk } from '../../lib/queries';
import { useGuest, useTimeZone } from '../../lib/session';
import { formatDateTime, formatTime, fromZoneInputs } from '../../lib/time';
import { useNow } from '../../lib/use-now';
import { ChannelPicker } from './ChannelPicker';
import { Counters } from './Counters';
import {
  clearStoredDraft,
  draftFromPiece,
  draftStorageKey,
  effectiveText,
  emptyDraft,
  hasPostTypeSetting,
  isMeaningful,
  loadStoredDraft,
  newTarget,
  saveStoredDraft,
  scheduleFor,
  suggestPostType,
  toCreateBody,
  toPatchBody,
  type AssetBrief,
  type ComposeDraft,
  type ScheduleMode,
  type TargetDraft,
} from './draft';
import { Editor, type EditorHandle } from './Editor';
import { collectIssues, EDITOR_ID, hasBlocking, overrideId, PICKER_ID, type Issue, type MediaInfo } from './issues';
import { IssuesPanel } from './IssuesPanel';
import { MediaTray, type TrayEntry } from './MediaTray';
import { ChannelPreview } from './Previews';
import { ScheduleBar } from './ScheduleBar';
import { validateSettings } from './schema-form';
import { SettingsForm } from './SettingsForm';
import { useMediaUploads } from './uploads';
import { PageHeader } from '../../components/PageHeader';

const AUTOSAVE_MS = 2000;
const TABS_ID = 'compose-tabs';

type Outcome = { kind: 'launch' | 'draft'; created?: CreatePieceResponse; edited?: PieceDetailResponse };

function initialState(base: ComposeDraft, storageKey: string, piece: PieceDetailResponse | undefined, channels: readonly Channel[]): { draft: ComposeDraft; base: ComposeDraft; restoredAt: number | null } {
  const stored = loadStoredDraft(storageKey);
  const newer = stored && (!piece || stored.savedAt > Date.parse(piece.piece.updatedAt));
  if (stored && newer && isMeaningful(stored.draft)) {
    const ids = new Set(channels.map((c) => c.id));
    const d = stored.draft;
    return { base, restoredAt: stored.savedAt, draft: { ...d, channelIds: d.channelIds.filter((id) => ids.has(id)) } };
  }
  return { base, draft: base, restoredAt: null };
}

/**
 * Compose (ui.md §3.3): channel chips, shared editor, per-channel tabs, media, schedule, previews, issues.
 * For a guest of the demo (ADR 0023): text only, so without media, campaign and platform settings.
 */
export function ComposeScreen({ pieceId }: { pieceId?: string }) {
  const tz = useTimeZone();
  const guest = useGuest();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const now = useNow(15_000);
  const channels = useSuspenseQuery(channelsQuery).data.items;
  const pieceQ = useQuery({ ...pieceQuery(pieceId ?? '00000000-0000-4000-8000-000000000000'), enabled: Boolean(pieceId), refetchOnWindowFocus: false });
  const piece = pieceId ? pieceQ.data : undefined;
  const storageKey = draftStorageKey(pieceId, guest !== null);
  // A visitor wants to see a post go out, not to wait half an hour for it.
  const startMode: ScheduleMode = guest ? 'now' : 'at';
  const blankDraft = () => emptyDraft(tz, startMode);
  const savedDraft = () => (piece ? draftFromPiece(piece, tz, Date.now(), startMode) : blankDraft());

  const [init] = useState(() => initialState(savedDraft(), storageKey, piece, channels));
  const [draft, setDraft] = useState<ComposeDraft>(init.draft);
  const [tab, setTab] = useState<string>('shared');
  const [savedAt, setSavedAt] = useState<number | null>(init.restoredAt);
  const [serverResults, setServerResults] = useState<TargetResult[]>([]);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [burst, setBurst] = useState(0);
  const [fixing, setFixing] = useState<string | null>(null);
  // Field errors show once a field is touched, or for everything after jumping from the issues panel.
  const [touched, setTouched] = useState<ReadonlySet<string>>(() => new Set());
  const [showAllErrors, setShowAllErrors] = useState(Boolean(pieceId));
  const editorRef = useRef<EditorHandle>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  // ------------------------------------------------------------------ autosave (local, every 2 s)
  const dirty = useRef(false);
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    dirty.current = true;
    setServerResults([]);
  }, [draft]);
  useEffect(() => {
    const t = window.setInterval(() => {
      if (!dirty.current) return;
      dirty.current = false;
      if (saveStoredDraft(storageKey, draftRef.current)) setSavedAt(Date.now());
    }, AUTOSAVE_MS);
    return () => window.clearInterval(t);
  }, [storageKey]);

  const reset = (to: ComposeDraft) => {
    setDraft(to);
    editorRef.current?.setDoc(to.doc);
    setTab('shared');
    setServerResults([]);
    clearStoredDraft(storageKey);
    dirty.current = false;
    setSavedAt(null);
  };

  const restoredToast = useRef(false);
  useEffect(() => {
    if (init.restoredAt === null || restoredToast.current) return;
    restoredToast.current = true;
    toast.show({ level: 'info', title: 'Restored your unsaved draft', detail: `From ${formatTime(init.restoredAt, tz)} on this device.`, action: { label: 'Discard it', onClick: () => reset(init.base) }, duration: 9000 });
    // eslint-style: run once
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ------------------------------------------------------------------ media
  const mediaQs = useQueries({ queries: draft.assetIds.map((id) => mediaQuery(id)) });
  const entries: TrayEntry[] = draft.assetIds.map((id, i) => ({ id, data: mediaQs[i]?.data, error: mediaQs[i]?.error ?? null, pending: mediaQs[i]?.isPending ?? true }));
  const mediaInfos: MediaInfo[] = entries.flatMap((e) => {
    const a = e.data?.asset;
    if (!a) return [];
    const video = a.kind === 'video' ? videoProbeSchema.safeParse(a.probe) : null;
    return [{ id: a.id, kind: a.kind, bytes: a.bytes, name: a.originalName ?? 'media', validation: e.data?.validation ?? [], video: video?.success ? video.data : null }];
  });
  const briefs: AssetBrief[] = mediaInfos.map((m) => ({ id: m.id, kind: m.kind, bytes: m.bytes }));
  const kindsSig = briefs.map((b) => `${b.id}:${b.kind}`).join(',');

  const uploads = useMediaUploads((res: MediaAssetResponse) => setDraft((d) => (d.assetIds.includes(res.asset.id) ? d : { ...d, assetIds: [...d.assetIds, res.asset.id] })));

  // Suggest each channel's post type from the media until the owner picks one.
  useEffect(() => {
    setDraft((d) => {
      let changed = false;
      const targets = { ...d.targets };
      for (const id of d.channelIds) {
        const ch = channels.find((c) => c.id === id);
        const t = targets[id];
        if (!ch || !t || t.postTypeTouched || !hasPostTypeSetting(ch.connectorId)) continue;
        const s = suggestPostType(ch.connectorId, briefs);
        if (s && s !== t.settings.postType) {
          targets[id] = { ...t, settings: { ...t.settings, postType: s } };
          changed = true;
        }
      }
      return changed ? { ...d, targets } : d;
    });
  }, [kindsSig, draft.channelIds.join(','), channels]); // eslint-disable-line react-hooks/exhaustive-deps

  const fixMedia = useMutation({
    mutationFn: ({ assetId, channelId }: { assetId: string; channelId: string }) => api.fixMedia({ params: { id: assetId }, body: { channelIds: [channelId] } }),
    onMutate: ({ assetId, channelId }) => setFixing(`${assetId}:${channelId}`),
    onSettled: (_r, _e, { assetId }) => {
      setFixing(null);
      void qc.invalidateQueries({ queryKey: qk.media(assetId) });
    },
    onError: (err) => toast.problem(err, 'Could not start the fix'),
  });

  // ------------------------------------------------------------------ derived
  const selected = draft.channelIds.map((id) => channels.find((c) => c.id === id)).filter((c): c is Channel => Boolean(c));
  const scheduledAt = draft.schedule.mode === 'at' ? fromZoneInputs(draft.schedule.date, draft.schedule.time, tz) : null;
  const issues = useMemo(
    () => collectIssues({ draft, channels, media: mediaInfos, uploading: uploads.busy, scheduledAt, now, serverResults, guest }),
    // mediaInfos is derived from the queries; its signature covers it
    [draft, channels, mediaQs.map((q) => q.dataUpdatedAt).join(','), uploads.busy, scheduledAt?.getTime(), now, serverResults, guest], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const blocked = hasBlocking(issues);
  const scheduleNotes = selected.flatMap((ch) => {
    const line = connectorUi(ch.connectorId).publishMode?.({ settings: draft.targets[ch.id]?.settings ?? {}, scheduleMode: draft.schedule.mode, videos: [] });
    return line ? [`${connectorUi(ch.connectorId).short} · ${ch.displayName}: ${line}`] : [];
  });

  // ------------------------------------------------------------------ editing
  const update = (fn: (d: ComposeDraft) => ComposeDraft) => setDraft(fn);
  const patchTarget = (channelId: string, fn: (t: TargetDraft) => TargetDraft) =>
    update((d) => {
      const t = d.targets[channelId];
      return t ? { ...d, targets: { ...d.targets, [channelId]: fn(t) } } : d;
    });

  const toggleChannel = (id: string, on: boolean) => {
    const ch = channels.find((c) => c.id === id);
    if (!ch) return;
    update((d) => {
      const channelIds = on ? [...d.channelIds.filter((x) => x !== id), id] : d.channelIds.filter((x) => x !== id);
      const targets = on && !d.targets[id] ? { ...d.targets, [id]: newTarget(ch, briefs) } : d.targets;
      return { ...d, channelIds, targets };
    });
    if (!on && tab === id) setTab('shared');
  };

  const setSetting = (channelId: string, key: string, value: unknown) => {
    setTouched((prev) => (prev.has(`${channelId}:${key}`) ? prev : new Set(prev).add(`${channelId}:${key}`)));
    patchTarget(channelId, (t) => {
      const settings = { ...t.settings };
      if (value === undefined) delete settings[key];
      else settings[key] = value;
      return { ...t, settings, postTypeTouched: key === 'postType' ? true : t.postTypeTouched };
    });
  };

  const jump = (i: Issue) => {
    setShowAllErrors(true);
    const focusId = i.focusId;
    if (focusId === EDITOR_ID || focusId === PICKER_ID) setTab('shared');
    else if (i.channelId && draft.channelIds.includes(i.channelId) && (!focusId || focusId.startsWith('field-') || focusId.startsWith('override-'))) setTab(i.channelId);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const el = focusId ? document.getElementById(focusId) : document.getElementById(`${TABS_ID}-panel-${i.channelId ?? 'shared'}`);
        if (!el) return;
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        const target = el.matches('input,textarea,select,button,[contenteditable="true"],[tabindex]') ? el : el.querySelector<HTMLElement>('input,textarea,select,button,[contenteditable="true"]');
        (target ?? el).focus({ preventScroll: true });
      }),
    );
  };

  // ------------------------------------------------------------------ submit
  const submit = useMutation({
    mutationFn: async (kind: 'launch' | 'draft'): Promise<Outcome> => {
      const schedule = scheduleFor(draft, tz, kind);
      if (!schedule) throw new ApiError({ type: 'about:blank', title: 'Pick a valid date and time', status: 0 });
      if (pieceId && piece) return { kind, edited: await api.patchPiece({ params: { id: pieceId }, body: toPatchBody(draft, schedule, piece.piece.contentVersion) }) };
      return { kind, created: await api.createPiece({ body: toCreateBody(draft, schedule) }) };
    },
    onSuccess: (res) => {
      clearStoredDraft(storageKey);
      dirty.current = false;
      void qc.invalidateQueries({ queryKey: qk.deliveriesRoot });
      if (pieceId) void qc.invalidateQueries({ queryKey: qk.piece(pieceId) });
      if (res.kind === 'launch') setBurst((b) => b + 1);
      if (res.kind === 'draft' && res.created && !pieceId) {
        toast.success('Draft saved', 'Keep editing: changes now update this draft.');
        void navigate({ to: '/compose', search: { pieceId: res.created.piece.id }, replace: true });
        return;
      }
      setOutcome(res);
    },
    onError: (err) => {
      if (err instanceof ApiError) {
        const parsed = z.array(targetResultSchema).safeParse((err.problem as Record<string, unknown>).results);
        if (parsed.success) setServerResults(parsed.data);
      }
      toast.problem(err, 'Launch failed');
    },
  });

  const onSaveDraft = () => {
    if (draft.channelIds.length === 0) {
      toast.info('Pick at least one channel', 'Drafts on the server belong to channels. Your text is kept on this device meanwhile.');
      return;
    }
    submit.mutate('draft');
  };

  // ------------------------------------------------------------------ render
  const formAssets = mediaInfos.map((m) => ({ id: m.id, kind: m.kind, name: m.name }));
  const tabItems = [
    { value: 'shared', label: 'Shared', icon: <PenLine size={14} aria-hidden="true" /> },
    ...selected.map((ch) => {
      const n = issues.filter((i) => i.channelId === ch.id && i.severity === 'blocking').length;
      return {
        value: ch.id,
        label: ch.displayName,
        icon: <PlatformIcon id={ch.connectorId} size={11} />,
        badge: n ? (
          <span className="ml-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-tone-rose px-1 text-[10px] font-bold text-white" aria-label={`${n} blocking`}>
            {n}
          </span>
        ) : null,
      };
    }),
  ];
  const activeChannel = selected.find((c) => c.id === tab) ?? null;
  const results: { channelId: string; deliveryId: string | null }[] = outcome?.created ? outcome.created.results : (outcome?.edited?.deliveries.map((d) => ({ channelId: d.channel.id, deliveryId: d.id })) ?? []);

  return (
    <div className="mx-auto max-w-7xl space-y-5">
      <PageHeader
        eyebrow={pieceId ? 'Edit post' : 'Launch pad'}
        title="Compose"
        actions={
          <>
          <p className="flex items-center gap-1.5 text-xs text-ink-2" title="Drafts autosave on this device every 2 seconds">
            <HardDriveDownload size={14} aria-hidden="true" />
            {savedAt ? `Saved on this device · ${formatTime(savedAt, tz)}` : 'Autosaves on this device'}
          </p>
          {isMeaningful(draft) ? (
            <button type="button" onClick={() => reset(savedDraft())} className="cc-focus inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-bold text-ink-2 hover:bg-white/70 hover:text-ink">
              <RotateCcw size={13} aria-hidden="true" /> {pieceId ? 'Revert changes' : 'Start over'}
            </button>
          ) : null}
          </>
        }
      />

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,25rem)]">
        <div className="min-w-0 space-y-5">
          <GlassPanel as="section" aria-labelledby="pick-title">
            <PanelTitle>
              <span id="pick-title">Publish to</span>
            </PanelTitle>
            <ChannelPicker id={PICKER_ID} channels={channels} selected={draft.channelIds} onToggle={toggleChannel} />
          </GlassPanel>

          <GlassPanel as="section" aria-labelledby="write-title" className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 id="write-title" className="text-sm font-bold tracking-wide text-ink uppercase">
                Write
              </h2>
              <Input aria-label="Internal label (optional, never published)" placeholder="Internal label (optional)" value={draft.title} onChange={(e) => update((d) => ({ ...d, title: e.target.value }))} wrapperClassName="w-60 max-w-full" maxLength={120} />
            </div>
            <Tabs idBase={TABS_ID} label="Shared text and per-channel customisation" value={tab} onValueChange={setTab} items={tabItems} />

            <div hidden={tab !== 'shared'}>
              <TabPanel idBase={TABS_ID} value="shared" className="space-y-3">
                <Editor id={EDITOR_ID} handleRef={editorRef} initialDoc={init.draft.doc ?? EMPTY_DOC} onChange={(doc, text) => update((d) => ({ ...d, doc, text }))} describedBy="compose-counters" />
                <Counters id="compose-counters" channels={selected.filter((c) => !draft.targets[c.id]?.overrideOn)} textFor={() => draft.text} settingsFor={(c) => draft.targets[c.id]?.settings ?? {}} />
              </TabPanel>
            </div>

            {activeChannel ? (
              <TabPanel idBase={TABS_ID} value={activeChannel.id} className="space-y-5">
                <ChannelTab
                  channel={activeChannel}
                  draft={draft}
                  target={draft.targets[activeChannel.id]}
                  onOverride={(on) =>
                    patchTarget(activeChannel.id, (t) => ({ ...t, overrideOn: on, overrideText: on && !t.overrideText ? draft.text : t.overrideText }))
                  }
                  onOverrideText={(v) => patchTarget(activeChannel.id, (t) => ({ ...t, overrideText: v }))}
                  onSetting={(k, v) => setSetting(activeChannel.id, k, v)}
                  showError={(k) => showAllErrors || touched.has(`${activeChannel.id}:${k}`)}
                  assets={formAssets}
                  videos={mediaInfos.flatMap((m) => (m.video ? [m.video] : []))}
                  textOnly={guest !== null}
                />
              </TabPanel>
            ) : null}
          </GlassPanel>

          {guest ? null : (
            <GlassPanel as="section" aria-labelledby="media-title">
              <PanelTitle>
                <span id="media-title">Media</span>
              </PanelTitle>
              <MediaTray
                entries={entries}
                uploads={uploads.items}
                channels={selected}
                onFiles={uploads.start}
                onCancelUpload={uploads.cancel}
                onReorder={(ids) => update((d) => ({ ...d, assetIds: ids }))}
                onRemove={(id) => update((d) => ({ ...d, assetIds: d.assetIds.filter((x) => x !== id) }))}
              />
            </GlassPanel>
          )}
        </div>

        <div className="min-w-0 space-y-5">
          <GlassPanel as="section" aria-labelledby="when-title" strong>
            <PanelTitle icon={<Rocket size={16} strokeWidth={2} className="text-tone-violet" aria-hidden="true" />}>
              <span id="when-title">Launch</span>
            </PanelTitle>
            <ScheduleBar
              mode={draft.schedule.mode}
              onModeChange={(mode) => update((d) => ({ ...d, schedule: { ...d.schedule, mode } }))}
              when={{ date: draft.schedule.date, time: draft.schedule.time }}
              onWhenChange={(v) => update((d) => ({ ...d, schedule: { ...d.schedule, ...v } }))}
              timeZone={tz}
              whenError={issues.find((i) => i.id === 'when' || i.id === 'past' || i.id === 'guest-time')?.message ?? null}
              notes={scheduleNotes}
              canLaunch={!blocked}
              launching={submit.isPending && submit.variables === 'launch'}
              savingDraft={submit.isPending && submit.variables === 'draft'}
              onLaunch={() => submit.mutate('launch')}
              onSaveDraft={onSaveDraft}
              burstKey={burst}
              editing={Boolean(pieceId)}
              lockedReasonId="compose-issues-title"
              extra={guest ? null : <CampaignField value={draft.campaignId} onChange={(campaignId) => update((d) => ({ ...d, campaignId }))} existing={piece?.piece.campaign ?? null} />}
            />
          </GlassPanel>
          <GlassPanel as="section" aria-labelledby="compose-issues-title">
            <PanelTitle icon={<ListChecks size={16} strokeWidth={2} className="text-tone-violet" aria-hidden="true" />}>
              <span id="compose-issues-title">Pre-flight checks</span>
            </PanelTitle>
            <IssuesPanel issues={issues} onJump={jump} onFix={(assetId, channelId) => fixMedia.mutate({ assetId, channelId })} fixing={fixing} />
          </GlassPanel>

          <GlassPanel as="section" aria-labelledby="preview-title">
            <PanelTitle icon={<Eye size={16} strokeWidth={2} className="text-tone-cyan" aria-hidden="true" />}>
              <span id="preview-title">Previews</span>
            </PanelTitle>
            {selected.length === 0 ? (
              <p className="text-sm text-ink-2">Pick a channel to preview how the post looks there.</p>
            ) : (
              <div className="cc-scroll max-h-[70vh] space-y-5 overflow-y-auto pr-1">
                {selected.map((ch) => {
                  const t = draft.targets[ch.id];
                  const videos = mediaInfos.flatMap((m) => (m.video ? [m.video] : []));
                  return (
                    <ChannelPreview
                      key={ch.id}
                      channel={ch}
                      text={effectiveText(draft, t)}
                      settings={t?.settings ?? {}}
                      media={mediaInfos.map((m) => ({ id: m.id, kind: m.kind }))}
                      notes={connectorUi(ch.connectorId).previewBadges?.({ settings: t?.settings ?? {}, scheduleMode: draft.schedule.mode, videos }) ?? []}
                    />
                  );
                })}
              </div>
            )}
          </GlassPanel>
        </div>
      </div>

      <Dialog
        open={outcome !== null}
        onClose={() => setOutcome(null)}
        title={
          <span className="flex items-center gap-2">
            <CheckCircle2 size={20} className="text-tone-emerald" aria-hidden="true" />
            {outcome?.kind === 'draft' ? 'Draft saved' : draft.schedule.mode === 'now' ? 'Launched' : 'Launch scheduled'}
          </span>
        }
        description={outcome?.kind === 'launch' && draft.schedule.mode === 'at' && scheduledAt ? `Goes out ${formatDateTime(scheduledAt, tz)} (${tz}).` : 'Each channel has its own delivery you can follow.'}
        footer={
          <>
            {guest && draft.schedule.mode === 'now' ? (
              <Link to="/sandbox" className={buttonClass({ variant: 'ghost' })}>
                <FlaskConical size={16} aria-hidden="true" /> Sandbox feed
              </Link>
            ) : (
              <Link to="/calendar" className={buttonClass({ variant: 'ghost' })}>
                <CalendarDays size={16} aria-hidden="true" /> Calendar
              </Link>
            )}
            <button
              type="button"
              className={buttonClass({ variant: 'primary' })}
              onClick={() => {
                setOutcome(null);
                if (pieceId) void navigate({ to: '/compose' });
                else reset(blankDraft());
              }}
            >
              <SquarePen size={16} aria-hidden="true" /> Write another
            </button>
          </>
        }
      >
        <ul className="space-y-2">
          {results.map((r) => {
            const ch = channels.find((c) => c.id === r.channelId);
            const summary = outcome?.edited?.deliveries.find((d) => d.id === r.deliveryId);
            return (
              <li key={r.channelId} className="flex items-center gap-3 rounded-control bg-white/70 p-2.5">
                {ch ? <ChannelAvatar channel={ch} size={30} /> : null}
                <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ink">{ch ? channelLabel(ch) : 'Channel'}</span>
                {summary ? <StateChip state={summary.state} /> : null}
                {r.deliveryId ? (
                  <Link to="/deliveries/$id" params={{ id: r.deliveryId }} className={buttonClass({ size: 'sm', variant: 'soft' })}>
                    Follow it
                  </Link>
                ) : (
                  <span className="text-xs text-tone-rose">not created</span>
                )}
              </li>
            );
          })}
        </ul>
      </Dialog>
    </div>
  );
}

function ChannelTab({
  channel,
  draft,
  target,
  onOverride,
  onOverrideText,
  onSetting,
  showError,
  assets,
  videos,
  textOnly,
}: {
  channel: Channel;
  draft: ComposeDraft;
  target: TargetDraft | undefined;
  onOverride: (on: boolean) => void;
  onOverrideText: (v: string) => void;
  onSetting: (key: string, value: unknown) => void;
  showError: (key: string) => boolean;
  assets: readonly { id: string; kind: 'image' | 'video'; name: string }[];
  videos: readonly NonNullable<MediaInfo['video']>[];
  /** A guest of the demo has no platform settings (ADR 0023 §5). */
  textOnly: boolean;
}) {
  const ui = connectorUi(channel.connectorId);
  const settings = target?.settings ?? {};
  const errors = Object.fromEntries(Object.entries(validateSettings(channel.connectorId, settings)).filter(([k]) => showError(k)));
  const mode = ui.publishMode?.({ settings, scheduleMode: draft.schedule.mode, videos });
  const notes = ui.notes?.({ settings, scheduleMode: draft.schedule.mode, videos }) ?? [];
  return (
    <>
      <p className="text-sm text-ink-2">
        Customise for <strong className="text-ink">{channelLabel(channel)}</strong>. Leave the text alone to use the shared text.
      </p>
      <div className="space-y-2 rounded-control border border-white/70 bg-white/55 p-3.5">
        <Switch checked={target?.overrideOn ?? false} onCheckedChange={onOverride} label={`Use different text: ${ui.overrideLabel.toLowerCase()}`} description="Starts from the shared text." />
        {target?.overrideOn ? (
          <Textarea id={overrideId(channel.id)} aria-label={ui.overrideLabel} value={target.overrideText} onChange={(e) => onOverrideText(e.target.value)} rows={5} aria-describedby={`counters-${channel.id}`} />
        ) : null}
      </div>
      <Counters id={`counters-${channel.id}`} channels={[channel]} textFor={() => effectiveText(draft, target)} settingsFor={() => settings} />
      {textOnly ? null : <SettingsForm connectorId={channel.connectorId} channelId={channel.id} settings={settings} onChange={onSetting} errors={errors} assets={assets} />}
      {mode || notes.length ? (
        <div className="space-y-1.5 rounded-control bg-cyan-50/60 p-3 text-xs text-ink-2">
          {mode ? (
            <p>
              <strong className="text-ink">Publish mode:</strong> {mode}
            </p>
          ) : null}
          {notes.map((n) => (
            <p key={n.text} className={n.tone === 'warning' ? 'font-semibold text-tone-amber' : ''}>
              {n.text}
            </p>
          ))}
        </div>
      ) : null}
    </>
  );
}
