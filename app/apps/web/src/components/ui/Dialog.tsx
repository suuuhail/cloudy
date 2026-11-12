import { X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useId, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '../../lib/cn';
import { FADE, SPRING } from '../../lib/motion';
import { useFocusTrap, useScrollLock } from './focus';
import { IconButton } from './IconButton';

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  /** `drawer` slides in from the right (help drawer, side sheets). */
  variant?: 'modal' | 'drawer';
  initialFocus?: RefObject<HTMLElement | null>;
  /** Prevent closing by Escape / overlay click (e.g. while saving). */
  dismissible?: boolean;
  /** Extra content in the header (e.g. a step indicator). */
  headerExtra?: ReactNode;
  className?: string;
}

const WIDTH = { sm: 'max-w-md', md: 'max-w-lg', lg: 'max-w-2xl', xl: 'max-w-4xl' } as const;

/**
 * Modal dialog / drawer (ui.md §1): role="dialog", aria-modal, labelled by its title, focus trapped,
 * Escape and overlay close, focus restored to the opener. Rendered in a portal.
 */
export function Dialog(props: DialogProps) {
  if (typeof document === 'undefined') return null;
  return createPortal(<AnimatePresence>{props.open ? <DialogBody key="dialog" {...props} /> : null}</AnimatePresence>, document.body);
}

function DialogBody({ onClose, title, description, children, footer, size = 'md', variant = 'modal', initialFocus, dismissible = true, headerExtra, className }: DialogProps) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descId = useId();
  const close = () => {
    if (dismissible) onClose();
  };
  useFocusTrap(ref, true, { initialFocus, onEscape: close });
  useScrollLock(true);

  const drawer = variant === 'drawer';
  return (
    <div className={cn('fixed inset-0 z-[60] flex', drawer ? 'justify-end' : 'items-end justify-center p-0 sm:items-center sm:p-6')}>
      <motion.div
        className="absolute inset-0 bg-slate-900/20 backdrop-blur-[3px]"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={FADE}
        onClick={close}
        aria-hidden="true"
      />
      <motion.div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        tabIndex={-1}
        initial={drawer ? { opacity: 0, x: 48 } : { opacity: 0, y: 24, scale: 0.97 }}
        animate={drawer ? { opacity: 1, x: 0 } : { opacity: 1, y: 0, scale: 1 }}
        exit={drawer ? { opacity: 0, x: 48 } : { opacity: 0, y: 16, scale: 0.98 }}
        transition={SPRING}
        className={cn(
          'cc-glass-strong relative flex max-h-[100dvh] w-full flex-col outline-none',
          drawer ? 'h-full max-w-xl rounded-l-card' : cn('max-h-[92dvh] rounded-t-card sm:rounded-card', WIDTH[size]),
          className,
        )}
        style={{ backgroundColor: 'rgba(255,255,255,0.86)' }}
      >
        <div className="flex items-start justify-between gap-4 border-b border-hairline px-5 pt-5 pb-4 sm:px-6">
          <div className="min-w-0">
            <h2 id={titleId} className="text-lg font-extrabold tracking-tight text-ink">
              {title}
            </h2>
            {description ? (
              <p id={descId} className="mt-1 text-sm text-ink-2">
                {description}
              </p>
            ) : null}
            {headerExtra}
          </div>
          {dismissible ? <IconButton label="Close" icon={<X size={18} strokeWidth={1.75} />} onClick={onClose} size="sm" tooltip={false} /> : null}
        </div>
        <div className="cc-scroll min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-6">{children}</div>
        {footer ? <div className="flex flex-wrap items-center justify-end gap-2 border-t border-hairline px-5 py-4 sm:px-6">{footer}</div> : null}
      </motion.div>
    </div>
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: ReactNode;
  body?: ReactNode;
  confirmLabel: string;
  tone?: 'primary' | 'danger';
  busy?: boolean;
  children?: ReactNode;
}

/** Confirmation for irreversible actions. */
export function ConfirmDialog({ open, onClose, onConfirm, title, body, confirmLabel, tone = 'primary', busy, children }: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      size="sm"
      dismissible={!busy}
      initialFocus={cancelRef}
      footer={
        <>
          <button ref={cancelRef} type="button" onClick={onClose} disabled={busy} className="cc-focus cc-press h-10 rounded-control px-4 text-sm font-semibold text-ink-2 hover:bg-white/70">
            Keep it
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            aria-busy={busy || undefined}
            className={cn('cc-focus cc-press h-10 rounded-control px-4 text-sm font-semibold text-white disabled:opacity-60', tone === 'danger' ? 'bg-tone-rose' : 'cc-accent-bg')}
          >
            {busy ? 'Working…' : confirmLabel}
          </button>
        </>
      }
    >
      {body ? <div className="text-sm leading-relaxed text-ink-2">{body}</div> : null}
      {children}
    </Dialog>
  );
}
