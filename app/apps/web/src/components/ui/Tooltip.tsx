import { AnimatePresence, motion } from 'motion/react';
import { cloneElement, useId, useState, type ReactElement, type ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { FADE } from '../../lib/motion';

export interface TooltipProps {
  content: ReactNode;
  children: ReactElement<{ 'aria-describedby'?: string }>;
  side?: 'top' | 'bottom' | 'left' | 'right';
  className?: string;
}

const SIDE = {
  top: 'bottom-full left-1/2 mb-2 -translate-x-1/2',
  bottom: 'top-full left-1/2 mt-2 -translate-x-1/2',
  left: 'right-full top-1/2 mr-2 -translate-y-1/2',
  right: 'left-full top-1/2 ml-2 -translate-y-1/2',
} as const;

/**
 * Hover and keyboard-focus tooltip. The wrapper links the tooltip with aria-describedby; it shows on
 * focus so keyboard users get the same information, and Escape hides it.
 */
export function Tooltip({ content, children, side = 'top', className }: TooltipProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <span
      className={cn('relative inline-flex', className)}
      onPointerEnter={() => setOpen(true)}
      onPointerLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') setOpen(false);
      }}
    >
      {cloneElement(children, { 'aria-describedby': open && content ? id : undefined })}
      <AnimatePresence>
        {open && content ? (
          <motion.span
            key="tooltip"
            role="tooltip"
            id={id}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={FADE}
            className={cn(
              'pointer-events-none absolute z-50 w-max max-w-64 rounded-lg bg-ink/90 px-2.5 py-1.5 text-xs leading-snug font-medium text-white shadow-lg backdrop-blur',
              SIDE[side],
            )}
          >
            {content}
          </motion.span>
        ) : null}
      </AnimatePresence>
    </span>
  );
}
