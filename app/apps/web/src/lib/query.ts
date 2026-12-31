import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import { ApiError } from './api';
import { hadGuestDemo } from './guest';
import { isUnauthorized, qk } from './queries';

/**
 * An answer that means a guest's demo is over (ADR 0023): the server says so, or it does not know
 * this browser's guest any more, because an ended demo is deleted.
 */
export function isGuestDemoOver(err: unknown): boolean {
  return isUnauthorized(err) && ((err as ApiError).code === 'guest_demo_ended' || hadGuestDemo());
}

let demoOver: () => void = () => undefined;
/** What to do when any answer says so. Set once, by the router. */
export function whenGuestDemoIsOver(run: () => void): void {
  demoOver = run;
}

/** One QueryClient for the app. Client errors (4xx) are not retried; network/5xx errors twice. */
export const queryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (err, query) => {
      // The router itself waits for `me` when a page opens, and handles its answer (router.tsx).
      if (query.queryKey[0] !== qk.me[0] && isGuestDemoOver(err)) demoOver();
    },
  }),
  mutationCache: new MutationCache({
    onError: (err) => {
      if (isGuestDemoOver(err)) demoOver();
    },
  }),
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      retry: (count, err) => !(err instanceof ApiError && err.status >= 400 && err.status < 500) && count < 2,
      refetchOnWindowFocus: true,
    },
    mutations: { retry: false },
  },
});
