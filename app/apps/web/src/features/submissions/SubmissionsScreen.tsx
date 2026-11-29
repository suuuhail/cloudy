/**
 * Submissions (ADR 0013, docs/spec/clip-submissions.md "Screens"): what Cloudy submitted to
 * Content Rewards, what waits, and what needs you; the saved Content Rewards sign-in, with its end
 * date and a way to remove it. Users with Campaign tools only.
 */
import { SUBMITTED_PLATFORM_NAME, type ClipSubmission, type ClipSubmissionState, type MarketplaceSessionView } from '@cloudclipp/shared';
import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ExternalLink, ImageIcon, KeyRound, RotateCcw, Send } from 'lucide-react';
import { useState } from 'react';
import { CopyButton } from '../../components/CopyButton';
import { PageHeader } from '../../components/PageHeader';
import { Button, Chip, ConfirmDialog, Dialog, EmptyState, GlassPanel, PanelTitle, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import type { Tone } from '../../lib/states';
import { clipSubmissionsQuery, qk } from '../../lib/queries';
import { useTimeZone } from '../../lib/session';
import { formatDateTime } from '../../lib/time';

/** How each state reads. Shared with the Deliveries list and a post's page. */
export const SUBMISSION_LOOK: Record<ClipSubmissionState, { label: string; tone: Tone }> = {
  waiting: { label: 'Waiting', tone: 'indigo' },
  working: { label: 'Submitting', tone: 'cyan' },
  sent: { label: 'Sent, checking', tone: 'cyan' },
  done: { label: 'Submitted', tone: 'emerald' },
  rehearsed: { label: 'Dry run worked', tone: 'violet' },
  needs_you: { label: 'Needs you', tone: 'amber' },
  failed: { label: 'Not taken', tone: 'rose' },
  missed: { label: 'Missed', tone: 'rose' },
};

const RETRY: readonly ClipSubmissionState[] = ['needs_you', 'failed'];

function SessionPanel({ session, lastRunAt }: { session: MarketplaceSessionView | null; lastRunAt: string | null }) {
  const tz = useTimeZone();
  const qc = useQueryClient();
  const toast = useToast();
  const [removing, setRemoving] = useState(false);
  const remove = useMutation({
    mutationFn: () => api.deleteMarketplaceSession({}),
    onSuccess: () => {
      setRemoving(false);
      void qc.invalidateQueries({ queryKey: qk.clipSubmissions });
      toast.success('Sign-in removed', 'Cloudy submits nothing until you send a new one.');
    },
    onError: (err) => toast.problem(err, 'Could not remove the sign-in'),
  });
  const soon = session?.endsAt ? new Date(session.endsAt).getTime() - Date.now() < 3 * 86_400_000 : false;
  return (
    <GlassPanel as="section" aria-labelledby="cr-session-title">
      <PanelTitle icon={<KeyRound size={16} strokeWidth={2} className="text-tone-violet" aria-hidden="true" />}>
        <span id="cr-session-title">Content Rewards sign-in</span>
      </PanelTitle>
      {session === null ? (
        <p className="text-sm text-ink-2">
          Not sent yet. On your PC, with your US VPN on, run <code className="font-mono text-xs">cloudy-push cr-session</code> and sign in in the window it opens. Cloudy keeps the session, never your
          password.
        </p>
      ) : (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1 text-sm text-ink-2">
            {session.signedOutAt ? (
              <p className="font-semibold text-tone-rose">Content Rewards signed Cloudy out on {formatDateTime(session.signedOutAt, tz)}. Run cloudy-push cr-session again.</p>
            ) : (
              <p className={soon ? 'font-semibold text-tone-amber' : ''}>
                Signed in since {formatDateTime(session.savedAt, tz)}
                {session.endsAt ? `, until about ${formatDateTime(session.endsAt, tz)}` : ''}.
              </p>
            )}
            <p>{lastRunAt ? `Cloudy last reached Content Rewards ${formatDateTime(lastRunAt, tz)}.` : 'Cloudy has not used it yet.'}</p>
          </div>
          <Button variant="secondary" size="sm" onClick={() => setRemoving(true)} className="text-tone-rose">
            Remove
          </Button>
        </div>
      )}
      <ConfirmDialog
        open={removing}
        onClose={() => setRemoving(false)}
        onConfirm={() => remove.mutate()}
        title="Remove the Content Rewards sign-in?"
        body="Cloudy deletes the saved session and submits nothing until you send a new one with cloudy-push cr-session."
        confirmLabel="Remove"
        tone="danger"
        busy={remove.isPending}
      />
    </GlassPanel>
  );
}

function Row({ item, onRetry, retrying, onShowShot }: { item: ClipSubmission; onRetry: () => void; retrying: boolean; onShowShot: () => void }) {
  const tz = useTimeZone();
  const look = SUBMISSION_LOOK[item.state];
  const canRetry = RETRY.includes(item.state) && item.sentAt === null && new Date(item.deadlineAt).getTime() > Date.now();
  return (
    <li className="flex flex-wrap items-start justify-between gap-3 py-3">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Chip tone={look.tone}>{look.label}</Chip>
          {item.dryRun ? <Chip tone="violet">Dry run</Chip> : null}
          <span className="text-sm font-semibold text-ink">{item.campaign.name}</span>
          <span className="text-xs text-ink-2">{SUBMITTED_PLATFORM_NAME[item.platform]}</span>
        </div>
        <p className="text-xs text-ink-2">
          Live {formatDateTime(item.liveAt, tz)} · window until {formatDateTime(item.deadlineAt, tz)}
          {item.confirmedAt ? ` · seen on Submissions ${formatDateTime(item.confirmedAt, tz)}` : ''}
        </p>
        {item.message ? <p className="text-sm text-ink">{item.message}</p> : null}
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <a href={item.postUrl} target="_blank" rel="noreferrer noopener" className="cc-focus inline-flex items-center gap-1 font-semibold text-tone-indigo hover:underline">
            The post <ExternalLink size={12} aria-hidden="true" />
          </a>
          <a href={item.campaignUrl} target="_blank" rel="noreferrer noopener" className="cc-focus inline-flex items-center gap-1 font-semibold text-tone-indigo hover:underline">
            The campaign on Content Rewards <ExternalLink size={12} aria-hidden="true" />
          </a>
          <Link to="/deliveries/$id" params={{ id: item.deliveryId }} className="cc-focus font-semibold text-tone-indigo hover:underline">
            In Cloudy
          </Link>
          {item.siteSubmissionId ? (
            <span className="inline-flex items-center gap-1 text-ink-2">
              Submission ID <code className="font-mono">{item.siteSubmissionId.slice(0, 8)}</code>
              <CopyButton value={item.siteSubmissionId} label="Copy the submission ID" />
            </span>
          ) : null}
        </div>
      </div>
      <div className="flex items-center gap-2">
        {item.hasScreenshot ? (
          <Button variant="secondary" size="sm" icon={<ImageIcon size={15} />} onClick={onShowShot}>
            Screenshot
          </Button>
        ) : null}
        {canRetry ? (
          <Button variant="secondary" size="sm" icon={<RotateCcw size={15} />} onClick={onRetry} disabled={retrying}>
            Try again
          </Button>
        ) : null}
      </div>
    </li>
  );
}

export function SubmissionsScreen() {
  const { data } = useSuspenseQuery(clipSubmissionsQuery);
  const qc = useQueryClient();
  const toast = useToast();
  const [shot, setShot] = useState<ClipSubmission | null>(null);
  const retry = useMutation({
    mutationFn: (id: string) => api.retryClipSubmission({ params: { id } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.clipSubmissions });
      toast.success('Trying again', 'Cloudy tries it on its next run, within a minute or two.');
    },
    onError: (err) => toast.problem(err, 'Could not try it again'),
  });
  const waiting = data.items.filter((i) => i.state === 'needs_you').length;

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <PageHeader eyebrow="Content Rewards" title="Submissions">
        <p className="text-sm text-ink-2">
          Cloudy submits each live post of a campaign with &ldquo;Submit automatically&rdquo; on, and checks it shows on Content Rewards&rsquo; Submissions page.
          {waiting > 0 ? ` ${waiting} need${waiting === 1 ? 's' : ''} you.` : ''}
        </p>
      </PageHeader>
      <SessionPanel session={data.session} lastRunAt={data.lastRunAt} />
      <GlassPanel as="section" aria-labelledby="submissions-list-title">
        <PanelTitle icon={<Send size={16} strokeWidth={2} className="text-tone-violet" aria-hidden="true" />}>
          <span id="submissions-list-title">Latest submissions</span>
        </PanelTitle>
        {data.items.length === 0 ? (
          <EmptyState compact icon={<Send size={22} />} title="Nothing submitted yet">
            Turn on &ldquo;Submit automatically&rdquo; on a campaign&rsquo;s page. Posts that go live after that appear here.
          </EmptyState>
        ) : (
          <ul className="divide-y divide-hairline">
            {data.items.map((item) => (
              <Row key={item.id} item={item} onRetry={() => retry.mutate(item.id)} retrying={retry.isPending} onShowShot={() => setShot(item)} />
            ))}
          </ul>
        )}
      </GlassPanel>
      <Dialog open={shot !== null} onClose={() => setShot(null)} title="What Content Rewards showed" size="lg">
        {shot ? <img src={`/api/clip-submissions/${shot.id}/screenshot`} alt={`Content Rewards as Cloudy saw it for ${shot.campaign.name}`} className="w-full rounded-control border border-hairline" /> : null}
      </Dialog>
    </div>
  );
}
