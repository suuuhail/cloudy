import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { installQuery, meQuery } from './queries';

/** Signed-in user and workspace. The app layout loads it before any screen renders. */
export function useMe() {
  return useSuspenseQuery(meQuery).data;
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
