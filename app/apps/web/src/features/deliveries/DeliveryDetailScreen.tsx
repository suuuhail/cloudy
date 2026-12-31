import { allowedActions, GUEST_DELIVERY_ACTIONS, GUEST_MESSAGES, isSafePermalink, isTerminalState, type Channel, type DeliveryAction, type DeliveryActionBody, type DeliveryDetailResponse } from '@cloudclipp/shared';
import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  ArrowLeft,
  Ban,
  CalendarClock,
  CheckCircle2,
  CircleAlert,
  CloudUpload,
  ExternalLink,
  FlaskConical,
  History,
  Layers,
  PencilLine,
  Play,
  RotateCcw,
  Send,
  SkipForward,
  Trash2,
  Undo2,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useState } from 'react';
import { PieceCampaign } from '../../components/CampaignField';
import { ChannelAvatar, channelLabel } from '../../components/ChannelAvatar';
import { CopyButton } from '../../components/CopyButton';
import { DateTimeField, type DateTimeValue } from '../../components/DateTimeField';
import { Button, buttonClass, Chip, ConfirmDialog, Countdown, Dialog, Field, GlassPanel, Input, PanelTitle, StateChip, useToast } from '../../components/ui';
import { SUBMISSION_LOOK } from '../submissions/SubmissionsScreen';
import { cn } from '../../lib/cn';
import { isPretendPlatform } from '../../lib/connector-ui';
import { useDeliveryAction } from '../../lib/delivery-actions';
import { slideIn } from '../../lib/motion';
import { api } from '../../lib/api';
import { deliveryQuery, qk } from '../../lib/queries';
import { useGuest, useMe, useTimeZone } from '../../lib/session';
import { ACTION_LABEL, humanize, OUTCOME_LOOK, STATE_LOOK, toneColor, VERIFICATION_LOOK } from '../../lib/states';
import { formatDateTime, formatStamp, fromZoneInputs, toZoneInputs, zoneAbbrev } from '../../lib/time';
import { buildTimeline, type TimelineEntry } from './timeline';

const ACTION_ICON: Record<DeliveryAction, LucideIcon> = {
  publish_now: Zap,
  reschedule: CalendarClock,
  cancel: Ban,
  unschedule: Undo2,
  resolve_live: CheckCircle2,
  resolve_not_posted: RotateCcw,
  resume: Play,
  skip_remaining: SkipForward,
};

const CONFIRM: Partial<Record<DeliveryAction, { title: string; body: string; danger?: boolean }>> = {
  publish_now: { title: 'Publish now?', body: 'The post goes out right away instead of at its scheduled time.' },
  cancel: { title: 'Cancel this delivery?', body: 'It will not be published on this channel. This cannot be undone.', danger: true },
  unschedule: { title: 'Move back to draft?', body: 'The delivery leaves the schedule. You can schedule it again later.' },
  resolve_not_posted: { title: "It's not there: publish now?", body: 'CloudClipp records that the post did not go out and publishes it now.' },
  skip_remaining: { title: 'Skip the remaining parts?', body: 'The delivery is marked published with the parts that are already live.' },
};

/**
 * A post the platform already holds for its time (native scheduling): Cancel and Unschedule take it
 * back from the platform first (engine.md §13.3). It happens in the background; a notification says
 * how it went.
 */
const TAKE_BACK_CONFIRM: Partial<Record<DeliveryAction, { title: string; body: string; danger?: boolean }>> = {
  cancel: {
    title: 'Take it back and cancel?',
    body: 'The video is already waiting on the platform for its time. Cloudy deletes it there first (never a video that is already public), then cancels this delivery. This cannot be undone.',
    danger: true,
  },
  unschedule: {
    title: 'Take it back and move to draft?',
    body: 'The video is already waiting on the platform for its time. Cloudy deletes it there first (never a video that is already public), then moves this delivery back to drafts. Scheduling it again uploads it again.',
  },
};

/** Link to the live post. A post to the pretend platform is in the Sandbox feed, and nowhere else. */
function PostLink({ permalink, channel, className, children }: { permalink: string | null; channel: Pick<Channel, 'id' | 'connectorId'>; className: string; children: string }) {
  if (!isSafePermalink(permalink)) return null;
  const look = cn('cc-focus inline-flex items-center gap-1 rounded-md text-xs font-bold text-tone-violet hover:underline', className);
  return isPretendPlatform(channel.connectorId) ? (
    <Link to="/sandbox" search={{ channelId: channel.id }} className={look}>
      See it in the Sandbox feed <FlaskConical size={12} aria-hidden="true" />
    </Link>
  ) : (
    <a href={permalink} target="_blank" rel="noreferrer noopener" className={look}>
      {children} <ExternalLink size={12} aria-hidden="true" />
    </a>
  );
}

function TimelineItem({ entry, tz, channel }: { entry: TimelineEntry; tz: string; channel: Pick<Channel, 'id' | 'connectorId'> }) {
  if (entry.kind === 'state') {
    const c = entry.change;
    const color = toneColor(STATE_LOOK[c.toState].tone);
    return (
      <motion.li variants={slideIn} initial="hidden" animate="show" layout className="relative pl-9">
        <span className="absolute top-1 left-0 flex h-6 w-6 items-center justify-center rounded-full bg-white" style={{ color, boxShadow: `0 0 0 2px ${color}, 0 4px 10px rgba(31,38,135,0.12)` }} aria-hidden="true">
          <span className="h-2 w-2 rounded-full bg-current" />
        </span>
        <div className="flex flex-wrap items-center gap-2">
          {c.fromState ? (
            <>
              <span className="text-xs font-semibold text-muted-strong">{STATE_LOOK[c.fromState].label}</span>
              <span aria-hidden="true" className="text-muted-strong">
                →
              </span>
            </>
          ) : null}
          <StateChip state={c.toState} />
          <Chip tone="gray">{c.actor}</Chip>
        </div>
        {c.reason ? <p className="mt-1 text-sm text-ink-2">{c.reason}</p> : null}
        <p className="mt-0.5 font-mono text-[11px] text-muted-strong">
          <time dateTime={c.at}>{formatStamp(c.at, tz)}</time>
        </p>
      </motion.li>
    );
  }
  const a = entry.attempt;
  const look = OUTCOME_LOOK[a.outcome];
  const color = toneColor(look.tone);
  return (
    <motion.li variants={slideIn} initial="hidden" animate="show" layout className="relative pl-9">
      <span className="absolute top-1 left-0 flex h-6 w-6 items-center justify-center rounded-lg bg-white shadow" style={{ color }} aria-hidden="true">
        <CloudUpload size={14} strokeWidth={2} />
      </span>
      <div className="rounded-control border border-white/70 bg-white/70 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-bold text-ink">
            Attempt {a.attemptNo}
            {entry.partSeq !== null ? <span className="font-semibold text-ink-2"> · part {entry.partSeq}</span> : null}
          </span>
          <Chip tone={look.tone}>{look.label}</Chip>
          {a.errorKind ? <Chip tone="rose">{humanize(a.errorKind)}</Chip> : null}
          {a.platformCode ? <span className="rounded-md bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-ink">code {a.platformCode}</span> : null}
        </div>
        {a.message ? <p className="mt-1.5 text-sm text-ink-2">{a.message}</p> : null}
        <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 font-mono text-[11px] text-muted-strong">
          <dt>sent</dt>
          <dd>{formatStamp(a.dispatchedAt, tz)}</dd>
          {a.resolvedAt ? (
            <>
              <dt>resolved</dt>
              <dd>{formatStamp(a.resolvedAt, tz)}</dd>
            </>
          ) : null}
          {a.platformId ? (
            <>
              <dt>post id</dt>
              <dd className="break-all text-ink">{a.platformId}</dd>
            </>
          ) : null}
        </dl>
        <PostLink permalink={a.permalink} channel={channel} className="mt-2">
          View live post
        </PostLink>
        {a.responseExcerpt ? (
          <details className="mt-2">
            <summary className="cc-focus cursor-pointer rounded-md text-xs font-bold text-ink-2">Platform response</summary>
            <pre className="cc-scroll mt-1.5 max-h-48 overflow-auto rounded-lg bg-slate-900 p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-slate-100">{a.responseExcerpt}</pre>
          </details>
        ) : null}
      </div>
      <span className="sr-only" style={{ color }}>
        {look.label}
      </span>
    </motion.li>
  );
}

/**
 * A guest of the demo may delete a post, to make room for another one (ADR 0023 §5). Nobody else can:
 * Cloudy keeps the history of every real post.
 */
function DeletePost({ pieceId }: { pieceId: string }) {
  const [asking, setAsking] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const del = useMutation({
    mutationFn: () => api.deletePiece({ params: { id: pieceId } }),
    onSuccess: async () => {
      qc.removeQueries({ queryKey: qk.deliveriesRoot });
      await navigate({ to: '/deliveries' });
      // Not before: this page would ask again for the post that is gone.
      qc.removeQueries({ queryKey: ['delivery'] });
      qc.removeQueries({ queryKey: qk.piece(pieceId) });
      toast.success('Post deleted');
    },
    onError: (err) => {
      setAsking(false);
      toast.problem(err, 'Could not delete the post');
    },
  });
  return (
    <>
      <Button size="sm" variant="ghost" icon={<Trash2 size={15} aria-hidden="true" />} onClick={() => setAsking(true)}>
        Delete post
      </Button>
      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        title="Delete this post?"
        body="It is deleted for every channel you picked, with its history. This cannot be undone."
        confirmLabel="Delete post"
        tone="danger"
        busy={del.isPending}
        onConfirm={() => del.mutate()}
      />
    </>
  );
}

function ActionBar({ data, tz }: { data: DeliveryDetailResponse; tz: string }) {
  const d = data.delivery;
  const guest = useGuest();
  // The server's list: only it knows whether a post the platform holds can be taken back now.
  const actions = guest ? d.allowedActions.filter((a) => (GUEST_DELIVERY_ACTIONS as readonly DeliveryAction[]).includes(a)) : d.allowedActions;
  const takeBack = d.platformScheduled && d.anyPartLive;
  const [open, setOpen] = useState<DeliveryAction | null>(null);
  const run = useDeliveryAction({ onDone: () => setOpen(null) });
  const [when, setWhen] = useState<DateTimeValue>(() => toZoneInputs(d.dueAt, tz));
  const [permalink, setPermalink] = useState('');
  const [whenError, setWhenError] = useState<string | null>(null);

  const send = (body: DeliveryActionBody) => run.mutate({ id: d.id, body });
  const click = (a: DeliveryAction) => {
    if (a === 'resume') return send({ action: 'resume' });
    if (a === 'reschedule') {
      setWhen(toZoneInputs(d.dueAt, tz));
      setWhenError(null);
    }
    setOpen(a);
  };

  if (actions.length === 0) return null;
  const confirm = open ? ((takeBack ? TAKE_BACK_CONFIRM[open] : undefined) ?? CONFIRM[open]) : undefined;
  return (
    <>
      <div className="flex flex-wrap gap-2" role="group" aria-label="Delivery actions">
        {actions.map((a) => {
          const Icon = ACTION_ICON[a];
          return (
            <Button key={a} size="sm" variant={a === 'cancel' ? 'ghost' : a === 'publish_now' || a === 'resolve_live' || a === 'resume' ? 'primary' : 'soft'} icon={<Icon size={15} strokeWidth={2} />} onClick={() => click(a)} loading={run.isPending && run.variables?.body.action === a}>
              {ACTION_LABEL[a]}
            </Button>
          );
        })}
      </div>

      {confirm && open ? (
        <ConfirmDialog
          open
          onClose={() => setOpen(null)}
          title={confirm.title}
          body={confirm.body}
          confirmLabel={ACTION_LABEL[open]}
          tone={confirm.danger ? 'danger' : 'primary'}
          busy={run.isPending}
          onConfirm={() => send({ action: open } as DeliveryActionBody)}
        />
      ) : null}

      <Dialog
        open={open === 'reschedule'}
        onClose={() => setOpen(null)}
        title="Reschedule"
        description="Pick a new time. It applies to this channel only."
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(null)}>
              Keep the time
            </Button>
            <Button
              variant="primary"
              loading={run.isPending}
              onClick={() => {
                const at = fromZoneInputs(when.date, when.time, tz);
                if (!at) return setWhenError('Enter a valid date and time.');
                if (at.getTime() < Date.now() - 60_000) return setWhenError('Choose a time in the future, or use Publish now.');
                if (guest && at.getTime() >= guest.endsAt) return setWhenError(GUEST_MESSAGES.timeLimit);
                send({ action: 'reschedule', at: at.toISOString() });
              }}
            >
              Reschedule
            </Button>
          </>
        }
      >
        <DateTimeField value={when} onChange={setWhen} timeZone={tz} label="New time" error={whenError} />
      </Dialog>

      <Dialog
        open={open === 'resolve_live'}
        onClose={() => setOpen(null)}
        title="It's live"
        description="Confirm the post went out. Add its link if you have it."
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(null)}>
              Back
            </Button>
            <Button variant="primary" loading={run.isPending} onClick={() => send(permalink.trim() ? { action: 'resolve_live', permalink: permalink.trim() } : { action: 'resolve_live' })}>
              Mark as live
            </Button>
          </>
        }
      >
        <Field label="Link to the post (optional)" hint="https://…">
          <Input type="url" inputMode="url" value={permalink} onChange={(e) => setPermalink(e.target.value)} placeholder="https://" />
        </Field>
      </Dialog>
    </>
  );
}

/** Delivery detail (ui.md §3.5): header with actions, quest-log timeline, parts and verification. */
/**
 * The post's Content Rewards submission (ADR 0013): its state, message and submission ID (copied in
 * one click); "Submit now" for a live post of a campaign set up for it, while its window is open.
 * Users with Campaign tools only.
 */
function SubmissionPanel({ delivery }: { delivery: DeliveryDetailResponse['delivery'] }) {
  const { campaignTools } = useMe();
  const qc = useQueryClient();
  const toast = useToast();
  const submit = useMutation({
    mutationFn: () => api.createClipSubmission({ body: { deliveryId: delivery.id } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.delivery(delivery.id) });
      void qc.invalidateQueries({ queryKey: qk.clipSubmissions });
      toast.success('Queued for Content Rewards', 'Cloudy submits it on its next run, within a minute or two.');
    },
    onError: (err) => toast.problem(err, 'Cannot submit this post'),
  });
  if (!campaignTools) return null;
  const sub = delivery.submission ?? null;
  if (!sub && (delivery.state !== 'published' || !delivery.campaign)) return null;
  const look = sub ? SUBMISSION_LOOK[sub.state] : null;
  return (
    <div className="mt-3 space-y-2 border-t border-hairline pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-bold text-ink-2">Content Rewards</span>
        {look ? <Chip tone={look.tone}>{look.label}</Chip> : <span className="text-xs text-ink-2">Not submitted by Cloudy</span>}
      </div>
      {sub?.siteSubmissionId ? (
        <div className="flex items-center gap-1 text-xs text-ink-2">
          Submission ID <code className="font-mono">{sub.siteSubmissionId}</code>
          <CopyButton value={sub.siteSubmissionId} label="Copy the Content Rewards submission ID" />
        </div>
      ) : null}
      {sub?.message ? <p className="text-xs text-ink-2">{sub.message}</p> : null}
      {sub ? (
        <Link to="/submissions" className="cc-focus text-xs font-semibold text-tone-indigo hover:underline">
          Open Submissions
        </Link>
      ) : (
        <Button variant="secondary" size="sm" icon={<Send size={15} />} onClick={() => submit.mutate()} disabled={submit.isPending}>
          Submit to Content Rewards now
        </Button>
      )}
    </div>
  );
}

export function DeliveryDetailScreen({ id }: { id: string }) {
  const tz = useTimeZone();
  const { data } = useSuspenseQuery(deliveryQuery(id));
  const guest = useGuest();
  const d = data.delivery;
  const timeline = buildTimeline(data.stateChanges, data.attempts, data.parts);
  const editable = !d.inFlight && !d.anyPartLive && allowedActions(d.state, { anyPartLive: d.anyPartLive, inFlight: d.inFlight }).includes('reschedule');
  const verification = VERIFICATION_LOOK[d.verification];
  const issues = data.validation.filter((v) => v.status !== 'pass');

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <GlassPanel strong pad="lg" as="header" className="space-y-4">
        <Link to="/deliveries" className="cc-focus inline-flex items-center gap-1.5 rounded-md text-sm font-semibold text-ink-2 hover:text-ink">
          <ArrowLeft size={16} aria-hidden="true" /> All deliveries
        </Link>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <ChannelAvatar channel={data.channel} size={48} health={data.channel.health} decorative={false} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="truncate text-2xl font-extrabold tracking-tight text-ink">{channelLabel(data.channel)}</h1>
                <StateChip state={d.state} size="md" />
              </div>
              <p className="mt-0.5 text-sm text-ink-2">
                Due <time dateTime={d.dueAt} className="font-mono font-semibold text-ink">{formatDateTime(d.dueAt, tz)}</time> <span className="font-mono text-xs text-muted-strong">{zoneAbbrev(tz)}</span>
                {!isTerminalState(d.state) ? (
                  <>
                    {' · '}
                    <Countdown target={d.dueAt} timeZone={tz} pastLabel={null} className="font-semibold text-ink" />
                  </>
                ) : null}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {guest ? <DeletePost pieceId={d.pieceId} /> : null}
            {editable ? (
              <Link to="/compose" search={{ pieceId: d.pieceId }} className={buttonClass({ size: 'sm', variant: 'secondary' })}>
                <PencilLine size={15} aria-hidden="true" /> Edit post
              </Link>
            ) : null}
          </div>
        </div>
        {d.stateReason ? (
          <p className="flex items-start gap-2 rounded-control bg-white/70 p-3 text-sm text-ink-2">
            <CircleAlert size={16} className="mt-0.5 shrink-0" style={{ color: toneColor(STATE_LOOK[d.state].tone) }} aria-hidden="true" />
            {d.stateReason}
          </p>
        ) : null}
        {d.platformScheduled ? (
          <p className="flex items-start gap-2 rounded-control border border-tone-cyan/25 bg-white/70 p-3 text-sm text-ink-2">
            <CalendarClock size={16} className="mt-0.5 shrink-0 text-tone-cyan" aria-hidden="true" />
            <span>
              <strong className="text-ink">Platform scheduled.</strong> Uploaded early with the platform's own publish time: it goes public at the due time even if CloudClipp is off. CloudClipp checks afterwards. Until 5 minutes before the due time, Unschedule or Cancel takes it back from the platform first.
            </span>
          </p>
        ) : null}
        {d.retryAt && d.state === 'retry_wait' ? (
          <p className="text-sm text-ink-2">
            Next try <Countdown target={d.retryAt} timeZone={tz} className="font-semibold text-ink" />
          </p>
        ) : null}
        <ActionBar data={data} tz={tz} />
      </GlassPanel>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,21rem)]">
        <GlassPanel as="section" aria-labelledby="log-title">
          <PanelTitle icon={<History size={16} strokeWidth={2} className="text-tone-violet" aria-hidden="true" />}>
            <span id="log-title">Quest log</span>
          </PanelTitle>
          {!isTerminalState(d.state) ? <p className="-mt-1 mb-3 text-xs text-muted-strong">Live: updates every 3 seconds.</p> : null}
          {timeline.length === 0 ? (
            <p className="text-sm text-ink-2">Nothing has happened yet.</p>
          ) : (
            <ol className="relative space-y-4 before:absolute before:top-2 before:bottom-2 before:left-3 before:w-px before:bg-gradient-to-b before:from-violet/40 before:to-cyan/40" aria-live="polite">
              <AnimatePresence initial={false}>
                {timeline.map((e) => (
                  <TimelineItem key={e.id} entry={e} tz={tz} channel={data.channel} />
                ))}
              </AnimatePresence>
            </ol>
          )}
        </GlassPanel>

        <div className="space-y-5">
          <GlassPanel as="section" aria-labelledby="parts-title">
            <PanelTitle icon={<Layers size={16} strokeWidth={2} className="text-tone-indigo" aria-hidden="true" />}>
              <span id="parts-title">Parts</span>
            </PanelTitle>
            <ul className="space-y-2">
              {data.parts.map((p) => (
                <li key={p.id} className="rounded-control border border-white/70 bg-white/70 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-bold text-ink">
                      {p.seq}. {humanize(p.kind)}
                    </span>
                    <Chip tone={p.state === 'live' ? 'emerald' : p.state === 'failed' ? 'rose' : p.state === 'skipped' || p.state === 'replaced' ? 'gray' : 'slate'}>{humanize(p.state)}</Chip>
                  </div>
                  {p.platformId ? <p className="mt-1 font-mono text-[11px] break-all text-muted-strong">id {p.platformId}</p> : null}
                  {p.acceptedAt ? <p className="font-mono text-[11px] text-muted-strong">live {formatStamp(p.acceptedAt, tz)}</p> : null}
                  <PostLink permalink={p.permalink} channel={data.channel} className="mt-1">
                    Open post
                  </PostLink>
                </li>
              ))}
            </ul>
            <div className="mt-3 flex items-center gap-2 border-t border-hairline pt-3">
              <span className="text-xs font-bold text-ink-2">Verification</span>
              <Chip tone={verification.tone}>{verification.label}</Chip>
            </div>
          </GlassPanel>

          <GlassPanel as="section" aria-labelledby="content-title">
            <PanelTitle>
              <span id="content-title">Content</span>
            </PanelTitle>
            {data.piece.title ? <p className="mb-1 text-sm font-bold text-ink">{data.piece.title}</p> : null}
            <p className="line-clamp-[12] text-sm whitespace-pre-wrap text-ink-2">{data.piece.text || '—'}</p>
            {issues.length ? (
              <ul className="mt-3 space-y-1.5 border-t border-hairline pt-3">
                {issues.map((v, i) => (
                  <li key={`${v.rule}${i}`} className={cn('text-xs', v.status === 'blocking' ? 'text-tone-rose' : 'text-tone-amber')}>
                    <span className="font-bold">{v.status === 'blocking' ? 'Blocking' : 'Fixable'}:</span> {v.message}
                  </li>
                ))}
              </ul>
            ) : null}
            {guest ? null : (
              <div className="mt-3 border-t border-hairline pt-3">
                <PieceCampaign pieceId={data.piece.id} campaign={data.delivery.campaign} />
              </div>
            )}
            <SubmissionPanel delivery={data.delivery} />
          </GlassPanel>
        </div>
      </div>
    </div>
  );
}
