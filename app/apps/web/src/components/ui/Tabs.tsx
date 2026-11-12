import { motion } from 'motion/react';
import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { SPRING } from '../../lib/motion';

export interface TabItem<V extends string = string> {
  value: V;
  label: ReactNode;
  icon?: ReactNode;
  /** Small status mark after the label (e.g. an issue count). */
  badge?: ReactNode;
}

export interface TabsProps<V extends string = string> {
  /** Unique prefix for tab/panel ids. */
  idBase: string;
  value: V;
  onValueChange: (value: V) => void;
  items: readonly TabItem<V>[];
  label: string;
  className?: string;
}

export const tabId = (base: string, value: string) => `${base}-tab-${value}`;
export const panelId = (base: string, value: string) => `${base}-panel-${value}`;

/** Tab list (role="tablist") with arrow / Home / End keys and an animated indicator. */
export function Tabs<V extends string = string>({ idBase, value, onValueChange, items, label, className }: TabsProps<V>) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    let next = -1;
    if (e.key === 'ArrowRight') next = (i + 1) % items.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    if (next < 0) return;
    e.preventDefault();
    const item = items[next];
    if (!item) return;
    onValueChange(item.value);
    refs.current[next]?.focus();
  };
  return (
    <div role="tablist" aria-label={label} className={cn('cc-scroll flex gap-1 overflow-x-auto rounded-control border border-hairline bg-white/50 p-1', className)}>
      {items.map((t, i) => {
        const selected = t.value === value;
        return (
          <button
            key={t.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            id={tabId(idBase, t.value)}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={panelId(idBase, t.value)}
            tabIndex={selected ? 0 : -1}
            onClick={() => onValueChange(t.value)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={cn('cc-focus relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[10px] px-3 text-sm font-semibold [--cc-focus-radius:10px]', selected ? 'text-ink' : 'text-ink-2 hover:text-ink')}
          >
            {selected ? <motion.span layoutId={`${idBase}-indicator`} className="absolute inset-0 rounded-[10px] bg-white shadow-sm" transition={SPRING} aria-hidden="true" /> : null}
            <span className="relative inline-flex items-center gap-1.5">
              {t.icon}
              {t.label}
              {t.badge}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** The panel for one tab. */
export function TabPanel({ idBase, value, children, className }: { idBase: string; value: string; children: ReactNode; className?: string }) {
  return (
    <div role="tabpanel" id={panelId(idBase, value)} aria-labelledby={tabId(idBase, value)} tabIndex={0} className={cn('focus-visible:outline-none', className)}>
      {children}
    </div>
  );
}
