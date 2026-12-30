import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { demoTimeLeft } from '../../lib/guest';
import { useTimeZone } from '../../lib/session';
import { formatDateTime } from '../../lib/time';
import { useNow } from '../../lib/use-now';

/** Above every screen of a guest demo (ui.md §2): that it is one, and how long it still lasts. */
export function GuestBanner({ endsAt }: { endsAt: number }) {
  const tz = useTimeZone();
  const now = useNow(30_000);
  const qc = useQueryClient();
  // At the end, ask the server again. Its answer opens the sign-in page (lib/query.ts, router.tsx).
  useEffect(() => {
    const t = window.setTimeout(() => void qc.invalidateQueries(), Math.max(0, endsAt - Date.now()) + 1_000);
    return () => window.clearTimeout(t);
  }, [endsAt, qc]);
  return (
    <aside aria-label="Guest demo" className="px-3 pt-3 md:px-6">
      <p className="cc-glass flex flex-wrap items-center justify-center gap-x-4 gap-y-0.5 rounded-card px-4 py-2 text-center text-xs text-ink sm:text-sm">
        <span className="font-semibold">Guest demo. Nothing here reaches a real platform.</span>
        <time dateTime={new Date(endsAt).toISOString()} title={`Ends ${formatDateTime(endsAt, tz)}`} className="cc-tabular font-bold text-tone-violet">
          {demoTimeLeft(endsAt, now)}
        </time>
      </p>
    </aside>
  );
}
