import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { installQuery, meQuery } from './queries';

/** Signed-in user and workspace. The app layout loads it before any screen renders. */
export function useMe() {
  return useSuspenseQuery(meQuery).data;
}

/** A guest of the demo (ADR 0023) and when their demo ends, or null for everyone with an account. */
export function useGuest(): { endsAt: number } | null {
  const { isGuest, guestEndsAt } = useMe();
  return useMemo(() => (isGuest && guestEndsAt ? { endsAt: Date.parse(guestEndsAt) } : null), [isGuest, guestEndsAt]);
}

/** Workspace IANA time zone: every time shown or typed uses it (ui.md §4). */
export function useTimeZone(): string {
  return useMe().workspace.timezone;
}

/** Whether the Sandbox connector is enabled on this install. */
export function useSandboxEnabled(): boolean {
  const q = useQuery(installQuery);
  return q.data?.sandboxEnabled ?? false;
}
