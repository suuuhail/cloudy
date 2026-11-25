import type { UserSummary } from '@cloudclipp/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Megaphone, ShieldCheck } from 'lucide-react';
import { Avatar, Chip, GlassPanel, PanelTitle, Switch, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { qk } from '../../lib/queries';

function AccessRow({ user }: { user: UserSummary }) {
  const qc = useQueryClient();
  const toast = useToast();
  const set = useMutation({
    mutationFn: (on: boolean) => api.setUserCampaignTools({ params: { id: user.id }, body: { on } }),
    onSuccess: (_res, on) => {
      void qc.invalidateQueries({ queryKey: qk.users });
      toast.success(
        on ? `${user.name} can use Campaigns` : `${user.name} no longer sees Campaigns`,
        on ? 'They see the Campaigns section the next time a page loads.' : 'Their campaigns, labels and posts are kept, and come back if you switch it on again.',
      );
    },
    onError: (err) => toast.problem(err, 'Could not change access'),
  });
  return (
    <li className="flex flex-wrap items-center gap-x-5 gap-y-3 py-3.5">
      <div className="flex min-w-0 flex-1 basis-64 items-center gap-3">
        <Avatar name={user.name} size={32} />
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 text-sm font-bold text-ink">
            <span className="truncate">{user.name}</span>
            {user.isOwner ? <Chip tone="violet">Owner (you)</Chip> : null}
            {user.disabled ? <Chip tone="rose">Disabled</Chip> : null}
          </p>
          <p className="truncate text-xs text-ink-2">{user.email}</p>
        </div>
      </div>
      <Switch
        className="basis-72"
        checked={user.campaignTools}
        disabled={user.isOwner || set.isPending}
        onCheckedChange={(on) => set.mutate(on)}
        label="Campaign tools"
        description={user.isOwner ? 'Always on for you.' : user.campaignTools ? 'Sees the Campaigns section.' : 'Does not see the Campaigns section.'}
      />
    </li>
  );
}

/**
 * Users → Access (ADR 0012 §1): which users may use the Campaigns section. A switch for one
 * section, not a role: each user still works only in their own workspace.
 */
export function AccessPanel({ users }: { users: readonly UserSummary[] }) {
  return (
    <GlassPanel as="section" aria-labelledby="access-title">
      <PanelTitle icon={<Megaphone size={16} strokeWidth={2} className="text-tone-violet" aria-hidden="true" />}>
        <span id="access-title">Campaign tools</span>
      </PanelTitle>
      <p className="-mt-1 mb-2 flex items-start gap-2 text-xs text-ink-2">
        <ShieldCheck size={14} className="mt-0.5 shrink-0 text-tone-emerald" aria-hidden="true" />
        The Campaigns section holds each campaign&rsquo;s posting rules, its channels and its Active switch. Only the people you switch on here see it, and each of them sees only their own campaigns and
        channels, never yours.
      </p>
      <ul className="divide-y divide-hairline">
        {users.map((u) => (
          <AccessRow key={u.id} user={u} />
        ))}
      </ul>
    </GlassPanel>
  );
}
