import { getPlatform, measureFields, type Channel, type CounterStatus, type FieldCounter } from '@cloudclipp/shared';
import { cn } from '../../lib/cn';
import { connectorUi } from '../../lib/connector-ui';

const STATUS_CLASS: Record<CounterStatus, string> = {
  ok: 'border-hairline bg-white/70 text-ink-2',
  warn: 'border-tone-amber/40 bg-amber-50/80 text-tone-amber',
  over: 'border-tone-rose/40 bg-rose-50/80 text-tone-rose',
};

/** Main text fields show no label ("IG 1,980/2,200"); others do ("YT title 42/100"). */
const MAIN_FIELDS = new Set(['caption', 'text']);

function counterText(short: string, c: FieldCounter, unit: string): string {
  const label = MAIN_FIELDS.has(c.field) ? '' : ` ${c.label.toLowerCase()}`;
  return `${short}${label} ${c.used.toLocaleString('en-US')}/${c.max.toLocaleString('en-US')}${unit}`;
}

/**
 * Live counters per selected channel (ui.md §3.3): amber at 90 %, rose when over. Uses the shared
 * measureFields so the composer counts exactly like the server.
 */
export function Counters({ channels, textFor, settingsFor, id }: { channels: readonly Channel[]; textFor: (c: Channel) => string; settingsFor: (c: Channel) => Record<string, unknown>; id?: string }) {
  if (channels.length === 0) return null;
  return (
    <ul id={id} className="flex flex-wrap gap-1.5" aria-label="Character counters">
      {channels.flatMap((ch) => {
        const ui = connectorUi(ch.connectorId);
        const fields = getPlatform(ch.connectorId).text.fields;
        return measureFields(ch.connectorId, textFor(ch), settingsFor(ch))
          .filter((c) => {
            const f = fields.find((x) => x.id === c.field);
            return f?.source === 'piece_text' || c.used > 0 || f?.required;
          })
          .map((c) => {
            const f = fields.find((x) => x.id === c.field);
            const unit = f?.counting === 'bytes' ? ' bytes' : '';
            const text = counterText(ui.short, c, unit);
            return (
              <li
                key={`${ch.id}-${c.field}`}
                className={cn('cc-tabular inline-flex h-7 items-center gap-1 rounded-pill border px-2.5 font-mono text-[11px] font-semibold', STATUS_CLASS[c.status])}
                title={`${ch.displayName}: ${c.label}${c.problems.length ? ` (${c.problems.join('; ')})` : ''}`}
              >
                {text}
                {c.status !== 'ok' ? <span className="sr-only">{c.status === 'over' ? ' (over the limit)' : ' (close to the limit)'}</span> : null}
              </li>
            );
          });
      })}
    </ul>
  );
}
