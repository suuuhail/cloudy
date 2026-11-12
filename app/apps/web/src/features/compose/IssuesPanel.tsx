import { CircleCheckBig, CircleX, Info, TriangleAlert, Wand2 } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import type { ReactNode } from 'react';
import { Button } from '../../components/ui';
import { cn } from '../../lib/cn';
import { FADE } from '../../lib/motion';
import type { Issue, IssueSeverity } from './issues';

const LOOK: Record<IssueSeverity, { icon: ReactNode; cls: string; label: string }> = {
  blocking: { icon: <CircleX size={15} strokeWidth={2} className="text-tone-rose" />, cls: 'border-tone-rose/25', label: 'Blocking' },
  warning: { icon: <TriangleAlert size={15} strokeWidth={2} className="text-tone-amber" />, cls: 'border-tone-amber/25', label: 'Warning' },
  info: { icon: <Info size={15} strokeWidth={2} className="text-tone-indigo" />, cls: 'border-white/70', label: 'Note' },
};

const ORDER: Record<IssueSeverity, number> = { blocking: 0, warning: 1, info: 2 };

/** Issues across all channels (ui.md §3.3). Clicking one jumps to its field. */
export function IssuesPanel({ issues, onJump, onFix, fixing }: { issues: readonly Issue[]; onJump: (i: Issue) => void; onFix: (assetId: string, channelId: string) => void; fixing: string | null }) {
  const blocking = issues.filter((i) => i.severity === 'blocking').length;
  const sorted = issues.slice().sort((a, b) => ORDER[a.severity] - ORDER[b.severity]);
  return (
    <div>
      <div className={cn('mb-3 flex items-center gap-2 rounded-control px-3 py-2 text-sm font-bold', blocking ? 'bg-rose-50/80 text-tone-rose' : 'bg-emerald-50/80 text-tone-emerald')} role="status" aria-live="polite">
        {blocking ? <CircleX size={17} aria-hidden="true" /> : <CircleCheckBig size={17} aria-hidden="true" />}
        {blocking ? `${blocking} blocking issue${blocking === 1 ? '' : 's'}: launch is locked` : 'All checks pass: ready for launch'}
      </div>
      {sorted.length ? (
        <ul className="cc-scroll max-h-[22rem] space-y-1.5 overflow-y-auto pr-1">
          <AnimatePresence initial={false}>
            {sorted.map((i) => {
              const look = LOOK[i.severity];
              const jumpable = Boolean(i.focusId || i.channelId);
              const body = (
                <>
                  <span className="mt-0.5 shrink-0" aria-hidden="true">
                    {look.icon}
                  </span>
                  <span className="min-w-0 flex-1 text-xs leading-snug text-ink">
                    <span className="sr-only">{look.label}: </span>
                    {i.message}
                  </span>
                </>
              );
              return (
                <motion.li key={i.id} layout initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={FADE} className={cn('rounded-control border bg-white/70', look.cls)}>
                  <div className="flex items-start gap-1">
                    {jumpable ? (
                      <button type="button" onClick={() => onJump(i)} className="cc-focus flex min-w-0 flex-1 items-start gap-2 rounded-control p-2.5 text-left hover:bg-white">
                        {body}
                      </button>
                    ) : (
                      <div className="flex min-w-0 flex-1 items-start gap-2 p-2.5">{body}</div>
                    )}
                    {i.fix ? (
                      <div className="p-1.5">
                        <Button size="sm" variant="soft" icon={<Wand2 size={13} />} loading={fixing === `${i.fix.assetId}:${i.fix.channelId}`} onClick={() => i.fix && onFix(i.fix.assetId, i.fix.channelId)}>
                          Fix
                        </Button>
                      </div>
                    ) : null}
                  </div>
                </motion.li>
              );
            })}
          </AnimatePresence>
        </ul>
      ) : null}
    </div>
  );
}
