import { putAppCredentialBodySchema, type AppCredential, type AppCredentialPlatform } from '@cloudclipp/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Save } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { CopyField } from '../../components/CopyButton';
import { Button, Field, Input, useToast } from '../../components/ui';
import { api, ApiError } from '../../lib/api';
import { connectorUi } from '../../lib/connector-ui';
import { qk } from '../../lib/queries';

/**
 * Owner's own platform app (Settings → Platform apps, and inline in the connect wizard of OAuth platforms).
 * The secret is write-only: once saved it shows as "•••• saved" and is never read back.
 */
export function AppCredentialForm({ platform, existing, redirectUris, onSaved, compact }: { platform: AppCredentialPlatform; existing: AppCredential | undefined; redirectUris: readonly string[]; onSaved?: () => void; compact?: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [clientId, setClientId] = useState(existing?.clientId ?? '');
  const [secret, setSecret] = useState('');
  const [replacing, setReplacing] = useState(!existing?.hasSecret);
  const [errors, setErrors] = useState<{ clientId?: string; clientSecret?: string }>({});

  const save = useMutation({
    mutationFn: (body: { clientId: string; clientSecret?: string }) => api.putAppCredential({ params: { platform }, body }),
    onSuccess: () => {
      setSecret('');
      setReplacing(false);
      void qc.invalidateQueries({ queryKey: qk.appCredentials });
      void qc.invalidateQueries({ queryKey: qk.connectors });
      toast.success('App saved', 'The secret is stored encrypted and will not be shown again.');
      onSaved?.();
    },
    onError: (err) => {
      if (err instanceof ApiError) setErrors({ clientId: err.fieldError('clientId'), clientSecret: err.fieldError('clientSecret') });
      toast.problem(err, 'Could not save the app');
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const needSecret = replacing || !existing?.hasSecret;
    const body = { clientId: clientId.trim(), ...(needSecret ? { clientSecret: secret.trim() } : {}) };
    const parsed = putAppCredentialBodySchema.safeParse(body);
    const next: typeof errors = {};
    if (!parsed.success) for (const i of parsed.error.issues) if (i.path[0] === 'clientId') next.clientId = 'Paste the client ID';
    if (needSecret && !secret.trim()) next.clientSecret = 'Paste the client secret';
    setErrors(next);
    if (Object.keys(next).length || !parsed.success) return;
    save.mutate(body);
  };

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <div className={compact ? 'space-y-4' : 'grid gap-4 md:grid-cols-2'}>
        <Field label="Client ID" error={errors.clientId} required>
          <Input value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off" spellCheck={false} placeholder={connectorUi(platform).connect.clientIdPlaceholder ?? 'Client ID'} />
        </Field>
        <Field label="Client secret" error={errors.clientSecret} required={replacing} hint={replacing ? 'Write-only: stored encrypted, never shown again.' : undefined}>
          {replacing ? (
            <Input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="new-password" spellCheck={false} leading={<KeyRound size={15} strokeWidth={1.75} />} />
          ) : (
            <div className="flex h-10 items-center justify-between gap-2 rounded-control border border-hairline bg-white/75 pr-1 pl-3">
              <span className="font-mono text-sm text-ink-2" aria-label="Secret saved">
                •••• saved
              </span>
              <button type="button" onClick={() => setReplacing(true)} className="cc-focus rounded-lg px-2.5 py-1 text-xs font-bold text-tone-violet hover:bg-white">
                Replace
              </button>
            </div>
          )}
        </Field>
      </div>
      {redirectUris.length ? (
        <div className="space-y-1.5">
          <p className="text-xs font-bold text-ink-2">Authorized redirect URLs (add them to your app)</p>
          {redirectUris.map((u) => (
            <CopyField key={u} value={u} label="Copy redirect URI" />
          ))}
        </div>
      ) : null}
      <div className="flex justify-end">
        <Button type="submit" variant="primary" loading={save.isPending} icon={<Save size={16} />}>
          Save app
        </Button>
      </div>
    </form>
  );
}
