import { Link } from '@tanstack/react-router';
import { ArrowRight, CheckCircle2, Lock, TicketX } from 'lucide-react';
import { motion } from 'motion/react';
import { useState, type FormEvent } from 'react';
import { Logo } from '../../components/Brand';
import { Button, Field, GlassPanel, Input } from '../../components/ui';
import { api, ApiError } from '../../lib/api';
import { SPRING } from '../../lib/motion';
import { linkCodeFromHash } from './link-code';

/**
 * Pick a new password with a reset link the owner made (ADR 0009 §1.5): `/reset-password#<code>`.
 * The link works once and for an hour; every session of the account ends when it is used.
 */
export function ResetPasswordScreen() {
  const [code] = useState(() => linkCodeFromHash(window.location.hash));
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [errors, setErrors] = useState<{ password?: string; again?: string }>({});
  const [formError, setFormError] = useState<{ title: string; detail?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!code) return;
    setFormError(null);
    if (password.length < 8 || password.length > 128) return setErrors({ password: 'Use 8 to 128 characters.' });
    if (password !== again) return setErrors({ again: 'The two passwords are not the same.' });
    setErrors({});
    setBusy(true);
    try {
      await api.resetPassword({ body: { code, newPassword: password } });
      window.history.replaceState(null, '', '/reset-password');
      setDone(true);
    } catch (err) {
      if (err instanceof ApiError) setFormError({ title: err.code === 'reset_link_invalid' ? 'This reset link cannot be used' : err.title, ...(err.detail ? { detail: err.detail } : {}) });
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
            {done ? (
              <>
                <CheckCircle2 size={28} strokeWidth={1.75} className="text-tone-emerald" aria-hidden="true" />
                <h1 className="text-2xl font-extrabold tracking-tight text-ink">Password changed</h1>
                <p className="text-sm text-ink-2">Sign in with your new password. You were signed out everywhere else.</p>
              </>
            ) : code ? (
              <>
                <h1 className="text-2xl font-extrabold tracking-tight text-ink">Pick a new password</h1>
                <p className="text-sm text-ink-2">This link works once, for an hour after the owner made it.</p>
              </>
            ) : (
              <>
                <TicketX size={28} strokeWidth={1.75} className="text-tone-amber" aria-hidden="true" />
                <h1 className="text-2xl font-extrabold tracking-tight text-ink">This link is incomplete</h1>
                <p className="text-sm text-ink-2">Open the whole reset link exactly as the owner sent it, including the part after #.</p>
              </>
            )}
          </div>
          {code && !done ? (
            <form onSubmit={(e) => void submit(e)} noValidate className="flex flex-col gap-4">
              <Field label="New password" error={errors.password} hint="At least 8 characters." required>
                <Input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} leading={<Lock size={16} strokeWidth={1.75} />} />
              </Field>
              <Field label="New password again" error={errors.again} required>
                <Input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} leading={<Lock size={16} strokeWidth={1.75} />} />
              </Field>
              {formError ? (
                <div role="alert" className="rounded-control border border-tone-rose/30 bg-white/80 p-3">
                  <p className="text-sm font-bold text-tone-rose">{formError.title}</p>
                  {formError.detail ? <p className="mt-0.5 text-xs text-ink-2">{formError.detail}</p> : null}
                </div>
              ) : null}
              <Button type="submit" variant="primary" size="lg" block loading={busy} iconRight={<ArrowRight size={18} />}>
                Save the new password
              </Button>
            </form>
          ) : null}
          <p className="mt-5 border-t border-hairline pt-4 text-center text-xs text-ink-2">
            <Link to="/signin" className="cc-focus font-bold text-tone-violet underline-offset-2 hover:underline">
              Go to sign in
            </Link>
          </p>
        </GlassPanel>
      </motion.div>
    </main>
  );
}
