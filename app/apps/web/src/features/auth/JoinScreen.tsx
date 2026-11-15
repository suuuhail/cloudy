import { signUpBodySchema } from '@cloudclipp/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { ArrowRight, Lock, Mail, TicketX, User } from 'lucide-react';
import { motion } from 'motion/react';
import { useState, type FormEvent } from 'react';
import { Logo } from '../../components/Brand';
import { Button, Field, GlassPanel, Input } from '../../components/ui';
import { ApiError, authApi } from '../../lib/api';
import { SPRING } from '../../lib/motion';
import { qk } from '../../lib/queries';
import { linkCodeFromHash } from './link-code';

type FieldErrors = Partial<Record<'name' | 'email' | 'password', string>>;

/**
 * Join through an invite link (ADR 0009 §1): `/join#<code>`. The code stays after `#`, so it never
 * reaches a server log; it goes to the server only as a header of the sign-up request. The person
 * invited picks their own name, email and password, and gets a workspace of their own.
 */
export function JoinScreen() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [code] = useState(() => linkCodeFromHash(window.location.hash));
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<{ title: string; detail?: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!code) return;
    setFormError(null);
    const parsed = signUpBodySchema.safeParse({ name, email, password });
    if (!parsed.success) {
      const out: FieldErrors = {};
      for (const i of parsed.error.issues) {
        const k = i.path[0];
        if ((k === 'name' || k === 'email' || k === 'password') && !out[k]) out[k] = i.message;
      }
      setErrors(out);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      await authApi.signUp({ name: name.trim(), email: email.trim(), password }, { invite: code });
      // The code is used up: take it out of the address bar and the history entry.
      window.history.replaceState(null, '', '/join');
      await qc.invalidateQueries({ queryKey: qk.me });
      await navigate({ to: '/channels' });
    } catch (err) {
      if (err instanceof ApiError) setFormError({ title: err.code === 'invite_invalid' ? 'This invite link cannot be used' : err.title, ...(err.detail ? { detail: err.detail } : {}) });
      else setFormError({ title: 'Something went wrong' });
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
            {code ? (
              <>
                <h1 className="text-2xl font-extrabold tracking-tight text-ink">You're invited</h1>
                <p className="text-sm text-ink-2">Create your own Cloudy account. Your posts and channels are yours alone. Your time zone comes from this browser.</p>
              </>
            ) : (
              <>
                <TicketX size={28} strokeWidth={1.75} className="text-tone-amber" aria-hidden="true" />
                <h1 className="text-2xl font-extrabold tracking-tight text-ink">This link is incomplete</h1>
                <p className="text-sm text-ink-2">Open the whole invite link exactly as the owner sent it, including the part after #. If it still does not work, ask the owner for a new one.</p>
              </>
            )}
          </div>
          {code ? (
            <form onSubmit={(e) => void submit(e)} noValidate className="flex flex-col gap-4">
              <Field label="Your name" error={errors.name} required>
                <Input autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} leading={<User size={16} strokeWidth={1.75} />} />
              </Field>
              <Field label="Email" error={errors.email} required>
                <Input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} leading={<Mail size={16} strokeWidth={1.75} />} />
              </Field>
              <Field label="Password" error={errors.password} hint="At least 8 characters." required>
                <Input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} leading={<Lock size={16} strokeWidth={1.75} />} />
              </Field>
              {formError ? (
                <div role="alert" className="rounded-control border border-tone-rose/30 bg-white/80 p-3">
                  <p className="text-sm font-bold text-tone-rose">{formError.title}</p>
                  {formError.detail ? <p className="mt-0.5 text-xs text-ink-2">{formError.detail}</p> : null}
                </div>
              ) : null}
              <Button type="submit" variant="primary" size="lg" block loading={busy} iconRight={<ArrowRight size={18} />}>
                Create my account
              </Button>
            </form>
          ) : null}
          <p className="mt-5 border-t border-hairline pt-4 text-center text-xs text-ink-2">
            Already have an account?{' '}
            <Link to="/signin" className="cc-focus font-bold text-tone-violet underline-offset-2 hover:underline">
              Sign in
            </Link>
          </p>
        </GlassPanel>
      </motion.div>
    </main>
  );
}
