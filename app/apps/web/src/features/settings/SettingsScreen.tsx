import { APP_CREDENTIAL_PLATFORMS, MAX_LATENESS_MINUTES_LIMIT, PLATFORMS, workspacePatchSchema, type DoctorCheck, type DoctorStatus, type MeResponse, type WorkspacePatch } from '@cloudclipp/shared';
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { BookOpen, Building2, CheckCircle2, CircleAlert, CloudCog, KeyRound, RefreshCw, Save, ShieldAlert, Stethoscope, Trash2, TriangleAlert, XCircle } from 'lucide-react';
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { GuideDrawer } from '../../components/GuideDrawer';
import { PlatformIcon } from '../../components/PlatformIcon';
import { ProblemPanel } from '../../components/RouteStates';
import { Button, ConfirmDialog, Field, GlassPanel, Input, PanelTitle, Select, Skeleton, useToast } from '../../components/ui';
import { api, ApiError } from '../../lib/api';
import { cn } from '../../lib/cn';
import { defaultRedirectUris } from '../../lib/connector-ui';
import { appCredentialsQuery, doctorQuery, qk } from '../../lib/queries';
import { useMe } from '../../lib/session';
import { listTimeZones, zoneAbbrev } from '../../lib/time';
import { ApiKeysSection } from './ApiKeysSection';
import { AppCredentialForm } from './AppCredentialForm';
import { PageHeader } from '../../components/PageHeader';

const STATUS_ICON: Record<DoctorStatus, ReactNode> = {
  pass: <CheckCircle2 size={17} strokeWidth={1.75} className="text-tone-emerald" />,
  warn: <TriangleAlert size={17} strokeWidth={1.75} className="text-tone-amber" />,
  fail: <XCircle size={17} strokeWidth={1.75} className="text-tone-rose" />,
};
const STATUS_LABEL: Record<DoctorStatus, string> = { pass: 'Pass', warn: 'Warning', fail: 'Fail' };

function WorkspaceSection() {
  const me = useMe();
  const qc = useQueryClient();
  const toast = useToast();
  const ws = me.workspace;
  const [name, setName] = useState(ws.name);
  const [tz, setTz] = useState(ws.timezone);
  const [lateness, setLateness] = useState(String(ws.maxLatenessMinutes));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const zones = useMemo(() => {
    const all = listTimeZones();
    return all.includes(ws.timezone) ? all : [ws.timezone, ...all];
  }, [ws.timezone]);

  const save = useMutation({
    mutationFn: (body: WorkspacePatch) => api.patchWorkspace({ body }),
    onSuccess: (res) => {
      qc.setQueryData<MeResponse>(qk.me, (old) => (old ? { ...old, workspace: res.workspace } : old));
      void qc.invalidateQueries({ queryKey: qk.deliveriesRoot });
      toast.success('Workspace saved');
    },
    onError: (err) => {
      if (err instanceof ApiError) setErrors(Object.fromEntries(err.fieldErrors.map((f) => [f.path, f.message])));
      toast.problem(err, 'Could not save the workspace');
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const body: Record<string, unknown> = {};
    if (name.trim() !== ws.name) body.name = name.trim();
    if (tz !== ws.timezone) body.timezone = tz;
    if (Number(lateness) !== ws.maxLatenessMinutes) body.maxLatenessMinutes = Number(lateness);
    if (Object.keys(body).length === 0) return toast.info('Nothing changed');
    const parsed = workspacePatchSchema.safeParse(body);
    if (!parsed.success) {
      setErrors(Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0] ?? 'form'), i.message])));
      return;
    }
    setErrors({});
    save.mutate(parsed.data);
  };

  return (
    <GlassPanel as="section" aria-labelledby="ws-title">
      <PanelTitle icon={<Building2 size={16} strokeWidth={2} className="text-tone-violet" aria-hidden="true" />}>
        <span id="ws-title">Workspace</span>
      </PanelTitle>
      <form onSubmit={submit} className="space-y-4" noValidate>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <Field label="Name" error={errors.name} required>
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
          </Field>
          <Field label="Time zone" error={errors.timezone} hint={`Every date and time is shown in ${tz} (${zoneAbbrev(tz)}).`}>
            <Select value={tz} onValueChange={setTz} options={zones.map((z) => ({ value: z, label: z }))} />
          </Field>
          <Field label="Max lateness (minutes)" error={errors.maxLatenessMinutes} hint="After due time + this, a post is marked missed instead of published late.">
            <Input type="number" inputMode="numeric" min={1} max={MAX_LATENESS_MINUTES_LIMIT} value={lateness} onChange={(e) => setLateness(e.target.value)} />
          </Field>
        </div>
        <div className="flex justify-end">
          <Button type="submit" variant="primary" icon={<Save size={16} />} loading={save.isPending}>
            Save workspace
          </Button>
        </div>
      </form>
    </GlassPanel>
  );
}

function PlatformAppsSection() {
  const { data } = useSuspenseQuery(appCredentialsQuery);
  const qc = useQueryClient();
  const toast = useToast();
  const [removing, setRemoving] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: (platform: (typeof APP_CREDENTIAL_PLATFORMS)[number]) => api.deleteAppCredential({ params: { platform } }),
    onSuccess: () => {
      setRemoving(null);
      void qc.invalidateQueries({ queryKey: qk.appCredentials });
      toast.success('App removed');
    },
    onError: (err) => {
      setRemoving(null);
      toast.problem(err, 'Could not remove the app');
    },
  });
  return (
    <GlassPanel as="section" aria-labelledby="apps-title">
      <PanelTitle icon={<KeyRound size={16} strokeWidth={2} className="text-tone-indigo" aria-hidden="true" />}>
        <span id="apps-title">Platform apps</span>
      </PanelTitle>
      <p className="-mt-1 mb-4 text-sm text-ink-2">Your own developer apps. Cloudy signs in to each platform through them.</p>
      <div className="space-y-5">
        {APP_CREDENTIAL_PLATFORMS.map((p) => {
          const existing = data.items.find((a) => a.platform === p);
          const uris = data.redirectUris[p] ?? defaultRedirectUris(p);
          return (
            <div key={p} className="rounded-card border border-white/70 bg-white/55 p-4">
              <div className="mb-3 flex items-center justify-between gap-3">
                <h3 className="flex items-center gap-2 text-sm font-extrabold text-ink">
                  <PlatformIcon id={p} size={14} /> {PLATFORMS[p].name}
                  {existing ? <span className="text-xs font-semibold text-tone-emerald">saved</span> : <span className="text-xs font-semibold text-muted-strong">not set</span>}
                </h3>
                {existing ? (
                  <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} onClick={() => setRemoving(p)} className="hover:text-tone-rose">
                    Remove
                  </Button>
                ) : null}
              </div>
              <AppCredentialForm key={existing?.updatedAt ?? 'new'} platform={p} existing={existing} redirectUris={uris} />
              <ConfirmDialog
                open={removing === p}
                onClose={() => setRemoving(null)}
                onConfirm={() => remove.mutate(p)}
                busy={remove.isPending}
                tone="danger"
                title={`Remove the ${PLATFORMS[p].name} app?`}
                body="Connected channels that use it can no longer refresh their access and will need a new app to reconnect."
                confirmLabel="Remove app"
              />
            </div>
          );
        })}
      </div>
    </GlassPanel>
  );
}

function DoctorList({ checks }: { checks: readonly DoctorCheck[] }) {
  return (
    <ul className="space-y-1.5">
      {checks.map((c) => (
        <li key={c.id} className="flex items-start gap-3 rounded-control bg-white/65 p-3">
          <span className="mt-0.5 shrink-0" role="img" aria-label={STATUS_LABEL[c.status]}>
            {STATUS_ICON[c.status]}
          </span>
          <div className="min-w-0">
            <p className="text-sm font-bold text-ink">{c.label}</p>
            <p className="text-xs break-words text-ink-2">{c.detail}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}

function MediaSection() {
  const doctor = useQuery(doctorQuery);
  const [guide, setGuide] = useState(false);
  const check = doctor.data?.checks.find((c) => c.id === 'media_public_url');
  return (
    <GlassPanel as="section" aria-labelledby="media-title">
      <PanelTitle icon={<CloudCog size={16} strokeWidth={2} className="text-tone-cyan" aria-hidden="true" />}>
        <span id="media-title">Media publishing</span>
      </PanelTitle>
      <p className="-mt-1 mb-4 text-sm text-ink-2">
        Instagram downloads media from a public HTTPS link. On Hostinger that is your site's own address, so leave <code className="rounded bg-slate-100 px-1 font-mono text-xs">MEDIA_PUBLIC_URL</code> unset. On a PC, set it in{' '}
        <code className="rounded bg-slate-100 px-1 font-mono text-xs">.env</code> to your tunnel address (it serves only signed media links), then restart Cloudy.
      </p>
      <div className="rounded-control bg-white/65 p-3" aria-live="polite">
        {doctor.isPending || doctor.isFetching ? (
          <Skeleton className="h-10" />
        ) : doctor.isError ? (
          <ProblemPanel compact error={doctor.error} />
        ) : check ? (
          <div className="flex items-start gap-3">
            <span className="mt-0.5 shrink-0" role="img" aria-label={STATUS_LABEL[check.status]}>
              {STATUS_ICON[check.status]}
            </span>
            <div className="min-w-0">
              <p className="text-sm font-bold text-ink">{check.status === 'pass' ? 'Reachable' : check.status === 'warn' ? 'Not set up' : 'Not reachable'}</p>
              <p className="font-mono text-xs break-all text-ink-2">{check.detail}</p>
            </div>
          </div>
        ) : (
          <p className="text-sm text-ink-2">The server did not report a public media check.</p>
        )}
      </div>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button variant="primary" icon={<RefreshCw size={15} />} loading={doctor.isFetching} onClick={() => void doctor.refetch()}>
          Test public access
        </Button>
        <Button variant="soft" icon={<BookOpen size={15} />} onClick={() => setGuide(true)}>
          Tunnel guide (PC only)
        </Button>
      </div>
      <GuideDrawer guide="public-media-tunnel" open={guide} onClose={() => setGuide(false)} />
    </GlassPanel>
  );
}

function SystemSection() {
  const doctor = useQuery(doctorQuery);
  const summary = doctor.data?.summary;
  return (
    <GlassPanel as="section" aria-labelledby="sys-title">
      <PanelTitle
        icon={<Stethoscope size={16} strokeWidth={2} className="text-tone-emerald" aria-hidden="true" />}
        action={
          <Button size="sm" variant="soft" icon={<RefreshCw size={14} />} loading={doctor.isFetching} onClick={() => void doctor.refetch()}>
            Run checks
          </Button>
        }
      >
        <span id="sys-title">System</span>
      </PanelTitle>
      <div className="mb-4 flex items-start gap-3 rounded-control border border-tone-amber/30 bg-white/75 p-3.5">
        <ShieldAlert size={20} strokeWidth={1.75} className="mt-0.5 shrink-0 text-tone-amber" aria-hidden="true" />
        <div className="text-sm text-ink-2">
          <p className="font-bold text-ink">Back up your encryption key</p>
          <p>
            <code className="rounded bg-slate-100 px-1 font-mono text-xs">CLOUDCLIPP_KEK</code> in <code className="rounded bg-slate-100 px-1 font-mono text-xs">.env</code> encrypts every token. Keep a copy somewhere safe and separate from database backups: losing it means
            reconnecting every channel.
          </p>
        </div>
      </div>
      {summary ? (
        <p className={cn('mb-3 flex items-center gap-2 text-sm font-semibold', summary.fail ? 'text-tone-rose' : summary.warn ? 'text-tone-amber' : 'text-tone-emerald')}>
          <CircleAlert size={15} aria-hidden="true" />
          {summary.pass} passed · {summary.warn} warnings · {summary.fail} failed
        </p>
      ) : null}
      {doctor.isPending ? (
        <div className="space-y-2">
          <Skeleton className="h-12" />
          <Skeleton className="h-12" />
          <Skeleton className="h-12" />
        </div>
      ) : doctor.isError ? (
        <ProblemPanel compact error={doctor.error} onRetry={() => void doctor.refetch()} />
      ) : (
        <DoctorList checks={doctor.data.checks} />
      )}
    </GlassPanel>
  );
}

/**
 * Settings (ui.md §3.7): workspace, API keys, platform apps, media publishing, system doctor. The
 * platform apps and the install's checks are the owner's (ADR 0009); everyone else sees their
 * workspace, their own API keys (ADR 0011) and their storage.
 */
export function SettingsScreen() {
  const me = useMe();
  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <PageHeader eyebrow="Control room" title="Settings" />
      <WorkspaceSection />
      <ApiKeysSection />
      {me.isOwner ? (
        <>
          <PlatformAppsSection />
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <MediaSection />
            <SystemSection />
          </div>
        </>
      ) : (
        <StorageSection />
      )}
    </div>
  );
}

/** An invited user's own storage against the cap the owner set (ADR 0009 §3). */
function StorageSection() {
  const { storage } = useMe();
  const MB = 1024 * 1024;
  const fmt = (b: number) => (b >= 1024 * MB ? `${(b / (1024 * MB)).toFixed(1)} GB` : `${Math.ceil(b / MB)} MB`);
  const pct = storage.limitMb ? Math.min(100, (storage.usedBytes / (storage.limitMb * MB)) * 100) : storage.limitMb === 0 ? 100 : 0;
  return (
    <GlassPanel as="section" aria-labelledby="storage-title">
      <PanelTitle icon={<CloudCog size={16} strokeWidth={2} className="text-tone-cyan" aria-hidden="true" />}>
        <span id="storage-title">Storage</span>
      </PanelTitle>
      <p className="text-sm text-ink-2">
        <span className="font-bold text-ink">{fmt(storage.usedBytes)}</span>
        {storage.limitMb === null ? ' of media kept in Cloudy.' : ` of ${fmt(storage.limitMb * MB)} used by your uploads and their fixed copies. Delete media you no longer need, or ask the owner for more space.`}
      </p>
      {storage.limitMb !== null ? (
        <div className="mt-3 h-2 w-full overflow-hidden rounded-pill bg-slate-200/80" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-label="Storage used">
          <div className={cn('h-full rounded-pill', pct >= 90 ? 'bg-tone-rose' : pct >= 70 ? 'bg-tone-amber' : 'bg-tone-emerald')} style={{ width: `${pct}%` }} />
        </div>
      ) : null}
    </GlassPanel>
  );
}
