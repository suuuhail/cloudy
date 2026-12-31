/**
 * TanStack Router (code-based route tree) for the screens in docs/spec/ui.md §3.
 *
 * - /signin                 sign up / sign in, and the guest demo (public)
 * - /join                   create an account with an invite link, code after # (public, ADR 0009)
 * - /reset-password         new password with the owner's reset link, code after # (public)
 * - _app layout             requires a session (GET /api/me); app shell around every screen. A guest
 *                           of the demo (ADR 0023) finds only /, /compose, /calendar, /deliveries and
 *                           /sandbox; the other screens are "not found" for them
 *   - /                     Dashboard ("Mission control")
 *   - /compose              Compose (?pieceId= edits an existing piece)
 *   - /calendar             Calendar (week / month)
 *   - /deliveries           Deliveries list
 *   - /deliveries/$id       Delivery detail + timeline
 *   - /channels             Channels + connect wizard (?connected= / ?error= after a YouTube or LinkedIn callback)
 *   - /media                Media: every upload kept on the server, its size, delete the unused ones
 *   - /campaigns            Campaigns: details, channels, Active switch (Campaign tools only, ADR 0012)
 *   - /campaigns/$id        One campaign's details
 *   - /submissions          Content Rewards submissions and the saved sign-in (Campaign tools only, ADR 0013)
 *   - /settings             Settings (platform apps and system checks: the owner only)
 *   - /users                Users and invites (the owner only; anyone else gets "not found")
 *   - /sandbox              Sandbox feed (when the Sandbox is on)
 *
 * Each route has a loader for its main data, so loading and error states are route-level
 * (pendingComponent / errorComponent); secondary panels handle their own states.
 */
import type { QueryClient } from '@tanstack/react-query';
import { createRootRouteWithContext, createRoute, createRouter, isRedirect, notFound, Outlet, redirect } from '@tanstack/react-router';
import { MotionConfig } from 'motion/react';
import { lazy } from 'react';
import { Aurora } from './components/Brand';
import { NotFound, RouteError, RoutePending } from './components/RouteStates';
import { ToastProvider } from './components/ui';
import { AuthScreen } from './features/auth/AuthScreen';
import { CampaignDetailScreen } from './features/campaigns/CampaignDetailScreen';
import { CampaignsScreen } from './features/campaigns/CampaignsScreen';
import { SubmissionsScreen } from './features/submissions/SubmissionsScreen';
import { JoinScreen } from './features/auth/JoinScreen';
import { ResetPasswordScreen } from './features/auth/ResetPasswordScreen';
import { ChannelsScreen } from './features/channels/ChannelsScreen';
import { clearStoredDrafts } from './features/compose/draft';
import { DashboardScreen } from './features/dashboard/DashboardScreen';
import { DeliveriesScreen } from './features/deliveries/DeliveriesScreen';
import { DeliveryDetailScreen } from './features/deliveries/DeliveryDetailScreen';
import { MediaScreen } from './features/media/MediaScreen';
import { SandboxFeedScreen } from './features/sandbox/SandboxFeedScreen';
import { SettingsScreen } from './features/settings/SettingsScreen';
import { AppShell } from './features/shell/AppShell';
import { UsersScreen } from './features/users/UsersScreen';
import { forgetGuestDemo } from './lib/guest';
import { appCredentialsQuery, campaignDetailQuery, campaignDetailsQuery, channelsQuery, clipSubmissionsQuery, deliveriesQuery, deliveryQuery, installQuery, isUnauthorized, mediaListQuery, meQuery, pieceQuery, sandboxFeedQuery, usersQuery } from './lib/queries';
import { isGuestDemoOver, queryClient, whenGuestDemoIsOver } from './lib/query';
import type { CalendarSearch, ChannelsSearch, DeliveriesSearch } from './lib/search';

// The heaviest screens (TipTap editor, drag and drop) load on demand; the router's pending state
// covers the download.
const ComposeScreen = lazy(() => import('./features/compose/ComposeScreen').then((m) => ({ default: m.ComposeScreen })));
const CalendarScreen = lazy(() => import('./features/calendar/CalendarScreen').then((m) => ({ default: m.CalendarScreen })));

export interface RouterContext {
  queryClient: QueryClient;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 && v.length < 500 ? v : undefined;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function uuid(v: unknown): string | undefined {
  const s = str(v);
  return s && UUID.test(s) ? s : undefined;
}

function RootLayout() {
  return (
    <MotionConfig reducedMotion="user">
      <ToastProvider>
        <Aurora />
        <Outlet />
      </ToastProvider>
    </MotionConfig>
  );
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: RootLayout,
  notFoundComponent: NotFound,
  errorComponent: RouteError,
});

const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/signin',
  validateSearch: (s: Record<string, unknown>): { next?: string; demo?: 'ended' } => {
    const next = str(s.next);
    return { ...(next ? { next } : {}), ...(s.demo === 'ended' ? { demo: 'ended' as const } : {}) };
  },
  component: function SignInRoute() {
    const { next, demo } = signInRoute.useSearch();
    return <AuthScreen {...(next ? { next } : {})} demoEnded={demo === 'ended'} />;
  },
});

const joinRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/join',
  component: JoinScreen,
});

const resetPasswordRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/reset-password',
  component: ResetPasswordScreen,
});

/** A guest's demo is over: nothing of it stays in this browser. */
function leaveGuestDemo(): void {
  forgetGuestDemo();
  clearStoredDrafts(true);
}

/** For the screens a guest cannot use. The server refuses them too (ADR 0023 §4). */
async function notForGuests(client: QueryClient): Promise<void> {
  if ((await client.ensureQueryData(meQuery)).isGuest) throw notFound();
}

/** Layout for signed-in screens. 401 → /signin; other failures → route error boundary. */
const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'app',
  beforeLoad: async ({ context, location }) => {
    // The rail needs install status (Sandbox feed item); fetch it alongside the session.
    void context.queryClient.prefetchQuery(installQuery);
    try {
      await context.queryClient.ensureQueryData(meQuery);
    } catch (err) {
      if (isRedirect(err)) throw err;
      if (isGuestDemoOver(err)) {
        leaveGuestDemo();
        throw redirect({ to: '/signin', search: { demo: 'ended' } });
      }
      if (isUnauthorized(err)) throw redirect({ to: '/signin', search: location.href === '/' ? {} : { next: location.href } });
      throw err;
    }
  },
  component: AppShell,
  errorComponent: RouteError,
  pendingComponent: RoutePending,
});

const dashboardRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/',
  loader: ({ context }) => context.queryClient.ensureQueryData(channelsQuery),
  component: DashboardScreen,
});

const composeRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/compose',
  validateSearch: (s: Record<string, unknown>): { pieceId?: string } => {
    const pieceId = uuid(s.pieceId);
    return pieceId ? { pieceId } : {};
  },
  loaderDeps: ({ search }) => ({ pieceId: search.pieceId }),
  loader: async ({ context, deps }) => {
    await context.queryClient.ensureQueryData(channelsQuery);
    if (deps.pieceId) await context.queryClient.ensureQueryData(pieceQuery(deps.pieceId));
  },
  component: function ComposeRoute() {
    const { pieceId } = composeRoute.useSearch();
    return <ComposeScreen key={pieceId ?? 'new'} {...(pieceId ? { pieceId } : {})} />;
  },
});

const calendarRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/calendar',
  validateSearch: (s: Record<string, unknown>): CalendarSearch => {
    const out: CalendarSearch = {};
    if (s.view === 'week' || s.view === 'month') out.view = s.view;
    const date = str(s.date);
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) out.date = date;
    const channelId = uuid(s.channelId);
    if (channelId) out.channelId = channelId;
    const state = str(s.state);
    if (state) out.state = state;
    return out;
  },
  loader: ({ context }) => context.queryClient.ensureQueryData(channelsQuery),
  component: function CalendarRoute() {
    const search = calendarRoute.useSearch();
    return <CalendarScreen search={search} />;
  },
});

const deliveriesRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/deliveries',
  validateSearch: (s: Record<string, unknown>): DeliveriesSearch => {
    const out: DeliveriesSearch = {};
    const state = str(s.state);
    if (state) out.state = state;
    const channelId = uuid(s.channelId);
    if (channelId) out.channelId = channelId;
    return out;
  },
  loaderDeps: ({ search }) => search,
  loader: ({ context, deps }) =>
    context.queryClient.ensureQueryData(
      deliveriesQuery({ ...(deps.state ? { state: deps.state.split(',') } : {}), ...(deps.channelId ? { channelId: deps.channelId } : {}) }),
    ),
  component: function DeliveriesRoute() {
    const search = deliveriesRoute.useSearch();
    return <DeliveriesScreen search={search} />;
  },
});

const deliveryRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/deliveries/$id',
  loader: ({ context, params }) => context.queryClient.ensureQueryData(deliveryQuery(params.id)),
  component: function DeliveryRoute() {
    const { id } = deliveryRoute.useParams();
    return <DeliveryDetailScreen id={id} />;
  },
});

const channelsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/channels',
  validateSearch: (s: Record<string, unknown>): ChannelsSearch => {
    const out: ChannelsSearch = {};
    const connected = str(s.connected);
    if (connected) out.connected = connected;
    const error = str(s.error);
    if (error) out.error = error;
    return out;
  },
  loader: async ({ context }) => {
    await notForGuests(context.queryClient);
    await context.queryClient.ensureQueryData(channelsQuery);
  },
  component: function ChannelsRoute() {
    const search = channelsRoute.useSearch();
    return <ChannelsScreen search={search} />;
  },
});

const mediaRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/media',
  loader: async ({ context }) => {
    await notForGuests(context.queryClient);
    await context.queryClient.ensureQueryData(mediaListQuery);
  },
  component: MediaScreen,
});

// The Campaigns section (ADR 0012): the owner, and users the owner switched Campaign tools on for.
const campaignsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/campaigns',
  loader: async ({ context }) => {
    const me = await context.queryClient.ensureQueryData(meQuery);
    if (!me.campaignTools) throw notFound();
    await context.queryClient.ensureQueryData(campaignDetailsQuery);
  },
  component: CampaignsScreen,
});

const campaignRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/campaigns/$id',
  loader: async ({ context, params }) => {
    const me = await context.queryClient.ensureQueryData(meQuery);
    if (!me.campaignTools || !UUID.test(params.id)) throw notFound();
    await Promise.all([context.queryClient.ensureQueryData(campaignDetailQuery(params.id)), context.queryClient.ensureQueryData(channelsQuery)]);
  },
  component: function CampaignRoute() {
    const { id } = campaignRoute.useParams();
    return <CampaignDetailScreen key={id} id={id} />;
  },
});

// Content Rewards submissions (ADR 0013): the same users as the Campaigns section.
const submissionsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/submissions',
  loader: async ({ context }) => {
    const me = await context.queryClient.ensureQueryData(meQuery);
    if (!me.campaignTools) throw notFound();
    await context.queryClient.ensureQueryData(clipSubmissionsQuery);
  },
  component: SubmissionsScreen,
});

const settingsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/settings',
  // The platform apps are the owner's (ADR 0009): only the owner's Settings loads them.
  loader: async ({ context }) => {
    await notForGuests(context.queryClient);
    const me = await context.queryClient.ensureQueryData(meQuery);
    if (me.isOwner) await context.queryClient.ensureQueryData(appCredentialsQuery);
  },
  component: SettingsScreen,
});

const usersRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/users',
  loader: async ({ context }) => {
    const me = await context.queryClient.ensureQueryData(meQuery);
    if (!me.isOwner) throw notFound();
    await context.queryClient.ensureQueryData(usersQuery);
  },
  component: UsersScreen,
});

const sandboxRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/sandbox',
  validateSearch: (s: Record<string, unknown>): { channelId?: string } => {
    const channelId = uuid(s.channelId);
    return channelId ? { channelId } : {};
  },
  loaderDeps: ({ search }) => ({ channelId: search.channelId }),
  loader: ({ context, deps }) => context.queryClient.ensureQueryData(sandboxFeedQuery(deps.channelId)),
  component: function SandboxRoute() {
    const { channelId } = sandboxRoute.useSearch();
    return <SandboxFeedScreen {...(channelId ? { channelId } : {})} />;
  },
});

export const routeTree = rootRoute.addChildren([
  signInRoute,
  joinRoute,
  resetPasswordRoute,
  appRoute.addChildren([dashboardRoute, composeRoute, calendarRoute, deliveriesRoute, deliveryRoute, channelsRoute, mediaRoute, campaignsRoute, campaignRoute, submissionsRoute, settingsRoute, usersRoute, sandboxRoute]),
]);

export const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: 'intent',
  // Data freshness is TanStack Query's job; the router only waits for ensureQueryData.
  defaultPreloadStaleTime: 0,
  defaultPendingMs: 150,
  defaultPendingComponent: RoutePending,
  defaultErrorComponent: RouteError,
  defaultNotFoundComponent: NotFound,
  scrollRestoration: true,
});

// An open page of a guest learns from whatever it asks next that the demo is over.
let leaving = false;
whenGuestDemoIsOver(() => {
  if (leaving) return;
  leaving = true;
  void router.navigate({ to: '/signin', search: { demo: 'ended' }, replace: true }).finally(() => {
    // After the screens are gone: they would only ask again, and the composer would save its draft.
    leaveGuestDemo();
    queryClient.clear();
    leaving = false;
  });
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
