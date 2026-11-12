import { QueryClient } from '@tanstack/react-query';
import { ApiError } from './api';

/** One QueryClient for the app. Client errors (4xx) are not retried; network/5xx errors twice. */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      retry: (count, err) => !(err instanceof ApiError && err.status >= 400 && err.status < 500) && count < 2,
      refetchOnWindowFocus: true,
    },
    mutations: { retry: false },
  },
});
