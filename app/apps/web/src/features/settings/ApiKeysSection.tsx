import { API_KEY_EXPIRY_DAYS, API_KEY_MAX_PER_USER, API_KEY_SCOPE_TEXT, API_KEY_SCOPES, createApiKeyBodySchema, type ApiKey, type ApiKeyScope, type CreateApiKeyBody } from '@cloudclipp/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeySquare, Plus, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { CopyField } from '../../components/CopyButton';
import { ProblemPanel } from '../../components/RouteStates';
import { Button, ConfirmDialog, Field, GlassPanel, Input, PanelTitle, Select, Skeleton, Switch, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { apiKeysQuery, qk } from '../../lib/queries';
import { useMe } from '../../lib/session';
import { formatDateTime } from '../../lib/time';

const SCOPE_LABEL: Record<ApiKeyScope, string> = { read: 'Read', media: 'Media', drafts: 'Drafts', schedule: 'Schedule', campaigns: 'Campaigns', submissions: 'Submissions' };
const EXPIRY_OPTIONS = [{ value: 'never', label: 'Never' }, ...API_KEY_EXPIRY_DAYS.map((d) => ({ value: String(d), label: `In ${d} days` }))];

/** The key itself, shown once: Cloudy keeps only a hash of it. */
function NewKey({ secret, onDone }: { secret: string; onDone: () => void }) {
  return (
    <div className="space-y-3 rounded-card border border-tone-amber/40 bg-white/75 p-4" role="status">
      <p className="text-sm font-bold text-ink">Copy your new key now</p>
      <p className="text-sm text-ink-2">It is shown only this once. Paste it into your program's own key store, never into a chat, a document or a file in a project folder.</p>
      <CopyField value={secret} label="Copy API key" />
      <div className="flex justify-end">
        <Button size="sm" variant="soft" onClick={onDone}>
          I have copied it
        </Button>
      </div>
    </div>
  );
}

function CreateKeyForm({ onCreated }: { onCreated: (secret: string) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<Record<ApiKeyScope, boolean>>({ read: true, media: true, drafts: true, schedule: false, campaigns: false, submissions: false });
  const [expiry, setExpiry] = useState('90');
  const [errors, setErrors] = useState<Record<string, string>>({});

  const create = useMutation({
    mutationFn: (body: CreateApiKeyBody) => api.createApiKey({ body }),
    onSuccess: (res) => {
      setName('');
      void qc.invalidateQueries({ queryKey: qk.apiKeys });
      onCreated(res.secret);
    },
    onError: (err) => toast.problem(err, 'Could not make the key'),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = createApiKeyBodySchema.safeParse({
      name,
      scopes: API_KEY_SCOPES.filter((s) => scopes[s]),
      expiresInDays: expiry === 'never' ? null : Number(expiry),
    });
    if (!parsed.success) {
      setErrors(Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0] ?? 'form'), i.message])));
      return;
    }
    setErrors({});
    create.mutate(parsed.data);
  };

  return (
    <form onSubmit={submit} className="space-y-4 rounded-card border border-white/70 bg-white/55 p-4" noValidate>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Field label="Name" error={errors.name} hint="What uses it, for example “Uploader on my PC”." required>
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
        </Field>
        <Field label="Expires">
          <Select value={expiry} onValueChange={setExpiry} options={EXPIRY_OPTIONS} />
        </Field>
      </div>
      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm font-semibold text-ink">What it may do</legend>
        {API_KEY_SCOPES.map((s) => (
          <Switch key={s} checked={scopes[s]} onCheckedChange={(v) => setScopes((old) => ({ ...old, [s]: v }))} label={SCOPE_LABEL[s]} description={API_KEY_SCOPE_TEXT[s]} />
        ))}
        {errors.scopes ? <p className="text-xs font-semibold text-tone-rose">{errors.scopes}</p> : null}
        <p className="text-xs text-ink-2">Without Schedule, a key can prepare drafts but never decide what goes out or when.</p>
      </fieldset>
      <div className="flex justify-end">
        <Button type="submit" variant="primary" icon={<Plus size={16} />} loading={create.isPending}>
          Make the key
        </Button>
      </div>
    </form>
  );
}

function KeyRow({ k, tz, onRevoke }: { k: ApiKey; tz: string; onRevoke: () => void }) {
  return (
    <li className="flex flex-wrap items-start justify-between gap-3 rounded-control bg-white/65 p-3">
      <div className="min-w-0">
        <p className="text-sm font-bold text-ink">
          {k.name} <code className="ml-1 rounded bg-slate-100 px-1 font-mono text-xs font-normal text-ink-2">{k.prefix}…</code>
        </p>
        <p className="text-xs text-ink-2">
          {k.scopes.map((s) => SCOPE_LABEL[s]).join(' · ')} · made {formatDateTime(k.createdAt, tz)}
          {k.expiresAt ? ` · expires ${formatDateTime(k.expiresAt, tz)}` : ' · never expires'}
          {k.lastUsedAt ? ` · last used ${formatDateTime(k.lastUsedAt, tz)}` : ' · not used yet'}
        </p>
      </div>
      <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} onClick={onRevoke} className="hover:text-tone-rose">
        Revoke
      </Button>
    </li>
  );
}

/**
 * Settings → API keys (ADR 0011): keys for the user's own programs, such as an uploader on their
 * PC. Every user manages their own; a key reaches only that user's workspace.
 */
export function ApiKeysSection() {
  const me = useMe();
  const keys = useQuery(apiKeysQuery);
  const qc = useQueryClient();
  const toast = useToast();
  const [secret, setSecret] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const revoke = useMutation({
    mutationFn: (id: string) => api.revokeApiKey({ params: { id } }),
    onSuccess: () => {
      setRevoking(null);
      void qc.invalidateQueries({ queryKey: qk.apiKeys });
      toast.success('Key revoked', 'It stopped working at once.');
    },
    onError: (err) => {
      setRevoking(null);
      toast.problem(err, 'Could not revoke the key');
    },
  });
  const list = keys.data?.keys ?? [];

  return (
    <GlassPanel as="section" aria-labelledby="api-keys-title">
      <PanelTitle icon={<KeySquare size={16} strokeWidth={2} className="text-tone-indigo" aria-hidden="true" />}>
        <span id="api-keys-title">API keys</span>
      </PanelTitle>
      <p className="-mt-1 mb-4 text-sm text-ink-2">
        For your own programs, such as an uploader on your PC. A key works only in your workspace, only for what you allow, and stops at once when you revoke it. You can have up to {API_KEY_MAX_PER_USER}.
      </p>
      <div className="space-y-4">
        {secret ? <NewKey secret={secret} onDone={() => setSecret(null)} /> : <CreateKeyForm onCreated={setSecret} />}
        {keys.isPending ? (
          <Skeleton className="h-12" />
        ) : keys.isError ? (
          <ProblemPanel compact error={keys.error} onRetry={() => void keys.refetch()} />
        ) : list.length === 0 ? (
          <p className="text-sm text-ink-2">No keys yet.</p>
        ) : (
          <ul className="space-y-1.5">
            {list.map((k) => (
              <KeyRow key={k.id} k={k} tz={me.workspace.timezone} onRevoke={() => setRevoking(k)} />
            ))}
          </ul>
        )}
      </div>
      <ConfirmDialog
        open={revoking !== null}
        onClose={() => setRevoking(null)}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
        busy={revoke.isPending}
        tone="danger"
        title={`Revoke “${revoking?.name ?? ''}”?`}
        body="Programs using it stop working at once. Posts it already made stay as they are."
        confirmLabel="Revoke key"
      />
    </GlassPanel>
  );
}
