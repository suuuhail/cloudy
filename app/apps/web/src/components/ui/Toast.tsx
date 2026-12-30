import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError } from '../../lib/api';
import { cn } from '../../lib/cn';
import { SPRING } from '../../lib/motion';

export type ToastLevel = 'success' | 'error' | 'info' | 'warning';

export interface ToastInput {
  level?: ToastLevel;
  title: string;
  detail?: string;
  /** Optional action button. */
  action?: { label: string; onClick: () => void };
  /** Milliseconds; errors stay longer. */
  duration?: number;
}

interface ToastItem extends ToastInput {
  id: number;
  level: ToastLevel;
}

export interface ToastApi {
  show: (t: ToastInput) => void;
  success: (title: string, detail?: string) => void;
  info: (title: string, detail?: string) => void;
  error: (title: string, detail?: string) => void;
  /** Shows a problem-details error: its `title` and `detail` (ui.md §2). */
  problem: (err: unknown, fallbackTitle?: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

/** Problem title/detail of any error. */
export function problemText(err: unknown, fallbackTitle = 'Something went wrong'): { title: string; detail?: string } {
  if (err instanceof ApiError) {
    // The guest demo's answers are whole sentences for the visitor (ADR 0023): shown as they are.
    if (err.code?.startsWith('guest_') && err.detail) return { title: err.detail };
    const fields = err.fieldErrors.map((e) => `${e.path}: ${e.message}`).join('; ');
    const detail = [err.detail, fields].filter(Boolean).join(' ');
    return detail ? { title: err.title, detail } : { title: err.title };
  }
  if (err instanceof Error) return { title: fallbackTitle, detail: err.message };
  return { title: fallbackTitle };
}

const ICON = {
  success: <CheckCircle2 size={18} strokeWidth={1.75} className="text-tone-emerald" />,
  error: <XCircle size={18} strokeWidth={1.75} className="text-tone-rose" />,
  info: <Info size={18} strokeWidth={1.75} className="text-tone-indigo" />,
  warning: <AlertTriangle size={18} strokeWidth={1.75} className="text-tone-amber" />,
} as const;

/** Glass toasts, bottom-right (ui.md §2). An aria-live region announces them. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);
  const dismiss = useCallback((id: number) => setItems((xs) => xs.filter((x) => x.id !== id)), []);

  const show = useCallback(
    (t: ToastInput) => {
      const id = ++seq.current;
      const level = t.level ?? 'info';
      setItems((xs) => [...xs.slice(-4), { ...t, id, level }]);
      const ms = t.duration ?? (level === 'error' ? 9000 : 5000);
      window.setTimeout(() => dismiss(id), ms);
    },
    [dismiss],
  );

  const api = useMemo<ToastApi>(
    () => ({
      show,
      success: (title, detail) => show({ level: 'success', title, ...(detail ? { detail } : {}) }),
      info: (title, detail) => show({ level: 'info', title, ...(detail ? { detail } : {}) }),
      error: (title, detail) => show({ level: 'error', title, ...(detail ? { detail } : {}) }),
      problem: (err, fallbackTitle) => show({ level: 'error', ...problemText(err, fallbackTitle) }),
    }),
    [show],
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="pointer-events-none fixed right-0 bottom-0 z-[80] flex w-full max-w-sm flex-col gap-2 p-4 max-md:bottom-16" aria-live="polite" aria-relevant="additions">
        <AnimatePresence initial={false}>
          {items.map((t) => (
            <motion.div
              key={t.id}
              layout
              initial={{ opacity: 0, y: 16, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, x: 40 }}
              transition={SPRING}
              role={t.level === 'error' ? 'alert' : 'status'}
              className={cn('cc-glass-strong pointer-events-auto flex items-start gap-3 rounded-control p-3.5')}
              style={{ backgroundColor: 'rgba(255,255,255,0.86)' }}
            >
              <span className="mt-0.5 shrink-0">{ICON[t.level]}</span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-bold text-ink">{t.title}</p>
                {t.detail ? <p className="mt-0.5 text-xs leading-snug break-words text-ink-2">{t.detail}</p> : null}
                {t.action ? (
                  <button
                    type="button"
                    onClick={() => {
                      t.action?.onClick();
                      dismiss(t.id);
                    }}
                    className="cc-focus mt-2 text-xs font-bold text-tone-violet hover:underline"
                  >
                    {t.action.label}
                  </button>
                ) : null}
              </div>
              <button type="button" onClick={() => dismiss(t.id)} className="cc-focus shrink-0 rounded-md p-0.5 text-muted-strong hover:text-ink" aria-label="Dismiss notification">
                <X size={16} strokeWidth={1.75} />
              </button>
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast outside <ToastProvider>');
  return ctx;
}
