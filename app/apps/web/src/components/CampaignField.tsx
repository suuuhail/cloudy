/**
 * Campaign selector and list manager (docs/spec/campaigns.md).
 *
 * A campaign is a label for the owner's own records: choosing one never changes what is published
 * or when. "None" is the default. The owner adds and removes names by hand in the Manage dialog.
 *
 * - CampaignField: the selector, used in Compose's Launch panel.
 * - PieceCampaign: the same selector for an existing post, saved at once (Delivery detail).
 */
import { CAMPAIGN_NAME_MAX, campaignNameKey, cleanCampaignName, type CampaignRef } from '@cloudclipp/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { campaignsQuery, qk } from '../lib/queries';
import { Button, Dialog, Field, IconButton, Input, problemText, Select, useToast, type SelectOption } from './ui';

const HINT = 'For your own records. It never changes the post.';

export interface CampaignFieldProps {
  /** The chosen campaign id, or null for "None". */
  value: string | null;
  onChange: (campaignId: string | null) => void;
  /** The campaign already saved on the post being edited, so a removed one can still be shown and kept. */
  existing?: CampaignRef | null;
  disabled?: boolean;
}

export function CampaignField({ value, onChange, existing = null, disabled }: CampaignFieldProps) {
  const campaigns = useQuery(campaignsQuery);
  const [managing, setManaging] = useState(false);
  const items = campaigns.data?.items;

  // A draft kept on this device can point at a campaign that has since been removed: fall back to None.
  useEffect(() => {
    if (!items || value === null) return;
    if (!items.some((c) => c.id === value) && existing?.id !== value) onChange(null);
  }, [items, value, existing?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const options: SelectOption[] = (items ?? []).map((c) => ({ value: c.id, label: c.name }));
  if (existing && value === existing.id && !options.some((o) => o.value === existing.id)) {
    options.push({ value: existing.id, label: items ? `${existing.name} (removed)` : existing.name });
  }

  return (
    <>
      <Field
        label="Campaign"
        hint={campaigns.isError ? 'Could not load your campaigns. The post can still go out without one.' : HINT}
        aside={
          <button type="button" onClick={() => setManaging(true)} className="cc-focus rounded-md px-1 text-xs font-bold text-tone-violet hover:underline">
            Manage
          </button>
        }
      >
        <Select value={value ?? ''} onValueChange={(v) => onChange(v === '' ? null : v)} options={options} placeholder="None" disabled={disabled} />
      </Field>
      <CampaignManager open={managing} onClose={() => setManaging(false)} />
    </>
  );
}

/** Dialog to add and remove campaign names. */
export function CampaignManager({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const campaigns = useQuery({ ...campaignsQuery, enabled: open });
  const items = campaigns.data?.items ?? [];
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const add = useMutation({
    mutationFn: (clean: string) => api.createCampaign({ body: { name: clean } }),
    onSuccess: () => {
      setName('');
      setError(null);
      void qc.invalidateQueries({ queryKey: qk.campaigns });
      inputRef.current?.focus();
    },
    onError: (err) => {
      const text = problemText(err, 'Could not add the campaign');
      setError(text.detail ?? text.title);
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.deleteCampaign({ params: { id } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.campaigns });
      // Posts that carry the campaign now show it as removed.
      void qc.invalidateQueries({ queryKey: qk.deliveriesRoot });
      void qc.invalidateQueries({ queryKey: ['delivery'] });
      void qc.invalidateQueries({ queryKey: ['piece'] });
      toast.info('Campaign removed', 'Posts that used it keep the label.');
    },
    onError: (err) => toast.problem(err, 'Could not remove the campaign'),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const clean = cleanCampaignName(name);
    if (!clean) {
      setError('Give the campaign a name.');
      return;
    }
    if (items.some((c) => campaignNameKey(c.name) === campaignNameKey(clean))) {
      setError('This name is already in the list.');
      return;
    }
    add.mutate(clean);
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Campaigns"
      description="Names you can put on a post, so you can tell later which campaign it belonged to. They are never published."
      size="sm"
      initialFocus={inputRef}
      footer={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      <form onSubmit={submit} className="flex items-start gap-2" noValidate>
        <Field label="New campaign" error={error} className="min-w-0 flex-1">
          <Input
            ref={inputRef}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (error) setError(null);
            }}
            maxLength={CAMPAIGN_NAME_MAX}
            placeholder="For example: Spring launch"
            autoComplete="off"
          />
        </Field>
        <Button type="submit" variant="secondary" icon={<Plus size={16} />} loading={add.isPending} className="mt-[1.625rem]">
          Add
        </Button>
      </form>

      <div className="mt-4">
        {campaigns.isPending ? (
          <p className="text-sm text-ink-2">Loading…</p>
        ) : campaigns.isError ? (
          <p className="text-sm text-tone-rose" role="alert">
            Could not load your campaigns. Close this and try again.
          </p>
        ) : items.length === 0 ? (
          <p className="text-sm text-ink-2">No campaigns yet. Add your first one above.</p>
        ) : (
          <ul className="cc-scroll max-h-72 space-y-1.5 overflow-y-auto pr-1" aria-label="Your campaigns">
            {items.map((c) => (
              <li key={c.id} className="flex items-center gap-2 rounded-control bg-white/70 py-1 pr-1 pl-3">
                <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ink">{c.name}</span>
                <IconButton label={`Remove ${c.name}`} icon={<Trash2 size={15} />} size="sm" tooltipSide="left" disabled={remove.isPending} onClick={() => remove.mutate(c.id)} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </Dialog>
  );
}

/** The campaign of an existing post. Changing it saves at once; it is a label, so any state allows it. */
export function PieceCampaign({ pieceId, campaign }: { pieceId: string; campaign: CampaignRef | null }) {
  const qc = useQueryClient();
  const toast = useToast();
  const save = useMutation({
    mutationFn: (campaignId: string | null) => api.setPieceCampaign({ params: { id: pieceId }, body: { campaignId } }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['delivery'] });
      void qc.invalidateQueries({ queryKey: qk.deliveriesRoot });
      void qc.invalidateQueries({ queryKey: qk.piece(pieceId) });
    },
    onError: (err) => toast.problem(err, 'Could not change the campaign'),
  });
  const shown = save.isPending ? (save.variables ?? null) : (campaign?.id ?? null);
  return (
    <CampaignField
      value={shown}
      existing={campaign}
      disabled={save.isPending}
      onChange={(campaignId) => {
        if (campaignId !== (campaign?.id ?? null)) save.mutate(campaignId);
      }}
    />
  );
}
