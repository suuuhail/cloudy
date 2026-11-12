import { AnimatePresence, motion } from 'motion/react';
import { useId, useRef, useState, type ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { SPRING } from '../../lib/motion';
import { useFocusTrap } from './focus';

export interface PopoverProps {
  /** Renders the trigger; spread `triggerProps` on a real <button>. */
  trigger: (triggerProps: { onClick: () => void; 'aria-expanded': boolean; 'aria-controls': string; 'aria-haspopup': 'dialog' }, open: boolean) => ReactNode;
  children: ReactNode | ((close: () => void) => ReactNode);
  /** Accessible name of the popover panel. */
  label: string;
  align?: 'start' | 'end';
  width?: string;
  className?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/**
 * Anchored glass panel (notifications, menus). role="dialog"; focus moves in and is kept inside,
 * Escape or an outside click closes it, and focus returns to the trigger.
 */
export function Popover({ trigger, children, label, align = 'end', width = 'w-80', className, open: controlled, onOpenChange }: PopoverProps) {
  const [uncontrolled, setUncontrolled] = useState(false);
  const open = controlled ?? uncontrolled;
  const setOpen = (v: boolean) => {
    if (controlled === undefined) setUncontrolled(v);
    onOpenChange?.(v);
  };
  const id = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const close = () => setOpen(false);
  useFocusTrap(panelRef, open, {
    onEscape: close,
    onOutside: (target) => {
      // Clicks on the trigger toggle it themselves.
      if (!wrapRef.current?.contains(target)) close();
    },
  });

  return (
    <div ref={wrapRef} className="relative">
      {trigger({ onClick: () => setOpen(!open), 'aria-expanded': open, 'aria-controls': id, 'aria-haspopup': 'dialog' }, open)}
      <AnimatePresence>
        {open ? (
          <motion.div
            key="popover"
            ref={panelRef}
            id={id}
            role="dialog"
            aria-label={label}
            tabIndex={-1}
            initial={{ opacity: 0, y: -6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4, scale: 0.98 }}
            transition={SPRING}
            className={cn('cc-glass-strong absolute top-full z-50 mt-2 max-w-[calc(100vw-1.5rem)] rounded-card p-2 outline-none', align === 'end' ? 'right-0 origin-top-right' : 'left-0 origin-top-left', width, className)}
            style={{ backgroundColor: 'rgba(255,255,255,0.88)' }}
          >
            {typeof children === 'function' ? children(close) : children}
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
