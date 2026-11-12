import type { Attempt, Part, StateChange } from '@cloudclipp/shared';

export type TimelineEntry =
  | { kind: 'state'; id: string; at: string; change: StateChange }
  | { kind: 'attempt'; id: string; at: string; attempt: Attempt; partSeq: number | null };

/**
 * The delivery's quest log (ui.md §3.5): state changes and attempts in time order. Attempts sit at
 * their dispatch time; equal times keep state changes first so "publishing" precedes its attempt.
 */
export function buildTimeline(stateChanges: readonly StateChange[], attempts: readonly Attempt[], parts: readonly Part[]): TimelineEntry[] {
  const seqByPart = new Map(parts.map((p) => [p.id, p.seq]));
  const entries: TimelineEntry[] = [
    ...stateChanges.map((c): TimelineEntry => ({ kind: 'state', id: `s:${c.id}`, at: c.at, change: c })),
    ...attempts.map((a): TimelineEntry => ({ kind: 'attempt', id: `a:${a.id}`, at: a.dispatchedAt, attempt: a, partSeq: seqByPart.get(a.partId) ?? null })),
  ];
  return entries.sort((x, y) => {
    const t = new Date(x.at).getTime() - new Date(y.at).getTime();
    if (t !== 0) return t;
    if (x.kind !== y.kind) return x.kind === 'state' ? -1 : 1;
    return 0;
  });
}
