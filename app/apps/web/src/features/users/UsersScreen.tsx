import type { Invite, UserSummary } from '@cloudclipp/shared';
import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Ban, Crown, HardDrive, KeyRound, Link2, MailPlus, RotateCcw, ShieldCheck, Ticket, Trash2, UserCheck, Users } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { CopyField } from '../../components/CopyButton';
import { PageHeader } from '../../components/PageHeader';
import { Avatar, Button, Chip, ConfirmDialog, Dialog, EmptyState, Field, GlassPanel, Input, PanelTitle, TabPanel, Tabs, useToast } from '../../components/ui';
import { api, ApiError } from '../../lib/api';
import { cn } from '../../lib/cn';
import { qk, usersQuery } from '../../lib/queries';
import { useTimeZone } from '../../lib/session';
import { AccessPanel } from './AccessPanel';
import { formatDateTime, relative } from '../../lib/time';

const MB = 1024 * 1024;

function size(bytes: number): string {
  if (bytes >= 1024 * MB) return `${(bytes / (1024 * MB)).toFixed(1)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(0)} MB`;
  return bytes > 0 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : '0 MB';
}

/** A link shown once: Cloudy keeps only a hash of its code. */
function OnceLink({ link, what }: { link: string; what: string }) {
  return (
    <div className="space-y-3">
      <CopyField value={link} label={`Copy ${what}`} />
      <p className="text-xs text-ink-2">Copy it now and send it yourself (a message or an email). Cloudy shows it only this once and keeps no copy it could show again.</p>
    </div>
  );
}

function InviteDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [note, setNote] = useState('');
  const [link, setLink] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => api.createInvite({ body: note.trim() ? { note: note.trim() } : {} }),
    onSuccess: (res) => {
      setLink(res.link);
      void qc.invalidateQueries({ queryKey: qk.users });
    },
    onError: (err) => toast.problem(err, 'Could not make the invite'),
  });
  const close = () => {
    onClose();
    setNote('');
    setLink(null);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate();
  };
  return (
    <Dialog
      open={open}
      onClose={close}
      size="md"
      title={link ? 'Invite link ready' : 'Invite someone'}
      description={link ? 'It works for one account, for 7 days.' : 'The person picks their own name, email and password, and gets a workspace of their own.'}
      dismissible={!create.isPending}
    >
      {link ? (
        <div className="space-y-4">
          <OnceLink link={link} what="invite link" />
          <div className="flex justify-end">
            <Button variant="primary" onClick={close}>
              Done
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4" noValidate>
          <Field label="Who is it for? (optional)" hint="A reminder for you on this page. The person invited never sees it.">
            <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={120} placeholder="e.g. Sam, photography account" />
          </Field>
          <div className="flex justify-end">
            <Button type="submit" variant="primary" icon={<Link2 size={16} />} loading={create.isPending}>
              Make the invite link
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

function InvitesPanel({ invites }: { invites: Invite[] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const tz = useTimeZone();
  const [revoking, setRevoking] = useState<Invite | null>(null);
  const revoke = useMutation({
    mutationFn: (id: string) => api.revokeInvite({ params: { id } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.users });
      toast.success('Invite revoked', 'The link no longer works.');
      setRevoking(null);
    },
    onError: (err) => toast.problem(err, 'Could not revoke the invite'),
  });
  return (
    <GlassPanel as="section" aria-labelledby="invites-title">
      <PanelTitle icon={<Ticket size={16} strokeWidth={2} className="text-tone-cyan" aria-hidden="true" />}>
        <span id="invites-title">Open invites</span>
      </PanelTitle>
      {invites.length === 0 ? (
        <p className="text-sm text-ink-2">No invite is waiting to be used.</p>
      ) : (
        <ul className="divide-y divide-hairline">
          {invites.map((inv) => (
            <li key={inv.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
              <div className="min-w-0">
                <p className="truncate text-sm font-bold text-ink">{inv.note ?? 'Invite'}</p>
                <p className="text-xs text-ink-2">
                  Made {formatDateTime(inv.createdAt, tz)} · expires {relative(inv.expiresAt)}
                </p>
              </div>
              <Button variant="ghost" size="sm" icon={<Ban size={15} />} onClick={() => setRevoking(inv)}>
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={revoking !== null}
        onClose={() => setRevoking(null)}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
        title="Revoke this invite?"
        body="The link stops working at once. You can make a new one at any time."
        confirmLabel="Revoke"
        tone="danger"
        busy={revoke.isPending}
      />
    </GlassPanel>
  );
}

function StorageMeter({ user }: { user: UserSummary }) {
  const limit = user.storageLimitMb;
  const pct = limit === null || limit === 0 ? (limit === 0 && user.storageUsedBytes > 0 ? 100 : 0) : Math.min(100, (user.storageUsedBytes / (limit * MB)) * 100);
  return (
    <div className="min-w-36">
      <p className="text-xs text-ink-2">
        <span className="font-semibold text-ink">{size(user.storageUsedBytes)}</span>
        {limit === null ? ' · no limit' : ` of ${size(limit * MB)}`}
      </p>
      {limit !== null ? (
        <div className="mt-1 h-1.5 w-full overflow-hidden rounded-pill bg-slate-200/80" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-label="Storage used">
          <div className={cn('h-full rounded-pill', pct >= 90 ? 'bg-tone-rose' : pct >= 70 ? 'bg-tone-amber' : 'bg-tone-emerald')} style={{ width: `${pct}%` }} />
        </div>
      ) : null}
    </div>
  );
}

function StorageDialog({ user, onClose }: { user: UserSummary | null; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [gb, setGb] = useState('');
  const [error, setError] = useState<string | undefined>();
  const save = useMutation({
    mutationFn: (limitMb: number) => api.setUserStorageLimit({ params: { id: user?.id ?? '' }, body: { limitMb } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.users });
      toast.success('Storage limit saved');
      onClose();
    },
    onError: (err) => toast.problem(err, 'Could not save the storage limit'),
  });
  const current = user?.storageLimitMb ?? null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const n = Number(gb.replace(',', '.'));
    if (!Number.isFinite(n) || n < 0 || n > 9_000) return setError('Enter a number of GB between 0 and 9000.');
    setError(undefined);
    save.mutate(Math.round(n * 1024));
  };
  return (
    <Dialog open={user !== null} onClose={onClose} size="sm" title={`Storage for ${user?.name ?? ''}`} description="Uploads that would go past it are refused. Media already kept stays." dismissible={!save.isPending}>
      <form onSubmit={submit} className="space-y-4" noValidate>
        <Field label="Limit in GB" error={error} hint={current === null ? undefined : `Now ${size(current * MB)}; ${size(user?.storageUsedBytes ?? 0)} used.`}>
          <Input inputMode="decimal" value={gb} onChange={(e) => setGb(e.target.value)} placeholder={current === null ? '5' : String(Math.round((current / 1024) * 10) / 10)} />
        </Field>
        <div className="flex justify-end">
          <Button type="submit" variant="primary" loading={save.isPending}>
            Save
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function ResetLinkDialog({ user, onClose }: { user: UserSummary | null; onClose: () => void }) {
  const toast = useToast();
  const [link, setLink] = useState<string | null>(null);
  const make = useMutation({
    mutationFn: () => api.createResetLink({ params: { id: user?.id ?? '' } }),
    onSuccess: (res) => setLink(res.link),
    onError: (err) => toast.problem(err, 'Could not make the reset link'),
  });
  const close = () => {
    onClose();
    setLink(null);
  };
  return (
    <Dialog open={user !== null} onClose={close} size="md" title={`Reset link for ${user?.name ?? ''}`} description="For a forgotten password. It works once, for an hour, and signs them out everywhere." dismissible={!make.isPending}>
      {link ? (
        <div className="space-y-4">
          <OnceLink link={link} what="reset link" />
          <div className="flex justify-end">
            <Button variant="primary" onClick={close}>
              Done
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex justify-end">
          <Button variant="primary" icon={<KeyRound size={16} />} loading={make.isPending} onClick={() => make.mutate()}>
            Make the reset link
          </Button>
        </div>
      )}
    </Dialog>
  );
}

function UserRow({ user, onStorage, onReset, onDelete }: { user: UserSummary; onStorage: () => void; onReset: () => void; onDelete: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const tz = useTimeZone();
  const toggle = useMutation({
    mutationFn: () => (user.disabled ? api.enableUser({ params: { id: user.id } }) : api.disableUser({ params: { id: user.id } })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.users });
      toast.success(user.disabled ? `${user.name} can sign in again` : `${user.name} is disabled`, user.disabled ? undefined : 'Signed out everywhere. Posts already scheduled still go out.');
    },
    onError: (err) => toast.problem(err, 'Could not change the user'),
  });
  return (
    <li className="flex flex-wrap items-center gap-x-5 gap-y-3 py-3.5">
      <div className="flex min-w-0 flex-1 basis-72 items-center gap-3">
        <Avatar name={user.name} size={36} />
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 text-sm font-bold text-ink">
            <span className="truncate">{user.name}</span>
            {user.isOwner ? (
              <Chip tone="violet" icon={<Crown size={12} aria-hidden="true" />}>
                Owner (you)
              </Chip>
            ) : null}
            {user.disabled ? <Chip tone="rose">Disabled</Chip> : null}
          </p>
          <p className="truncate text-xs text-ink-2">{user.email}</p>
          <p className="text-xs text-muted-strong">
            Joined {formatDateTime(user.joinedAt, tz)} · {user.lastSignedInAt ? `signed in ${relative(user.lastSignedInAt)}` : 'not signed in now'} · {user.channels} channel{user.channels === 1 ? '' : 's'}
          </p>
        </div>
      </div>
      <StorageMeter user={user} />
      {user.isOwner ? null : (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button variant="ghost" size="sm" icon={<HardDrive size={15} />} onClick={onStorage}>
            Storage
          </Button>
          <Button variant="ghost" size="sm" icon={<KeyRound size={15} />} onClick={onReset}>
            Reset link
          </Button>
          <Button variant="ghost" size="sm" icon={user.disabled ? <UserCheck size={15} /> : <Ban size={15} />} loading={toggle.isPending} onClick={() => toggle.mutate()}>
            {user.disabled ? 'Enable' : 'Disable'}
          </Button>
          <Button variant="ghost" size="sm" icon={<Trash2 size={15} />} onClick={onDelete} className="text-tone-rose">
            Delete
          </Button>
        </div>
      )}
    </li>
  );
}

/**
 * The owner's Users page (ADR 0009 §3): who has an account, open invites, and per user: storage
 * cap, reset link, disable or enable, delete. It never shows another user's posts or channels.
 */
export function UsersScreen() {
  const { data } = useSuspenseQuery(usersQuery);
  const qc = useQueryClient();
  const toast = useToast();
  const [inviting, setInviting] = useState(false);
  const [storageFor, setStorageFor] = useState<UserSummary | null>(null);
  const [resetFor, setResetFor] = useState<UserSummary | null>(null);
  const [deleting, setDeleting] = useState<UserSummary | null>(null);
  const [tab, setTab] = useState<'people' | 'access'>('people');
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteUser({ params: { id } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.users });
      toast.success(`${deleting?.name ?? 'The user'} is deleted`, 'Their posts already on the platforms stay there.');
      setDeleting(null);
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'posts_in_flight') void qc.invalidateQueries({ queryKey: qk.users });
      toast.problem(err, 'Could not delete the user');
    },
  });
  const others = data.users.filter((u) => !u.isOwner).length;

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <PageHeader
        eyebrow="Control room"
        title="Users"
        actions={
          <Button variant="primary" icon={<MailPlus size={16} />} onClick={() => setInviting(true)}>
            Invite someone
          </Button>
        }
      />
      <Tabs
        idBase="users"
        label="Users page"
        value={tab}
        onValueChange={setTab}
        items={[
          { value: 'people', label: 'People', icon: <Users size={15} aria-hidden="true" /> },
          { value: 'access', label: 'Access', icon: <ShieldCheck size={15} aria-hidden="true" /> },
        ]}
      />
      <TabPanel idBase="users" value="access" className={tab === 'access' ? 'space-y-5' : 'hidden'}>
        <AccessPanel users={data.users} />
      </TabPanel>
      <TabPanel idBase="users" value="people" className={tab === 'people' ? 'space-y-5' : 'hidden'}>
      <GlassPanel as="section" aria-labelledby="users-title">
        <PanelTitle icon={<Users size={16} strokeWidth={2} className="text-tone-violet" aria-hidden="true" />}>
          <span id="users-title">People with an account</span>
        </PanelTitle>
        <p className="-mt-1 mb-2 flex items-start gap-2 text-xs text-ink-2">
          <ShieldCheck size={14} className="mt-0.5 shrink-0 text-tone-emerald" aria-hidden="true" />
          Each person has a workspace of their own: you see their totals here, never their posts, channels or media. Their tokens and media are kept on your server, so they trust you with them. New
          invites get {size(data.defaultStorageLimitMb * MB)} of storage.
        </p>
        {others === 0 ? (
          <EmptyState compact icon={<MailPlus size={22} />} title="Nobody else yet">
            Invite someone: they connect their own channels through your platform apps and post from their own workspace.
          </EmptyState>
        ) : null}
        <ul className="divide-y divide-hairline">
          {data.users.map((u) => (
            <UserRow key={u.id} user={u} onStorage={() => setStorageFor(u)} onReset={() => setResetFor(u)} onDelete={() => setDeleting(u)} />
          ))}
        </ul>
      </GlassPanel>
      <InvitesPanel invites={data.invites} />
      </TabPanel>
      <InviteDialog open={inviting} onClose={() => setInviting(false)} />
      <StorageDialog key={`storage-${storageFor?.id ?? 'none'}`} user={storageFor} onClose={() => setStorageFor(null)} />
      <ResetLinkDialog key={`reset-${resetFor?.id ?? 'none'}`} user={resetFor} onClose={() => setResetFor(null)} />
      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
        title={`Delete ${deleting?.name ?? 'this user'}?`}
        body="Their account, channels, stored tokens, posts and media in Cloudy are removed for good, and their scheduled posts are cancelled. Posts already on the platforms stay there. This cannot be undone."
        confirmLabel="Delete for good"
        tone="danger"
        busy={remove.isPending}
      >
        <p className="mt-2 flex items-center gap-2 text-xs text-ink-2">
          <RotateCcw size={13} aria-hidden="true" />
          While one of their posts is being sent, Cloudy disables them and asks you to try again in a few minutes.
        </p>
      </ConfirmDialog>
    </div>
  );
}
