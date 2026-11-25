import type { CampaignDetailView } from '@cloudclipp/shared';
import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { BellRing, CircleAlert, Clapperboard, FolderOpen, Megaphone, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { ChannelAvatar, channelLabel } from '../../components/ChannelAvatar';
import { PageHeader } from '../../components/PageHeader';
import { Button, buttonClass, Chip, ConfirmDialog, Dialog, EmptyState, Field, GlassPanel, Input, Switch, useToast } from '../../components/ui';
import { api, ApiError } from '../../lib/api';
import { campaignDetailsQuery, qk } from '../../lib/queries';
import { useTimeZone } from '../../lib/session';
import { formatDateTime } from '../../lib/time';
import { GATE_TEXT, PLATFORM_TEXT } from './campaign-text';

function NewCampaignDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const create = useMutation({
    mutationFn: () => api.createCampaign({ body: { name } }),
    onSuccess: async (res) => {
      await qc.invalidateQueries({ queryKey: qk.campaignDetails });
      void qc.invalidateQueries({ queryKey: qk.campaigns });
      onClose();
      await navigate({ to: '/campaigns/$id', params: { id: res.campaign.id } });
    },
  });
  const error = create.error instanceof ApiError ? (create.error.fieldError('name') ?? create.error.detail ?? create.error.title) : create.error ? 'Could not add the campaign.' : null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim()) create.mutate();
  };
  return (
    <Dialog open={open} onClose={onClose} size="sm" title="New campaign" description="The name is the label its posts carry in Cloudy. You fill in the rest on the next page." dismissible={!create.isPending}>
      <form onSubmit={submit} className="space-y-4">
        <Field label="Name" error={error} required>
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoFocus placeholder="Brand clips" />
        </Field>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={create.isPending}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" loading={create.isPending} disabled={!name.trim()}>
            Add and fill in
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function CampaignCard({ campaign, onRemove }: { campaign: CampaignDetailView; onRemove: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const tz = useTimeZone();
  const d = campaign.details;
  const setActive = useMutation({
    mutationFn: (active: boolean) => api.setCampaignActive({ params: { id: campaign.id }, body: { active } }),
    onSuccess: (res) => {
      qc.setQueryData(qk.campaignDetail(campaign.id), res);
      void qc.invalidateQueries({ queryKey: qk.campaignDetails });
      toast.success(
        res.campaign.active ? `${campaign.name} is active` : `${campaign.name} is stopped`,
        res.campaign.active ? 'Your PC may hand its batches off again.' : 'No new hand-offs or runs. Posts already scheduled in Cloudy still go out.',
      );
    },
    onError: (err) => toast.problem(err, 'Could not change the switch'),
  });
  const platforms = Object.entries(d.platforms) as [keyof typeof PLATFORM_TEXT, 'cloudy' | 'manual'][];
  const left = campaign.clipsLeft;
  // Only a campaign whose details were saved is reminded of (campaign-stock.ts).
  const low = campaign.active && campaign.detailsUpdatedAt !== null && d.remindAtClipsLeft > 0 && left.total <= d.remindAtClipsLeft;
  return (
    <GlassPanel as="li" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate text-base font-bold text-ink">{campaign.name}</h2>
          <p className="text-xs text-muted-strong">
            {d.marketplace ?? 'No marketplace yet'}
            {d.gate ? ` · ${GATE_TEXT[d.gate]}` : ''}
            {d.endsOn ? ` · ends ${d.endsOn}` : ''}
            {campaign.detailsUpdatedAt ? ` · saved ${formatDateTime(campaign.detailsUpdatedAt, tz)}` : ' · details not filled in'}
          </p>
        </div>
        <Switch
          checked={campaign.active}
          disabled={setActive.isPending}
          onCheckedChange={(on) => setActive.mutate(on)}
          label={campaign.active ? 'Active' : 'Stopped'}
          description={campaign.active ? 'Hand-offs and runs allowed' : 'No new hand-offs or runs'}
        />
      </div>
      <div className="flex flex-wrap gap-1.5">
        <Chip tone={low ? 'amber' : 'slate'} icon={low ? <BellRing size={12} aria-hidden="true" /> : <Clapperboard size={12} aria-hidden="true" />}>
          {left.total} clip{left.total === 1 ? '' : 's'} left to post{left.drafts > 0 ? ` (${left.drafts} no time)` : ''}
          {low ? ' · make the next batch' : ''}
        </Chip>
        {platforms.length === 0 ? <Chip tone="gray">No platforms set</Chip> : null}
        {platforms.map(([p, how]) => (
          <Chip key={p} tone={how === 'cloudy' ? 'indigo' : 'slate'}>
            {PLATFORM_TEXT[p]}: {how === 'cloudy' ? 'Cloudy posts' : 'by hand'}
          </Chip>
        ))}
        {d.open.length > 0 ? (
          <Chip tone="amber" icon={<CircleAlert size={12} aria-hidden="true" />}>
            {d.open.length} open question{d.open.length === 1 ? '' : 's'}
          </Chip>
        ) : null}
        {d.pcFolder ? (
          <Chip tone="slate" icon={<FolderOpen size={12} aria-hidden="true" />}>
            clips/{d.pcFolder}
          </Chip>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {campaign.channels.length === 0 ? <span className="text-xs text-ink-2">No channels chosen.</span> : null}
        {campaign.channels.map((ch) => (
          <span key={ch.id} className="inline-flex items-center gap-1.5 rounded-pill border border-hairline bg-white/60 py-0.5 pr-2.5 pl-0.5 text-xs text-ink">
            <ChannelAvatar channel={{ ...ch, connectorId: ch.connectorId ?? 'sandbox' }} size={22} />
            <span className={ch.removed ? 'text-tone-rose line-through' : undefined}>{channelLabel({ ...ch, connectorId: ch.connectorId ?? 'sandbox' })}</span>
          </span>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <Link to="/campaigns/$id" params={{ id: campaign.id }} className={buttonClass({ variant: 'secondary', size: 'sm' })}>
          <Pencil size={15} aria-hidden="true" />
          Edit details
        </Link>
        <Button variant="ghost" size="sm" icon={<Trash2 size={15} />} onClick={onRemove} className="text-tone-rose">
          Remove
        </Button>
      </div>
    </GlassPanel>
  );
}

/**
 * The Campaigns section (ADR 0012): each campaign's posting rules, channels and Active switch.
 * Only the owner and users with Campaign tools reach it.
 */
export function CampaignsScreen() {
  const { data } = useSuspenseQuery(campaignDetailsQuery);
  const qc = useQueryClient();
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<CampaignDetailView | null>(null);
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteCampaign({ params: { id } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.campaignDetails });
      void qc.invalidateQueries({ queryKey: qk.campaigns });
      toast.success(`${removing?.name ?? 'The campaign'} is removed`, 'Posts that carry it keep the label.');
      setRemoving(null);
    },
    onError: (err) => toast.problem(err, 'Could not remove the campaign'),
  });
  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <PageHeader
        eyebrow="Clipping"
        title="Campaigns"
        actions={
          <Button variant="primary" icon={<Plus size={16} />} onClick={() => setAdding(true)}>
            New campaign
          </Button>
        }
      >
        <p className="text-sm text-ink-2">Each campaign&rsquo;s posting rules and channels, read by your PC when it hands clips off. Switch a campaign off when it is on hold or has ended.</p>
      </PageHeader>
      {data.items.length === 0 ? (
        <EmptyState icon={<Megaphone size={22} />} title="No campaigns yet" action={<Button onClick={() => setAdding(true)}>New campaign</Button>}>
          Add a campaign, then fill in where its clips go and how they are captioned.
        </EmptyState>
      ) : (
        <ul className="grid gap-4 md:grid-cols-2">
          {data.items.map((c) => (
            <CampaignCard key={c.id} campaign={c} onRemove={() => setRemoving(c)} />
          ))}
        </ul>
      )}
      <NewCampaignDialog key={adding ? 'open' : 'closed'} open={adding} onClose={() => setAdding(false)} />
      <ConfirmDialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        onConfirm={() => removing && remove.mutate(removing.id)}
        title={`Remove ${removing?.name ?? 'this campaign'}?`}
        body="It leaves this list and the Compose selector. If posts carry it, they keep the label, and adding the same name again brings it back with its details. If none do, it is deleted with its details."
        confirmLabel="Remove"
        tone="danger"
        busy={remove.isPending}
      />
    </div>
  );
}
