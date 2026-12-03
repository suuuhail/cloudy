import type { CancelPostsResult, RemoveCampaignFilesResult } from '@cloudclipp/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Button, ConfirmDialog, GlassPanel, PanelTitle, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { campaignCleanUpQuery, qk } from '../../lib/queries';

const MB = 1024 * 1024;

export function sizeText(bytes: number): string {
  if (bytes >= 1024 * MB) return `${(bytes / (1024 * MB)).toFixed(1)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(bytes >= 10 * MB ? 0 : 1)} MB`;
  return bytes > 0 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : '0 MB';
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "3 cancelled, 1 being taken back from YouTube, …" for the toasts. */
export function cancelSummary(r: CancelPostsResult): string {
  const parts = [
    r.cancelled > 0 ? `${plural(r.cancelled, 'post')} cancelled` : null,
    r.takingBack > 0 ? `${plural(r.takingBack, 'post')} being taken back from YouTube, then cancelled` : null,
    r.stopping > 0 ? `${plural(r.stopping, 'post')} stopping after the part being sent` : null,
    r.refused.length > 0 ? `${plural(r.refused.length, 'post')} not cancelled (${r.refused[0]?.reason ?? ''}${r.refused.length > 1 ? ' …' : ''})` : null,
  ].filter((x): x is string => x !== null);
  return parts.length ? `${parts.join('; ')}.` : 'Nothing was waiting to be posted.';
}

export function removeSummary(r: RemoveCampaignFilesResult): string {
  const parts = [
    r.freed > 0 ? `${plural(r.freed, 'file')} removed (${sizeText(r.freedBytes)} freed)` : 'No file removed yet',
    r.waiting > 0 ? `${plural(r.waiting, 'file')} removed once ${r.waiting === 1 ? 'its post finishes' : 'their posts finish'}` : null,
    r.shared > 0 ? `${plural(r.shared, 'file')} kept: ${r.shared === 1 ? 'it is' : 'they are'} also in a post of another campaign not sent yet` : null,
  ].filter((x): x is string => x !== null);
  return `${parts.join('; ')}. ${cancelSummary(r)}`;
}

function useInvalidate() {
  const qc = useQueryClient();
  return (id: string) => {
    void qc.invalidateQueries({ queryKey: qk.campaignCleanUp(id) });
    void qc.invalidateQueries({ queryKey: qk.campaignDetail(id) });
    void qc.invalidateQueries({ queryKey: qk.campaignDetails });
    void qc.invalidateQueries({ queryKey: qk.mediaList });
    void qc.invalidateQueries({ queryKey: qk.me });
    void qc.invalidateQueries({ queryKey: qk.users });
    void qc.invalidateQueries({ queryKey: ['deliveries'] });
  };
}

/**
 * The campaign page's "Cancel all not yet posted" (ADR 0019 §1): the person's own Cancel for every
 * post of the campaign that has not gone out, drafts included. Posts already live stay live.
 */
export function CancelAllPosts({ campaignId, name }: { campaignId: string; name: string }) {
  const toast = useToast();
  const invalidate = useInvalidate();
  const [asking, setAsking] = useState(false);
  const preview = useQuery(campaignCleanUpQuery(campaignId));
  const waiting = preview.data?.posts.waiting ?? 0;
  const cancel = useMutation({
    mutationFn: () => api.cancelCampaignPosts({ params: { id: campaignId } }),
    onSuccess: (r) => {
      setAsking(false);
      invalidate(campaignId);
      if (r.refused.length > 0) toast.problem(new Error(cancelSummary(r)), 'Some posts were not cancelled');
      else toast.success('Posts cancelled', cancelSummary(r));
    },
    onError: (err) => {
      setAsking(false);
      invalidate(campaignId);
      toast.problem(err, 'Could not cancel the posts');
    },
  });
  const p = preview.data?.posts;
  return (
    <GlassPanel as="section" aria-labelledby="cancel-all-title">
      <PanelTitle
        icon={<Ban size={16} strokeWidth={2} className="text-tone-rose" aria-hidden="true" />}
        action={
          <Button variant="secondary" size="sm" icon={<Ban size={15} />} className="text-tone-rose" disabled={!p || waiting === 0} onClick={() => setAsking(true)}>
            Cancel all not yet posted{waiting > 0 ? ` (${waiting})` : ''}
          </Button>
        }
      >
        <span id="cancel-all-title">Posts in Cloudy</span>
      </PanelTitle>
      <p className="text-sm text-ink-2">
        {p
          ? waiting === 0
            ? `Nothing of this campaign is waiting to be posted.${p.live > 0 ? ` ${plural(p.live, 'post')} already live stay${p.live === 1 ? 's' : ''} live.` : ''}`
            : `${plural(p.scheduled, 'scheduled post')} and ${plural(p.drafts, 'draft')} not posted yet.${p.live > 0 ? ` ${plural(p.live, 'post')} already live stay${p.live === 1 ? 's' : ''} live.` : ''}`
          : 'Counting the posts…'}
      </p>
      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        onConfirm={() => cancel.mutate()}
        title={`Cancel ${plural(waiting, 'post')} of ${name}?`}
        body={
          <>
            Every post of this campaign that has not gone out is cancelled: {plural(p?.scheduled ?? 0, 'scheduled post')} and {plural(p?.drafts ?? 0, 'draft')}. A YouTube post already uploaded for
            its time is taken back from YouTube first. Posts already live stay live. This cannot be undone.
          </>
        }
        confirmLabel="Cancel them"
        tone="danger"
        busy={cancel.isPending}
      />
    </GlassPanel>
  );
}

/**
 * The Media page's "Remove this campaign's files" (ADR 0019 §2): cancels the campaign's posts not
 * yet posted, then removes its files from the server. Posts keep their record.
 */
export function RemoveCampaignFiles({ campaignId, name, onDone }: { campaignId: string; name: string; onDone?: () => void }) {
  const toast = useToast();
  const invalidate = useInvalidate();
  const [asking, setAsking] = useState(false);
  const preview = useQuery({ ...campaignCleanUpQuery(campaignId), enabled: asking });
  const remove = useMutation({
    mutationFn: () => api.removeCampaignFiles({ params: { id: campaignId } }),
    onSuccess: (r) => {
      setAsking(false);
      invalidate(campaignId);
      onDone?.();
      if (r.refused.length > 0 || r.waiting > 0 || r.shared > 0) toast.success(`${name}: files removed`, removeSummary(r));
      else toast.success(`${name}: files removed`, `${sizeText(r.freedBytes)} freed on the server. ${cancelSummary(r)}`);
    },
    onError: (err) => {
      setAsking(false);
      invalidate(campaignId);
      toast.problem(err, 'Could not remove the files');
    },
  });
  const p = preview.data;
  return (
    <>
      <Button variant="secondary" icon={<Trash2 size={16} />} onClick={() => setAsking(true)} className="text-tone-rose">
        Remove this campaign&rsquo;s files
      </Button>
      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        onConfirm={() => remove.mutate()}
        title={`Remove the files of ${name}?`}
        body={
          p ? (
            <>
              {p.posts.waiting > 0 ? (
                <>
                  First, {plural(p.posts.waiting, 'post')} not posted yet {p.posts.waiting === 1 ? 'is' : 'are'} cancelled ({p.posts.scheduled} scheduled, {plural(p.posts.drafts, 'draft')}).{' '}
                </>
              ) : null}
              Then {plural(p.files.count - p.files.shared, 'file')} ({sizeText(p.files.bytes)} with fixed copies) {p.files.count - p.files.shared === 1 ? 'is' : 'are'} removed from the server.
              {p.files.shared > 0 ? ` ${plural(p.files.shared, 'file')} also in a post of another campaign not sent yet ${p.files.shared === 1 ? 'stays' : 'stay'}.` : ''} Posts already live stay
              live and keep their record and link. This cannot be undone.
            </>
          ) : (
            'Counting the posts and files…'
          )
        }
        confirmLabel="Cancel posts and remove files"
        tone="danger"
        busy={remove.isPending || !p}
      />
    </>
  );
}
