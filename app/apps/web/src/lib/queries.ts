/**
 * TanStack Query options for every server resource (ui.md §4). Screens use these (never fetch
 * directly), so keys, polling and caching stay consistent.
 */
import type { ListDeliveriesQuery } from '@cloudclipp/shared';
import { queryOptions } from '@tanstack/react-query';
import { api, ApiError } from './api';
import { shouldPoll } from './states';

export const qk = {
  me: ['me'] as const,
  install: ['install'] as const,
  channels: ['channels'] as const,
  connectors: ['connectors'] as const,
  appCredentials: ['app-credentials'] as const,
  deliveriesRoot: ['deliveries'] as const,
  deliveries: (q: DeliveriesFilter) => ['deliveries', q] as const,
  delivery: (id: string) => ['delivery', id] as const,
  piece: (id: string) => ['piece', id] as const,
  media: (id: string) => ['media', id] as const,
  mediaList: ['media-list'] as const,
  notifications: ['notifications'] as const,
  campaigns: ['campaigns'] as const,
  campaignDetails: ['campaign-details'] as const,
  campaignDetail: (id: string) => ['campaign-details', id] as const,
  campaignCleanUp: (id: string) => ['campaign-clean-up', id] as const,
  clipSubmissions: ['clip-submissions'] as const,
  doctor: ['doctor'] as const,
  users: ['users'] as const,
  apiKeys: ['api-keys'] as const,
  sandboxFeed: (channelId: string | undefined) => ['sandbox-feed', channelId ?? 'all'] as const,
};

/** Query for GET /api/deliveries (only the fields the client sets). */
export type DeliveriesFilter = Pick<ListDeliveriesQuery, 'from' | 'to' | 'channelId'> & { state?: string[]; limit?: number };

export const meQuery = queryOptions({
  queryKey: qk.me,
  queryFn: ({ signal }) => api.getMe({ signal }),
  staleTime: 60_000,
});

export const installQuery = queryOptions({
  queryKey: qk.install,
  queryFn: ({ signal }) => api.installStatus({ signal }),
  staleTime: 60_000,
});

export const channelsQuery = queryOptions({
  queryKey: qk.channels,
  queryFn: ({ signal }) => api.listChannels({ signal }),
  refetchInterval: 60_000,
});

export const connectorsQuery = queryOptions({
  queryKey: qk.connectors,
  queryFn: ({ signal }) => api.listConnectors({ signal }),
  staleTime: 5 * 60_000,
});

export const apiKeysQuery = queryOptions({
  queryKey: qk.apiKeys,
  queryFn: ({ signal }) => api.listApiKeys({ signal }),
});

export const appCredentialsQuery = queryOptions({
  queryKey: qk.appCredentials,
  queryFn: ({ signal }) => api.listAppCredentials({ signal }),
});

export function deliveriesQuery(filter: DeliveriesFilter, opts: { poll?: number } = {}) {
  return queryOptions({
    queryKey: qk.deliveries(filter),
    queryFn: ({ signal }) =>
      api.listDeliveries({
        signal,
        query: {
          ...(filter.from ? { from: filter.from } : {}),
          ...(filter.to ? { to: filter.to } : {}),
          ...(filter.channelId ? { channelId: filter.channelId } : {}),
          ...(filter.state?.length ? { state: filter.state } : {}),
          ...(filter.limit ? { limit: filter.limit } : {}),
        },
      }),
    refetchInterval: opts.poll ?? 15_000,
  });
}

/** GET /api/deliveries/:id, polling every 3 s while not terminal (ui.md §3.5). */
export function deliveryQuery(id: string) {
  return queryOptions({
    queryKey: qk.delivery(id),
    queryFn: ({ signal }) => api.getDelivery({ signal, params: { id } }),
    refetchInterval: (q) => (shouldPoll(q.state.data?.delivery.state) ? 3_000 : false),
  });
}

export function pieceQuery(id: string) {
  return queryOptions({
    queryKey: qk.piece(id),
    queryFn: ({ signal }) => api.getPiece({ signal, params: { id } }),
    staleTime: 0,
  });
}

/** GET /api/media/:id, polling while a rendition is being produced. */
export function mediaQuery(id: string) {
  return queryOptions({
    queryKey: qk.media(id),
    queryFn: ({ signal }) => api.getMedia({ signal, params: { id } }),
    staleTime: 30_000,
    refetchInterval: (q) => (q.state.data?.renditions.some((r) => r.status === 'pending' || r.status === 'processing') ? 2_000 : false),
  });
}

/** GET /api/media: the Media page (every upload, its size and whether it may be deleted). */
export const mediaListQuery = queryOptions({
  queryKey: qk.mediaList,
  queryFn: ({ signal }) => api.listMedia({ signal }),
  staleTime: 15_000,
});

/** GET /api/campaigns: the names the owner can put on a post (docs/spec/campaigns.md). */
export const campaignsQuery = queryOptions({
  queryKey: qk.campaigns,
  queryFn: ({ signal }) => api.listCampaigns({ signal }),
  staleTime: 30_000,
});

/** GET /api/campaign-details: the Campaigns section (ADR 0012). 404 without Campaign tools. */
export const campaignDetailsQuery = queryOptions({
  queryKey: qk.campaignDetails,
  queryFn: ({ signal }) => api.listCampaignDetails({ signal }),
  staleTime: 15_000,
});

/** GET /api/campaign-details/:id */
/** What cleaning a campaign up would touch (ADR 0019): counts for the confirm dialogs. */
export function campaignCleanUpQuery(id: string) {
  return queryOptions({
    queryKey: qk.campaignCleanUp(id),
    queryFn: ({ signal }) => api.campaignCleanUp({ signal, params: { id } }),
    staleTime: 0,
  });
}

export function campaignDetailQuery(id: string) {
  return queryOptions({
    queryKey: qk.campaignDetail(id),
    queryFn: ({ signal }) => api.getCampaignDetails({ signal, params: { id } }),
    staleTime: 0,
  });
}

/** GET /api/clip-submissions: Content Rewards submissions (ADR 0013). 404 without Campaign tools. Refreshed while open. */
export const clipSubmissionsQuery = queryOptions({
  queryKey: qk.clipSubmissions,
  queryFn: ({ signal }) => api.listClipSubmissions({ signal }),
  staleTime: 10_000,
  refetchInterval: 30_000,
});

export const notificationsQuery = queryOptions({
  queryKey: qk.notifications,
  queryFn: ({ signal }) => api.listNotifications({ signal, query: { limit: 30 } }),
  refetchInterval: 15_000,
});

/** GET /api/users: the owner's Users page (ADR 0009). Anyone else gets 404. */
export const usersQuery = queryOptions({
  queryKey: qk.users,
  queryFn: ({ signal }) => api.listUsers({ signal }),
  refetchInterval: 60_000,
});

export const doctorQuery = queryOptions({
  queryKey: qk.doctor,
  queryFn: ({ signal }) => api.doctor({ signal, timeoutMs: 45_000 }),
  staleTime: 30_000,
});

export function sandboxFeedQuery(channelId: string | undefined) {
  return queryOptions({
    queryKey: qk.sandboxFeed(channelId),
    queryFn: ({ signal }) => api.sandboxFeed({ signal, query: channelId ? { channelId } : {} }),
    refetchInterval: 3_000,
  });
}

/** True for 401 (no session). */
export function isUnauthorized(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}

/** True when a route's server part is not built yet (501 from the parallel server work). */
export function isNotBuilt(err: unknown): boolean {
  return err instanceof ApiError && err.status === 501;
}
