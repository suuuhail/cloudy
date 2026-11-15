import { signInBodySchema, signUpBodySchema } from '@cloudclipp/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { ArrowRight, Lock, Mail, User } from 'lucide-react';
import { motion } from 'motion/react';
import { useState, type FormEvent } from 'react';
import { Logo } from '../../components/Brand';
import { Button, Field, GlassPanel, Input, Skeleton } from '../../components/ui';
import { ApiError, authApi } from '../../lib/api';
import { SPRING } from '../../lib/motion';
import { installQuery, qk } from '../../lib/queries';

type FieldErrors = Partial<Record<'name' | 'email' | 'password' | 'setupKey', string>>;

function zodFieldErrors(issues: readonly { path: readonly PropertyKey[]; message: string }[]): FieldErrors {
  const out: FieldErrors = {};
  for (const i of issues) {
    const k = i.path[0];
    if ((k === 'name' || k === 'email' || k === 'password') && !out[k]) out[k] = i.message;
  }
  return out;
}

/** Only same-app paths are followed after sign-in. */
export function safeNext(next: string | undefined): string {
  // A backslash is refused too: some browsers read "/\\host" as "//host", another site.
  return next && next.startsWith('/') && !next.startsWith('//') && !next.includes('\\') && !next.startsWith('/signin') ? next : '/';
}

/**
 * Sign up / sign in (ui.md §3.1): a centred glass card over the aurora. Sign-up appears only while
 * the install has no owner; after that, accounts come from invite links (/join, ADR 0009).
 */
export function AuthScreen({ next }: { next?: string }) {
  const install = useQuery(installQuery);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [setupKey, setSetupKey] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<{ title: string; detail?: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const signUp = install.data ? !install.data.hasOwner : false;
  const needsSetupKey = signUp && install.data?.setupKeyRequired === true;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const parsed = signUp ? signUpBodySchema.safeParse({ name, email, password }) : signInBodySchema.safeParse({ email, password });
    if (!parsed.success) {
      setErrors(zodFieldErrors(parsed.error.issues));
      return;
    }
    if (needsSetupKey && setupKey.trim() === '') {
      setErrors({ setupKey: 'Enter the setup key from your hosting settings.' });
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      if (signUp) await authApi.signUp({ name: name.trim(), email: email.trim(), password }, needsSetupKey ? { setupKey: setupKey.trim() } : {});
      else await authApi.signIn({ email: email.trim(), password });
      await qc.invalidateQueries({ queryKey: qk.me });
      await qc.invalidateQueries({ queryKey: qk.install });
      await navigate({ to: safeNext(next) });
    } catch (err) {
      if (err instanceof ApiError) {
        setFormError({ title: err.title, ...(err.detail ? { detail: err.detail } : {}) });
        setErrors(zodFieldErrors(err.fieldErrors.map((f) => ({ path: [f.path], message: f.message }))));
        if (err.code === 'invite_required') void install.refetch();
      } else setFormError({ title: 'Something went wrong' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="relative z-10 flex min-h-dvh items-center justify-center p-4">
      <motion.div initial={{ opacity: 0, y: 18, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} transition={SPRING} className="w-full max-w-md">
        <GlassPanel strong pad="lg" className="w-full">
          <div className="mb-6 flex flex-col items-center gap-3 text-center">
            <Logo />
            {install.isPending ? (
              <Skeleton className="h-5 w-48" />
            ) : (
              <>
                <h1 className="text-2xl font-extrabold tracking-tight text-ink">{signUp ? 'Set up mission control' : 'Welcome back'}</h1>
                <p className="text-sm text-ink-2">
                  {signUp ? 'Create the owner account for this install. Your time zone comes from this browser.' : 'Sign in to schedule and launch your posts.'}
                </p>
              </>
            )}
          </div>
          {install.isError ? (
            <p className="mb-4 rounded-control border border-tone-amber/30 bg-white/70 p-3 text-xs text-ink-2" role="status">
              Could not check whether this install has an owner yet. Showing sign-in.
            </p>
          ) : null}
          <form onSubmit={(e) => void submit(e)} noValidate className="flex flex-col gap-4">
            {signUp ? (
              <Field label="Your name" error={errors.name} required>
                <Input autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} leading={<User size={16} strokeWidth={1.75} />} />
              </Field>
            ) : null}
            {needsSetupKey ? (
              <Field label="Setup key" error={errors.setupKey} hint="The SETUP_KEY value from your hosting settings. It proves this install is yours." required>
                <Input type="password" autoComplete="off" value={setupKey} onChange={(e) => setSetupKey(e.target.value)} leading={<Lock size={16} strokeWidth={1.75} />} />
              </Field>
            ) : null}
            <Field label="Email" error={errors.email} required>
              <Input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} leading={<Mail size={16} strokeWidth={1.75} />} />
            </Field>
            <Field label="Password" error={errors.password} hint={signUp ? 'At least 8 characters.' : undefined} required>
              <Input
                type="password"
                autoComplete={signUp ? 'new-password' : 'current-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                leading={<Lock size={16} strokeWidth={1.75} />}
              />
            </Field>
            {formError ? (
              <div role="alert" className="rounded-control border border-tone-rose/30 bg-white/80 p-3">
                <p className="text-sm font-bold text-tone-rose">{formError.title}</p>
                {formError.detail ? <p className="mt-0.5 text-xs text-ink-2">{formError.detail}</p> : null}
              </div>
            ) : null}
            <Button type="submit" variant="primary" size="lg" block loading={busy} disabled={install.isPending} iconRight={<ArrowRight size={18} />}>
              {signUp ? 'Create owner account' : 'Sign in'}
            </Button>
          </form>
          {!signUp && !install.isPending ? (
            <p className="mt-4 text-center text-xs text-ink-2">New here? Accounts are by invitation: ask the owner of this Cloudy for an invite link.</p>
          ) : null}
          <p className="mt-5 border-t border-hairline pt-4 text-center text-xs font-semibold text-ink-2">Every post goes out exactly once, on time, or you hear about it first.</p>
        </GlassPanel>
      </motion.div>
    </main>
  );
}
