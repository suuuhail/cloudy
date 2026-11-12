import type { Channel } from '@cloudclipp/shared';
import { Link } from '@tanstack/react-router';
import { Check, Plus } from 'lucide-react';
import { motion } from 'motion/react';
import { ChannelAvatar } from '../../components/ChannelAvatar';
import { buttonClass } from '../../components/ui';
import { cn } from '../../lib/cn';
import { SPRING } from '../../lib/motion';
import { healthNeedsReconnect, HEALTH_LOOK } from '../../lib/states';

/** Avatar chips for the channels to publish to (ui.md §3.3). */
export function ChannelPicker({ channels, selected, onToggle, id }: { channels: readonly Channel[]; selected: readonly string[]; onToggle: (id: string, on: boolean) => void; id: string }) {
  if (channels.length === 0) {
    return (
      <div id={id} tabIndex={-1} className="flex flex-wrap items-center gap-3 text-sm text-ink-2">
        No channels yet.
        <Link to="/channels" className={buttonClass({ size: 'sm', variant: 'primary' })}>
          <Plus size={14} aria-hidden="true" /> Connect a channel
        </Link>
      </div>
    );
  }
  return (
    <div id={id} tabIndex={-1} role="group" aria-label="Publish to" className="flex flex-wrap gap-2 outline-none">
      {channels.map((c) => {
        const on = selected.includes(c.id);
        const sick = healthNeedsReconnect(c.health);
        return (
          <motion.button
            key={c.id}
            type="button"
            aria-pressed={on}
            onClick={() => onToggle(c.id, !on)}
            whileTap={{ scale: 0.96 }}
            transition={SPRING}
            title={sick ? `${c.displayName}: ${HEALTH_LOOK[c.health].label}` : c.displayName}
            className={cn(
              'cc-focus flex h-11 items-center gap-2 rounded-pill border py-1 pr-3.5 pl-1 text-sm font-semibold [--cc-focus-radius:999px]',
              on ? 'border-transparent bg-white text-ink shadow-[0_0_0_2px_var(--cc-accent-from),0_8px_20px_rgba(124,58,237,0.16)]' : 'border-hairline bg-white/55 text-ink-2 hover:bg-white',
            )}
          >
            <ChannelAvatar channel={c} size={30} />
            <span className="max-w-40 truncate">{c.displayName}</span>
            {sick ? <span className="h-2 w-2 rounded-full bg-tone-rose" aria-label="needs reconnect" /> : null}
            <span className={cn('flex h-4.5 w-4.5 items-center justify-center rounded-full', on ? 'cc-accent-bg text-white' : 'border border-slate-300')} aria-hidden="true">
              {on ? <Check size={11} strokeWidth={3} /> : null}
            </span>
          </motion.button>
        );
      })}
    </div>
  );
}
