import {
  connectFacebookTokenBodySchema,
  connectInstagramTokenBodySchema,
  IDEMPOTENCY_STRATEGIES,
  isOAuthConnect,
  PLATFORMS,
  SANDBOX_IDEMPOTENCY_INFO,
  SANDBOX_PROFILE_INFO,
  SANDBOX_PROFILES,
  type AppCredentialPlatform,
  type ConnectFacebookTokenBody,
  type ConnectFacebookTokenResponse,
  type ConnectInstagramTokenBody,
  type ConnectInstagramTokenResponse,
  type ConnectKind,
  type ConnectorId,
  type IdempotencyStrategy,
  type SandboxProfile,
} from '@cloudclipp/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight, BookOpen, CheckCircle2, ExternalLink, Eye, EyeOff, KeyRound, ShieldCheck, TriangleAlert } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Burst } from '../../components/Burst';
import { GuideDrawer } from '../../components/GuideDrawer';
import { PlatformIcon } from '../../components/PlatformIcon';
import { Button, Dialog, Field, Input, RadioCards, Skeleton, useToast } from '../../components/ui';
import { api, ApiError } from '../../lib/api';
import { connectorUi, defaultRedirectUris, oauthStartUrl } from '../../lib/connector-ui';
import { SPRING } from '../../lib/motion';
import { appCredentialsQuery, connectorsQuery, qk } from '../../lib/queries';
import { useMe, useSandboxEnabled, useTimeZone } from '../../lib/session';
import { formatDateTime } from '../../lib/time';
import { AppCredentialForm } from '../settings/AppCredentialForm';

export interface ConnectorChoice {
  id: ConnectorId;
  name: string;
  connect: ConnectKind;
  appCredential: 'none' | 'required';
  scopes: readonly string[];
  issues: readonly { code: string; message: string }[];
}

/** Connectors from GET /api/connectors, or the shared platform data while the server part is unavailable. */
export function useConnectorChoices(): { items: ConnectorChoice[]; pending: boolean } {
  const q = useQuery(connectorsQuery);
  const sandbox = useSandboxEnabled();
  return useMemo(() => {
    if (q.data) return { pending: false, items: q.data.items.map((c) => ({ id: c.id, name: c.name, connect: c.connect, appCredential: c.appCredential, scopes: c.scopes, issues: c.setup.issues })) };
    const ids = (Object.keys(PLATFORMS) as ConnectorId[]).filter((id) => sandbox || PLATFORMS[id].connect !== 'none');
    return {
      pending: q.isPending,
      items: ids.map((id) => ({ id, name: PLATFORMS[id].name, connect: PLATFORMS[id].connect, appCredential: PLATFORMS[id].appCredential, scopes: PLATFORMS[id].scopes, issues: [] })),
    };
  }, [q.data, q.isPending, sandbox]);
}

function StepDots({ steps, current }: { steps: readonly string[]; current: number }) {
  return (
    <ol className="mt-3 flex items-center gap-2" aria-label="Steps">
      {steps.map((s, i) => (
        <li key={s} className="flex items-center gap-2" aria-current={i === current ? 'step' : undefined}>
          <span className={i <= current ? 'cc-accent-bg h-1.5 w-8 rounded-full' : 'h-1.5 w-8 rounded-full bg-slate-200'} aria-hidden="true" />
          <span className="sr-only">
            Step {i + 1}: {s}
            {i === current ? ' (current)' : ''}
          </span>
        </li>
      ))}
    </ol>
  );
}

function Picker({ choices, pending, onPick }: { choices: ConnectorChoice[]; pending: boolean; onPick: (id: ConnectorId) => void }) {
  if (pending)
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Skeleton rounded="card" className="h-36" />
        <Skeleton rounded="card" className="h-36" />
        <Skeleton rounded="card" className="h-36" />
      </div>
    );
  return (
    <ul className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      {choices.map((c) => (
        <li key={c.id}>
          <button type="button" onClick={() => onPick(c.id)} className="cc-glass cc-lift cc-focus cc-press flex h-full w-full flex-col items-start gap-2 rounded-card p-4 text-left [--cc-focus-radius:20px]">
            <PlatformIcon id={c.id} size={20} />
            <span className="text-base font-extrabold text-ink">{c.name}</span>
            <span className="text-xs leading-snug text-ink-2">{connectorUi(c.id).connect.blurb}</span>
            {c.issues.length ? (
              <span className="mt-auto flex flex-col gap-1">
                {c.issues.map((i) => (
                  <span key={i.code} className="flex items-start gap-1 rounded-lg bg-amber-50/90 px-2 py-1 text-[11px] leading-snug font-semibold text-tone-amber">
                    <TriangleAlert size={12} className="mt-px shrink-0" aria-hidden="true" />
                    {i.message}
                  </span>
                ))}
              </span>
            ) : null}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** token_paste: (1) before you start, (2) paste, (3) confirmation (ui.md §3.6). */
function TokenPasteFlow({ choice, step, setStep, onDone, reconnect }: { choice: ConnectorChoice; step: number; setStep: (n: number) => void; onDone: () => void; reconnect: boolean }) {
  const ui = connectorUi(choice.id);
  const tz = useTimeZone();
  const qc = useQueryClient();
  const [token, setToken] = useState('');
  const [show, setShow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // platforms/instagram.md §3: the lifetime comes from the owner's Meta login configuration; nothing is pre-selected.
  const [expiry, setExpiry] = useState<'never' | 'days' | undefined>(undefined);
  const [days, setDays] = useState('');
  const [expiryError, setExpiryError] = useState<string | null>(null);
  const [guide, setGuide] = useState(false);
  const [result, setResult] = useState<ConnectInstagramTokenResponse | null>(null);
  const { isOwner } = useMe();

  const connect = useMutation({
    mutationFn: (body: ConnectInstagramTokenBody) => api.connectInstagramToken({ body }),
    onSuccess: (res) => {
      setToken('');
      setResult(res);
      setStep(2);
      void qc.invalidateQueries({ queryKey: qk.channels });
    },
    onError: (err) => {
      setToken('');
      setError(err instanceof ApiError ? [err.title, err.detail].filter(Boolean).join(': ') : 'Could not connect');
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (expiry === undefined) {
      setExpiryError('Choose how long the token lasts');
    }
    const tokenLifetimeDays = expiry === 'days' ? (days.trim() === '' ? Number.NaN : Number(days)) : null;
    const parsed = connectInstagramTokenBodySchema.safeParse({ accessToken: token, tokenLifetimeDays });
    const tokenIssue = parsed.success ? undefined : parsed.error.issues.find((i) => i.path[0] === 'accessToken');
    const daysIssue = parsed.success ? undefined : parsed.error.issues.find((i) => i.path[0] === 'tokenLifetimeDays');
    setError(tokenIssue ? tokenIssue.message : null);
    if (expiry !== undefined) setExpiryError(daysIssue ? daysIssue.message : null);
    if (!parsed.success || expiry === undefined) return;
    connect.mutate(parsed.data);
  };

  return (
    <>
      {step === 0 ? (
        <div className="space-y-4">
          {!isOwner ? (
            <p className="rounded-control border border-tone-amber/30 bg-white/75 p-3 text-sm text-ink-2" role="note">
              {choice.name} connects through the Meta app of this Cloudy's owner. Ask the owner to add your {choice.name} account as a tester on their app and to help you generate a token, then paste it on the next step.
            </p>
          ) : null}
          <p className="text-sm text-ink-2">{reconnect ? 'Generate a fresh token in your Meta app, then paste it on the next step. The channel keeps its history.' : 'This takes about 20 minutes the first time. Tick off each item:'}</p>
          <ul className="space-y-2">
            {(ui.connect.checklist ?? []).map((item) => (
              <li key={item} className="flex items-start gap-2.5 rounded-control bg-white/70 p-3 text-sm text-ink">
                <CheckCircle2 size={17} strokeWidth={1.75} className="mt-0.5 shrink-0 text-tone-emerald" aria-hidden="true" />
                {item}
              </li>
            ))}
          </ul>
          {ui.connect.guide ? (
            <Button variant="soft" icon={<BookOpen size={16} />} onClick={() => setGuide(true)}>
              Open the step-by-step guide
            </Button>
          ) : null}
        </div>
      ) : step === 1 ? (
        <form id="token-form" onSubmit={submit} className="space-y-4" noValidate>
          <Field label="Access token" error={error} hint={ui.connect.tokenHelp} required>
            <Input
              type={show ? 'text' : 'password'}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              leading={<KeyRound size={15} strokeWidth={1.75} />}
              trailing={
                <button type="button" onClick={() => setShow((s) => !s)} className="cc-focus rounded-md p-1.5 text-muted-strong hover:text-ink" aria-label={show ? 'Hide token' : 'Show token'}>
                  {show ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              }
            />
          </Field>
          <div>
            <p id="token-expiry" className="mb-1.5 text-xs font-bold text-ink-2">
              How long does this token last? <span className="text-tone-rose">*</span>
            </p>
            <RadioCards
              labelledBy="token-expiry"
              describedBy="token-expiry-help"
              value={expiry}
              onValueChange={(v) => {
                setExpiry(v);
                setExpiryError(null);
              }}
              invalid={expiryError !== null && expiry === undefined}
              columns={2}
              size="sm"
              options={[
                { value: 'never', label: 'Never expires' },
                { value: 'days', label: 'A number of days' },
              ]}
            />
            <p id="token-expiry-help" className="mt-1.5 text-xs text-muted-strong">
              {ui.connect.expiryHelp ?? 'Your Meta app shows this when you set up the token.'}
            </p>
            {expiry === undefined && expiryError ? <p className="mt-1 text-xs font-semibold text-tone-rose">{expiryError}</p> : null}
          </div>
          {expiry === 'days' ? (
            <Field label="Days until it expires" error={expiryError} required>
              <Input type="number" inputMode="numeric" min={1} step={1} value={days} onChange={(e) => setDays(e.target.value)} />
            </Field>
          ) : null}
          <p className="flex items-start gap-2 text-xs text-ink-2">
            <ShieldCheck size={15} className="mt-0.5 shrink-0 text-tone-emerald" aria-hidden="true" />
            The token goes straight to your Cloudy server, which checks it with {choice.name} and stores it encrypted. It is never shown again.
          </p>
          <p className="text-xs text-muted-strong">Needs: {choice.scopes.join(', ')}</p>
        </form>
      ) : result ? (
        <motion.div initial={{ opacity: 0, scale: 0.97 }} animate={{ opacity: 1, scale: 1 }} transition={SPRING} className="relative flex flex-col items-center gap-3 py-4 text-center">
          <Burst burstKey={1} />
          <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-white text-tone-emerald shadow-lg" aria-hidden="true">
            <CheckCircle2 size={28} strokeWidth={1.75} />
          </span>
          <h3 className="text-lg font-extrabold text-ink">{result.reconnected ? 'Reconnected' : 'Connected'} @{result.account.username}</h3>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-left text-sm">
            <dt className="font-semibold text-ink-2">Account type</dt>
            <dd className="text-ink">{result.account.accountType === 'MEDIA_CREATOR' ? 'Creator' : result.account.accountType === 'BUSINESS' ? 'Business' : 'Professional'}</dd>
            <dt className="font-semibold text-ink-2">Token expires</dt>
            <dd className="text-ink">{result.account.expiresAt ? `about ${formatDateTime(result.account.expiresAt, tz)}` : 'Never'}</dd>
          </dl>
          <p className="max-w-sm text-xs text-ink-2">
            {result.account.expiresAt
              ? 'Cloudy warns you two weeks and three days before it ends. Then generate a new token and use Reconnect.'
              : 'If Meta ever stops the token, Cloudy tells you and asks for a new one.'}
          </p>
        </motion.div>
      ) : null}
      <WizardFooter>
        {step === 0 ? (
          <Button variant="primary" iconRight={<ArrowRight size={16} />} onClick={() => setStep(1)}>
            I'm ready
          </Button>
        ) : step === 1 ? (
          <>
            <Button variant="ghost" icon={<ArrowLeft size={16} />} onClick={() => setStep(0)}>
              Back
            </Button>
            <Button type="submit" form="token-form" variant="primary" loading={connect.isPending}>
              Connect
            </Button>
          </>
        ) : (
          <Button variant="primary" onClick={onDone}>
            Done
          </Button>
        )}
      </WizardFooter>
      {ui.connect.guide ? <GuideDrawer guide={ui.connect.guide} open={guide} onClose={() => setGuide(false)} /> : null}
    </>
  );
}

/**
 * token_paste with `tokenFlow: 'pick-page'` (platforms/facebook.md §2): (1) before you start, (2) paste
 * the token, and pick a Page when it covers several, (3) confirmation. The server reads the expiry.
 */
function PagePickFlow({ choice, step, setStep, onDone, reconnect }: { choice: ConnectorChoice; step: number; setStep: (n: number) => void; onDone: () => void; reconnect: boolean }) {
  const ui = connectorUi(choice.id);
  const tz = useTimeZone();
  const qc = useQueryClient();
  const [token, setToken] = useState('');
  const [show, setShow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [guide, setGuide] = useState(false);
  // Set when the token covers several Pages; the token stays in this form until the person picks one.
  const [pages, setPages] = useState<{ id: string; name: string }[] | null>(null);
  const [pageId, setPageId] = useState<string | undefined>(undefined);
  const [pageError, setPageError] = useState<string | null>(null);
  const [result, setResult] = useState<Extract<ConnectFacebookTokenResponse, { status: 'connected' }> | null>(null);
  const { isOwner } = useMe();

  const connect = useMutation({
    mutationFn: (body: ConnectFacebookTokenBody) => api.connectFacebookToken({ body }),
    onSuccess: (res) => {
      if (res.status === 'choose_page') {
        setPages(res.pages);
        setPageId(undefined);
        setPageError(null);
        return;
      }
      setToken('');
      setPages(null);
      setResult(res);
      setStep(2);
      void qc.invalidateQueries({ queryKey: qk.channels });
    },
    onError: (err) => {
      setToken('');
      setPages(null);
      setError(err instanceof ApiError ? [err.title, err.detail].filter(Boolean).join(': ') : 'Could not connect');
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (pages && pageId === undefined) {
      setPageError('Choose the Page to connect');
      return;
    }
    const parsed = connectFacebookTokenBodySchema.safeParse({ accessToken: token, ...(pages && pageId ? { pageId } : {}) });
    const tokenIssue = parsed.success ? undefined : parsed.error.issues.find((i) => i.path[0] === 'accessToken');
    setError(tokenIssue ? tokenIssue.message : null);
    if (!parsed.success) return;
    connect.mutate(parsed.data);
  };

  return (
    <>
      {step === 0 ? (
        <div className="space-y-4">
          {!isOwner ? (
            <p className="rounded-control border border-tone-amber/30 bg-white/75 p-3 text-sm text-ink-2" role="note">
              {choice.name} connects through the Meta app of this Cloudy's owner. Ask the owner to give your Facebook account a role on their app, then make a token as the guide shows and paste it on the next step.
            </p>
          ) : null}
          <p className="text-sm text-ink-2">{reconnect ? 'Make a fresh long-lived token, then paste it on the next step. The channel keeps its history.' : 'This takes about 10 minutes the first time. Tick off each item:'}</p>
          <ul className="space-y-2">
            {(ui.connect.checklist ?? []).map((item) => (
              <li key={item} className="flex items-start gap-2.5 rounded-control bg-white/70 p-3 text-sm text-ink">
                <CheckCircle2 size={17} strokeWidth={1.75} className="mt-0.5 shrink-0 text-tone-emerald" aria-hidden="true" />
                {item}
              </li>
            ))}
          </ul>
          {ui.connect.guide ? (
            <Button variant="soft" icon={<BookOpen size={16} />} onClick={() => setGuide(true)}>
              Open the step-by-step guide
            </Button>
          ) : null}
        </div>
      ) : step === 1 ? (
        <form id="page-token-form" onSubmit={submit} className="space-y-4" noValidate>
          <Field label="Access token" error={error} hint={ui.connect.tokenHelp} required>
            <Input
              type={show ? 'text' : 'password'}
              value={token}
              onChange={(e) => {
                setToken(e.target.value);
                setPages(null);
              }}
              autoComplete="off"
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              leading={<KeyRound size={15} strokeWidth={1.75} />}
              trailing={
                <button type="button" onClick={() => setShow((s) => !s)} className="cc-focus rounded-md p-1.5 text-muted-strong hover:text-ink" aria-label={show ? 'Hide token' : 'Show token'}>
                  {show ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              }
            />
          </Field>
          {pages ? (
            <div>
              <p id="page-choice" className="mb-1.5 text-xs font-bold text-ink-2">
                This token covers several Pages. Which one? <span className="text-tone-rose">*</span>
              </p>
              <RadioCards
                labelledBy="page-choice"
                value={pageId}
                onValueChange={(v) => {
                  setPageId(v);
                  setPageError(null);
                }}
                invalid={pageError !== null}
                columns={2}
                size="sm"
                options={pages.map((p) => ({ value: p.id, label: p.name, description: `Page ${p.id}` }))}
              />
              <p className="mt-1.5 text-xs text-muted-strong">To connect another of these Pages later, paste the same token again.</p>
              {pageError ? <p className="mt-1 text-xs font-semibold text-tone-rose">{pageError}</p> : null}
            </div>
          ) : null}
          <p className="flex items-start gap-2 text-xs text-ink-2">
            <ShieldCheck size={15} className="mt-0.5 shrink-0 text-tone-emerald" aria-hidden="true" />
            The token goes straight to your Cloudy server, which checks it with {choice.name}. Only the Page's own token is stored, encrypted, and it is never shown again.
          </p>
          <p className="text-xs text-muted-strong">Needs: {choice.scopes.join(', ')}</p>
        </form>
      ) : result ? (
        <motion.div initial={{ opacity: 0, scale: 0.97 }} animate={{ opacity: 1, scale: 1 }} transition={SPRING} className="relative flex flex-col items-center gap-3 py-4 text-center">
          <Burst burstKey={1} />
          <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-white text-tone-emerald shadow-lg" aria-hidden="true">
            <CheckCircle2 size={28} strokeWidth={1.75} />
          </span>
          <h3 className="text-lg font-extrabold text-ink">
            {result.reconnected ? 'Reconnected' : 'Connected'} {result.page.name}
          </h3>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-left text-sm">
            <dt className="font-semibold text-ink-2">Token expires</dt>
            <dd className="text-ink">{!result.page.expiryKnown ? 'Meta did not say' : result.page.expiresAt ? `about ${formatDateTime(result.page.expiresAt, tz)}` : 'Never'}</dd>
          </dl>
          <p className="max-w-sm text-xs text-ink-2">
            {result.page.expiresAt
              ? 'Cloudy warns you two weeks and three days before it ends. Then make a new long-lived token and use Reconnect.'
              : 'If Meta ever stops the token (a password change, or losing your role on the Page), Cloudy tells you and asks for a new one.'}
          </p>
        </motion.div>
      ) : null}
      <WizardFooter>
        {step === 0 ? (
          <Button variant="primary" iconRight={<ArrowRight size={16} />} onClick={() => setStep(1)}>
            I'm ready
          </Button>
        ) : step === 1 ? (
          <>
            <Button variant="ghost" icon={<ArrowLeft size={16} />} onClick={() => setStep(0)}>
              Back
            </Button>
            <Button type="submit" form="page-token-form" variant="primary" loading={connect.isPending}>
              {pages ? 'Connect this Page' : 'Connect'}
            </Button>
          </>
        ) : (
          <Button variant="primary" onClick={onDone}>
            Done
          </Button>
        )}
      </WizardFooter>
      {ui.connect.guide ? <GuideDrawer guide={ui.connect.guide} open={guide} onClose={() => setGuide(false)} /> : null}
    </>
  );
}

/** OAuth connectors: app credential first if missing, then the provider's consent screen. */
function OAuthFlow({ choice, reconnectChannelId }: { choice: ConnectorChoice; reconnectChannelId?: string }) {
  const ui = connectorUi(choice.id);
  // The platform apps are the owner's (ADR 0009 §2): only the owner can read or add them. Everyone
  // else learns from the connector list whether the app is there.
  const { isOwner } = useMe();
  const creds = useQuery({ ...appCredentialsQuery, enabled: isOwner });
  const [guide, setGuide] = useState(false);
  const platform = choice.id as AppCredentialPlatform;
  const existing = creds.data?.items.find((a) => a.platform === choice.id);
  const appMissing = choice.issues.some((i) => i.code === 'needs_app_credential');
  const needsApp = choice.appCredential === 'required' && (isOwner ? !existing?.hasSecret : appMissing);
  const redirectUris = creds.data?.redirectUris[choice.id] ?? defaultRedirectUris(choice.id);

  return (
    <>
      {isOwner && creds.isPending ? (
        <Skeleton rounded="card" className="h-40" />
      ) : needsApp && !isOwner ? (
        <div className="flex flex-col items-center gap-3 py-4 text-center">
          <PlatformIcon id={choice.id} size={28} />
          <p className="max-w-md text-sm text-ink-2">
            {choice.name} is not set up on this Cloudy yet. Ask the owner to add the {choice.name} app; then you can connect your own account here.
          </p>
        </div>
      ) : needsApp ? (
        <div className="space-y-4">
          <p className="text-sm text-ink-2">{ui.connect.appHelp ?? `First, add your own ${choice.name} app and paste its client ID and secret here.`}</p>
          <AppCredentialForm platform={platform} existing={existing} redirectUris={redirectUris} compact />
        </div>
      ) : (
        <div className="flex flex-col items-center gap-4 py-4 text-center">
          <PlatformIcon id={choice.id} size={28} />
          <p className="max-w-md text-sm text-ink-2">{ui.connect.signInHelp ?? `You'll sign in to ${choice.name} and allow access.`}</p>
          <a href={oauthStartUrl(choice.id, reconnectChannelId)} className="cc-accent-bg cc-focus cc-press inline-flex h-12 items-center gap-2 rounded-control px-6 text-base font-bold text-white shadow-[0_8px_24px_rgba(124,58,237,0.28)]">
            {ui.connect.oauthLabel ?? `Continue with ${choice.name}`}
            <ExternalLink size={16} aria-hidden="true" />
          </a>
          <p className="text-xs text-muted-strong">Scopes: {choice.scopes.join(' ')}</p>
        </div>
      )}
      {/* The guide walks through creating the developer app: the owner's job (ADR 0009 §2). */}
      {ui.connect.guide && isOwner ? (
        <div className="mt-4 flex justify-center">
          <Button variant="ghost" size="sm" icon={<BookOpen size={15} />} onClick={() => setGuide(true)}>
            Step-by-step guide
          </Button>
        </div>
      ) : null}
      {ui.connect.guide ? <GuideDrawer guide={ui.connect.guide} open={guide} onClose={() => setGuide(false)} /> : null}
    </>
  );
}

/** none (Sandbox): behaviour profile + idempotency strategy (ui.md §3.6). */
function NoAuthFlow({ choice, onDone }: { choice: ConnectorChoice; onDone: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [profile, setProfile] = useState<SandboxProfile>('reliable');
  const [idem, setIdem] = useState<IdempotencyStrategy>('native_key');
  const [name, setName] = useState('');
  const create = useMutation({
    mutationFn: () => api.connectSandbox({ body: { profile, idempotency: idem, ...(name.trim() ? { displayName: name.trim() } : {}) } }),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: qk.channels });
      toast.success('Channel connected', `${res.channel.displayName} is ready for launches.`);
      onDone();
    },
    onError: (err) => toast.problem(err, `Could not create the ${choice.name} channel`),
  });
  return (
    <>
      <div className="space-y-5">
        <Field label="Channel name (optional)">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Sandbox" maxLength={60} />
        </Field>
        <div>
          <p id="sb-profile" className="mb-1.5 text-xs font-bold text-ink-2">
            Behaviour profile
          </p>
          <RadioCards labelledBy="sb-profile" value={profile} onValueChange={setProfile} columns={2} size="sm" options={SANDBOX_PROFILES.map((p) => ({ value: p, label: SANDBOX_PROFILE_INFO[p].label, description: SANDBOX_PROFILE_INFO[p].description }))} />
        </div>
        <div>
          <p id="sb-idem" className="mb-1.5 text-xs font-bold text-ink-2">
            Idempotency strategy
          </p>
          <RadioCards labelledBy="sb-idem" value={idem} onValueChange={setIdem} columns={2} size="sm" options={IDEMPOTENCY_STRATEGIES.map((s) => ({ value: s, label: s.replace('_', ' '), description: SANDBOX_IDEMPOTENCY_INFO[s] }))} />
        </div>
      </div>
      <WizardFooter>
        <Button variant="primary" loading={create.isPending} onClick={() => create.mutate()}>
          Create channel
        </Button>
      </WizardFooter>
    </>
  );
}

function WizardFooter({ children }: { children: ReactNode }) {
  return <div className="mt-6 flex flex-wrap items-center justify-end gap-2 border-t border-hairline pt-4">{children}</div>;
}

const STEPS: Record<ConnectKind, readonly string[]> = {
  token_paste: ['Before you start', 'Paste the token', 'Confirm'],
  oauth2_pkce: ['Your app', 'Sign in'],
  oauth2: ['Your app', 'Sign in'],
  none: ['Options'],
};

export interface WizardStart {
  connectorId: ConnectorId;
  /** Reconnect an existing channel: token flows start at the paste step; OAuth flows pass the id along. */
  reconnectChannelId?: string;
}

/** "Connect a channel" wizard: a glass modal with steps (ui.md §3.6). */
export function ConnectWizard({ open, onClose, start }: { open: boolean; onClose: () => void; start?: WizardStart | null }) {
  const { items, pending } = useConnectorChoices();
  const [picked, setPicked] = useState<ConnectorId | null>(start?.connectorId ?? null);
  const [step, setStep] = useState(0);
  const [lastStart, setLastStart] = useState<WizardStart | null | undefined>(start);
  if (start !== lastStart) {
    setLastStart(start);
    setPicked(start?.connectorId ?? null);
    setStep(start?.reconnectChannelId ? 1 : 0);
  }
  const choice = items.find((c) => c.id === picked) ?? null;
  const close = () => {
    onClose();
    setPicked(null);
    setStep(0);
  };
  const steps = choice ? STEPS[choice.connect] : [];
  const oauth = choice ? isOAuthConnect(choice.connect) : false;
  const { isOwner } = useMe();
  const creds = useQuery({ ...appCredentialsQuery, enabled: oauth && isOwner });
  const appReady =
    choice?.appCredential !== 'required' ||
    (isOwner ? Boolean(creds.data?.items.find((a) => a.platform === choice.id)?.hasSecret) : !choice.issues.some((i) => i.code === 'needs_app_credential'));
  const current = oauth ? (appReady ? 1 : 0) : step;

  return (
    <Dialog
      open={open}
      onClose={close}
      size="lg"
      title={choice ? `${start?.reconnectChannelId ? 'Reconnect' : 'Connect'} ${choice.name}` : 'Connect a channel'}
      description={
        choice
          ? isOwner || !oauth
            ? connectorUi(choice.id).connect.blurb
            : `Sign in with ${choice.name} to connect your own account.`
          : isOwner
            ? 'Pick a platform. Each one connects through your own developer app.'
            : 'Pick a platform. You sign in to your own account; the apps belong to the owner of this Cloudy.'
      }
      headerExtra={choice && steps.length > 1 ? <StepDots steps={steps} current={current} /> : null}
    >
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={choice ? `${choice.id}-${step}` : 'pick'} initial={{ opacity: 0, x: 16 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -16 }} transition={SPRING}>
          {!choice ? (
            <Picker choices={items} pending={pending} onPick={(id) => setPicked(id)} />
          ) : choice.connect === 'token_paste' && connectorUi(choice.id).connect.tokenFlow === 'pick-page' ? (
            <PagePickFlow choice={choice} step={step} setStep={setStep} onDone={close} reconnect={Boolean(start?.reconnectChannelId)} />
          ) : choice.connect === 'token_paste' ? (
            <TokenPasteFlow choice={choice} step={step} setStep={setStep} onDone={close} reconnect={Boolean(start?.reconnectChannelId)} />
          ) : oauth ? (
            <OAuthFlow choice={choice} {...(start?.reconnectChannelId ? { reconnectChannelId: start.reconnectChannelId } : {})} />
          ) : (
            <NoAuthFlow choice={choice} onDone={close} />
          )}
        </motion.div>
      </AnimatePresence>
      {choice && !start ? (
        <button
          type="button"
          onClick={() => {
            setPicked(null);
            setStep(0);
          }}
          className="cc-focus mt-4 inline-flex items-center gap-1 rounded-md text-xs font-bold text-ink-2 hover:text-ink">
          <ArrowLeft size={13} aria-hidden="true" /> Choose another platform
        </button>
      ) : null}
      {choice?.issues.length && (isOwner || !oauth || !choice.issues.every((i) => i.code === 'needs_app_credential')) ? (
        <p className="mt-3 flex items-start gap-2 text-xs text-tone-amber">
          <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          {choice.issues.map((i) => i.message).join(' ')}
        </p>
      ) : null}
    </Dialog>
  );
}
