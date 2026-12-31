/**
 * The guest demo in the browser (ADR 0023; ui.md §2, §3.1, §3.3): the real routes, screens and API
 * client against a small pretend server. That server notes everything a guest's page asks for that a
 * guest may not have, so a screen cannot quietly depend on a closed endpoint.
 */
import {
  allowedActions,
  endpoints,
  GUEST_MESSAGES,
  type Channel,
  type DeliveryDetailResponse,
  type DeliveryState,
  type DeliverySummary,
  type EndpointDef,
  type EndpointName,
  type MeResponse,
  type SandboxFeedResponse,
} from '@cloudclipp/shared';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { draftStorageKey, emptyDraft, saveStoredDraft } from './features/compose/draft';
import { hadGuestDemo, rememberGuestDemo } from './lib/guest';
import { queryClient } from './lib/query';
import { router } from './router';

vi.setConfig({ testTimeout: 20_000 });
window.scrollTo = () => undefined;

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

const CHANNELS: Channel[] = ['Demo: reliable', 'Demo: unreliable', 'Demo: rate limited'].map((displayName, i) => ({
  id: id(i + 1),
  connectorId: 'sandbox',
  externalId: `demo-${i}`,
  displayName,
  handle: null,
  avatarUrl: null,
  health: 'healthy',
  healthReason: null,
  tokenExpiresAt: null,
  quota: null,
  settings: {},
  capabilities: {},
  createdAt: at(-60),
  updatedAt: at(-60),
}));

function delivery(n: number, state: DeliveryState): DeliverySummary {
  return {
    id: id(100 + n),
    pieceId: id(200 + n),
    channel: CHANNELS[1] as Channel,
    state,
    stateReason: null,
    occurrenceAt: at(60),
    prepareAt: at(50),
    dueAt: at(60),
    retryAt: null,
    maxLatenessMinutes: 60,
    platformScheduled: false,
    verification: state === 'published' ? 'verified' : 'pending',
    contentVersion: 1,
    version: 1,
    publishedAt: state === 'published' ? at(-5) : null,
    captionSnippet: `Hello from a guest (${state})`,
    thumbnailAssetId: null,
    permalink: state === 'published' ? 'https://sandbox.invalid/p/1' : null,
    anyPartLive: state === 'published',
    inFlight: false,
    allowedActions: [...allowedActions(state, { anyPartLive: state === 'published', inFlight: false })],
    campaign: null,
    createdAt: at(-60),
    updatedAt: at(-60),
  };
}

const SCHEDULED = delivery(1, 'scheduled');
const PUBLISHED = delivery(2, 'published');
const REVIEW = delivery(3, 'needs_review');

function detail(d: DeliverySummary): DeliveryDetailResponse {
  const live = d.state === 'published';
  return {
    delivery: d,
    piece: { id: d.pieceId, title: null, text: d.captionSnippet },
    channel: CHANNELS[1] as Channel,
    parts: [{ id: id(300), seq: 1, kind: 'root', state: live ? 'live' : 'pending', delayAfterPrevSeconds: 0, platformId: live ? 'sb_1' : null, permalink: d.permalink, acceptedAt: d.publishedAt, preparedExpiresAt: null }],
    attempts: [],
    stateChanges: [],
    validation: [],
  };
}

const FEED: SandboxFeedResponse = {
  posts: [{ id: 'sb_1', channelId: id(2), partKey: 'cc:1', kind: 'root', parentId: null, text: 'Hello from a guest', mediaCount: 0, permalink: 'https://sandbox.invalid/p/1', createdAt: at(-5), visibleAt: at(-5), requestCount: 1, checkCount: 2, waitCount: 0, postsForPartKey: 1 }],
  counters: { duplicatePartKeys: 0 },
};

// ------------------------------------------------------------------ the pretend server

type Visitor = 'nobody' | 'guest' | 'owner' | 'ended';
const server = {
  who: 'nobody' as Visitor,
  guestLogin: true,
  start: null as { status: number; code: string; detail: string } | null,
  deliveries: [] as DeliverySummary[],
};
let asked: { name: string; method: string; path: string; body?: unknown; headers: Headers }[] = [];
let closed: string[] = [];

const json = (status: number, body: unknown, type = 'application/json') => new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });
const problem = (status: number, code: string, detail: string) => json(status, { type: 'about:blank', title: 'A problem', status, code, detail }, 'application/problem+json');

function endpointFor(method: string, path: string): EndpointName | undefined {
  const matches = (Object.entries(endpoints) as [EndpointName, EndpointDef][]).filter(([, def]) => def.method === method && new RegExp(`^${def.path.replace(/:[a-zA-Z]+/g, '[^/]+')}$`).test(path));
  return (matches.find(([, def]) => !def.path.includes(':')) ?? matches[0])?.[0];
}

function me(): MeResponse {
  const guest = server.who === 'guest';
  return {
    user: { id: guest ? 'g1' : 'o1', email: guest ? 'k3@guest.invalid' : 'owner@example.com', name: guest ? 'Guest' : 'The owner', image: null },
    workspace: { id: id(900), name: guest ? 'Guest demo' : 'Mine', timezone: 'UTC', maxLatenessMinutes: 60, createdAt: at(-60), updatedAt: at(-60) },
    role: 'owner',
    isOwner: !guest,
    campaignTools: !guest,
    storage: { usedBytes: 0, limitMb: guest ? 0 : null },
    isGuest: guest,
    guestEndsAt: guest ? at(23 * 60 + 59) : null,
  };
}

function answer(name: EndpointName, path: string): Response {
  const last = path.split('/').at(-1);
  switch (name) {
    case 'getMe':
      return json(200, me());
    case 'listChannels':
      return json(200, { items: CHANNELS });
    case 'listDeliveries':
      return json(200, { items: server.deliveries });
    case 'getDelivery': {
      const d = server.deliveries.find((x) => x.id === last);
      return d ? json(200, detail(d)) : problem(404, 'not_found', 'Not found');
    }
    case 'listNotifications':
      return json(200, { items: [], unreadCount: 0 });
    case 'sandboxFeed':
      return json(200, FEED);
    case 'deletePiece':
      server.deliveries = server.deliveries.filter((d) => d.pieceId !== last);
      return new Response(null, { status: 204 });
    default:
      return json(200, { items: [] });
  }
}

async function fetchStub(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const path = String(input).split('?')[0] as string;
  const method = init.method ?? 'GET';
  const name = path.startsWith('/api/auth/') ? path : endpointFor(method, path);
  if (!name) throw new Error(`no endpoint ${method} ${path}`);
  asked.push({ name, method, path, headers: new Headers(init.headers), ...(init.body ? { body: JSON.parse(String(init.body)) as unknown } : {}) });
  if (path === '/api/auth/sign-in/anonymous') {
    if (server.start) return problem(server.start.status, server.start.code, server.start.detail);
    server.who = 'guest';
    return json(200, { user: { id: 'g1' } });
  }
  if (path === '/api/auth/sign-in/email') {
    server.who = 'owner';
    return json(200, { user: { id: 'o1' } });
  }
  if (path === '/api/auth/sign-out') {
    server.who = 'nobody';
    return json(200, { success: true });
  }
  const def = endpoints[name as EndpointName] as EndpointDef;
  if (name === 'installStatus') return json(200, { hasOwner: true, sandboxEnabled: true, setupKeyRequired: false, guestLogin: server.guestLogin });
  if (server.who === 'nobody') return problem(401, 'unauthorized', 'Sign in first');
  if (server.who === 'ended') return problem(401, 'guest_demo_ended', GUEST_MESSAGES.ended);
  if (server.who === 'guest' && !def.guest) {
    closed.push(name);
    return problem(403, 'guest_not_allowed', GUEST_MESSAGES.notAllowed);
  }
  return answer(name as EndpointName, path);
}

// ------------------------------------------------------------------ helpers

async function open(href: string): Promise<void> {
  window.history.replaceState(null, '', href);
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await router.load();
}
const go = (href: string) => router.navigate({ href });
const visible = () => document.body.textContent ?? '';
const linksTo = () => [...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href') as string);
const banner = () => screen.findByRole('complementary', { name: 'Guest demo' });

beforeEach(() => {
  server.who = 'nobody';
  server.guestLogin = true;
  server.start = null;
  server.deliveries = [SCHEDULED, PUBLISHED, REVIEW];
  asked = [];
  closed = [];
  vi.stubGlobal('fetch', vi.fn(fetchStub));
});
afterEach(async () => {
  cleanup();
  queryClient.clear();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

// ------------------------------------------------------------------ tests

describe('the sign-in page', () => {
  it('shows nothing of the guest demo while it is off', async () => {
    server.guestLogin = false;
    await open('/signin');
    await screen.findByRole('button', { name: 'Sign in' });
    expect(screen.queryByRole('button', { name: /guest/i })).toBeNull();
    expect(visible()).not.toMatch(/guest|pretend|No account needed/i);
  });

  it('offers it under the form while it is on, and one click opens a working Cloudy', async () => {
    await open('/signin');
    const button = await screen.findByRole('button', { name: 'Try it as a guest' });
    expect(within(button.closest('section') as HTMLElement).getByText('or')).toBeTruthy();
    expect(screen.getByText('No account needed. Posts go to pretend channels, and everything you make is deleted after 24 hours.')).toBeTruthy();
    fireEvent.click(button);
    expect((await banner()).textContent).toBe('Guest demo. Nothing here reaches a real platform.23 h left');
    expect(await screen.findByRole('heading', { name: 'Launch deck' })).toBeTruthy();
    const start = asked.find((a) => a.path === '/api/auth/sign-in/anonymous');
    expect(start?.headers.get('x-cloudclipp-timezone')).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it.each([
    ['full', { status: 503, code: 'guest_demo_full', detail: GUEST_MESSAGES.full }],
    ['starting too often', { status: 429, code: 'guest_demo_busy', detail: GUEST_MESSAGES.busy }],
    ['not available', { status: 503, code: 'guest_unavailable', detail: GUEST_MESSAGES.unavailable }],
    ['for people without an account', { status: 409, code: 'already_signed_in', detail: GUEST_MESSAGES.signedIn }],
  ])('says when the demo is %s, and the button can be tried again', async (_why, refusal) => {
    server.start = refusal;
    await open('/signin');
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: 'Try it as a guest' });
    button.focus();
    fireEvent.click(button);
    // What a browser does to a button that is disabled while it works; this pretend one does not.
    button.blur();
    expect((await screen.findByRole('alert')).textContent).toBe(refusal.detail);
    expect(button.disabled).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(button));
    expect(hadGuestDemo()).toBe(false);
  });
});

describe('inside the demo', () => {
  beforeEach(() => {
    server.who = 'guest';
    rememberGuestDemo();
  });

  it('the menu holds what a guest can use, and "End demo"', async () => {
    await open('/');
    await banner();
    const menus = screen.getAllByRole('navigation').map((nav) => [...nav.querySelectorAll('a, button')].map((el) => el.textContent));
    expect(menus).toEqual([
      ['Dashboard', 'Compose', 'Calendar', 'Deliveries', 'Sandbox feed', 'End demo'],
      ['Dashboard', 'Compose', 'Calendar', 'Deliveries', 'Sandbox', 'End demo'],
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Account: Guest' }));
    const account = await screen.findByRole('dialog', { name: 'Account' }).catch(() => document.body);
    expect(account.textContent).not.toMatch(/guest\.invalid|Sign out/);
  });

  it.each([
    ['/', 'Launch deck'],
    ['/compose', 'Compose'],
    ['/calendar', 'Calendar'],
    ['/deliveries', 'Deliveries'],
    [`/deliveries/${SCHEDULED.id}`, 'Demo: unreliable'],
    [`/deliveries/${PUBLISHED.id}`, 'Demo: unreliable'],
    ['/sandbox', 'Sandbox feed'],
  ])('%s works with what a guest may ask for, and leads to no closed page', async (href, title) => {
    await open(href);
    expect(await screen.findByRole('heading', { level: 1, name: title }, { timeout: 10_000 })).toBeTruthy();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(closed).toEqual([]);
    expect(linksTo().filter((h) => /^\/(channels|media|settings|users|campaigns|submissions)/.test(h))).toEqual([]);
    expect(linksTo().filter((h) => h.includes('sandbox.invalid'))).toEqual([]);
    expect(visible()).not.toMatch(/campaign|submission/i);
  });

  it.each(['/channels', '/media', '/settings', '/users', '/campaigns', `/campaigns/${id(5)}`, '/submissions'])('%s does not exist for a guest', async (href) => {
    await open(href);
    expect(await screen.findByText('Off the map')).toBeTruthy();
    expect(closed).toEqual([]);
  });

  it('offers only the actions a guest may take', async () => {
    const actions = () => screen.queryByRole('group', { name: 'Delivery actions' })?.textContent ?? '';
    await open(`/deliveries/${SCHEDULED.id}`);
    await screen.findByRole('button', { name: 'Delete post' });
    expect(SCHEDULED.allowedActions).toContain('unschedule');
    expect(actions()).toBe('Publish nowRescheduleCancel');
    expect(REVIEW.allowedActions).toContain('resolve_live');
    await go(`/deliveries/${REVIEW.id}`);
    await waitFor(() => expect(screen.getByText(/Hello from a guest \(needs_review\)/)).toBeTruthy());
    expect(actions()).toBe('Cancel');
  });

  it('a published post leads to the Sandbox feed', async () => {
    await open(`/deliveries/${PUBLISHED.id}`);
    const link = await screen.findByRole('link', { name: 'See it in the Sandbox feed' });
    expect(link.getAttribute('href')).toBe(`/sandbox?channelId=${id(2)}`);
  });

  it('refuses a new time after the demo ends, before asking the server', async () => {
    await open(`/deliveries/${SCHEDULED.id}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Reschedule' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Date'), { target: { value: at(3 * 24 * 60).slice(0, 10) } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reschedule' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Pick a time before your demo ends.');
    expect(asked.some((a) => a.name === 'deliveryAction')).toBe(false);
  });

  it('a guest can delete a post, after being asked', async () => {
    await open(`/deliveries/${SCHEDULED.id}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete post' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete this post?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete post' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/deliveries'));
    expect(asked.find((a) => a.method === 'DELETE')?.path).toBe(`/api/pieces/${SCHEDULED.pieceId}`);
    await waitFor(() => expect(visible()).toContain('needs_review'));
    expect(visible()).not.toContain('(scheduled)');
  });

  it('the composer is for text: no media, campaign or platform settings, and it starts with "Post now"', async () => {
    await open('/compose');
    fireEvent.click(await screen.findByRole('button', { name: /Demo: unreliable/ }, { timeout: 10_000 }));
    expect(screen.getByRole('radio', { name: 'Post now' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByText('Media')).toBeNull();
    expect(visible()).toContain('Write something.');
    fireEvent.click(screen.getByRole('tab', { name: /Demo: unreliable/ }));
    expect(await screen.findByRole('switch', { name: /Use different text/ })).toBeTruthy();
    expect(visible()).not.toMatch(/fault|first comment|thread/i);
  });

  it('"End demo" asks first, then ends it and says so', async () => {
    await open('/');
    await banner();
    fireEvent.click(screen.getAllByRole('button', { name: 'End demo' })[0] as HTMLElement);
    const dialog = await screen.findByRole('dialog', { name: 'End the demo?' });
    expect(asked.some((a) => a.path === '/api/auth/sign-out')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'End demo' }));
    expect(await screen.findByText(GUEST_MESSAGES.ended)).toBeTruthy();
    expect(router.state.location.pathname).toBe('/signin');
    expect(asked.some((a) => a.path === '/api/auth/sign-out')).toBe(true);
    expect(hadGuestDemo()).toBe(false);
  });
});

describe('when the demo is over', () => {
  const draft = { ...emptyDraft('UTC'), text: 'half a thought' };
  beforeEach(() => {
    rememberGuestDemo();
    saveStoredDraft(draftStorageKey(undefined, true), draft);
    saveStoredDraft(draftStorageKey(undefined), draft);
  });
  const draftsLeft = () => [draftStorageKey(undefined, true), draftStorageKey(undefined)].map((k) => window.localStorage.getItem(k) !== null);

  it('an open page goes to the sign-in page, which says why; only the guest’s drafts are deleted', async () => {
    server.who = 'guest';
    await open('/deliveries');
    await banner();
    server.who = 'ended';
    await queryClient.invalidateQueries({ queryKey: ['notifications'] });
    expect(await screen.findByText(GUEST_MESSAGES.ended)).toBeTruthy();
    expect(router.state.location.href).toBe('/signin?demo=ended');
    await waitFor(() => expect(draftsLeft()).toEqual([false, true]));
    expect(screen.getByRole('button', { name: 'Try it as a guest' })).toBeTruthy();
  });

  it('coming back after everything was deleted says it too, once', async () => {
    server.who = 'nobody';
    await open('/deliveries');
    expect(await screen.findByText(GUEST_MESSAGES.ended)).toBeTruthy();
    expect(draftsLeft()).toEqual([false, true]);
    await go('/');
    await waitFor(() => expect(router.state.location.href).toBe('/signin'));
    await waitFor(() => expect(screen.queryByText(GUEST_MESSAGES.ended)).toBeNull());
  });

  it('does not promise a new demo when the owner has switched them off', async () => {
    server.who = 'ended';
    server.guestLogin = false;
    await open('/');
    expect(await screen.findByText('Your guest demo has ended and its posts were deleted.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /guest/i })).toBeNull();
  });

  it('is forgotten once someone signs in here', async () => {
    await open('/signin');
    fireEvent.change(await screen.findByLabelText(/Email/), { target: { value: 'owner@example.com' } });
    fireEvent.change(screen.getByLabelText(/Password/), { target: { value: 'not-a-real-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('heading', { name: 'Launch deck' })).toBeTruthy();
    expect(hadGuestDemo()).toBe(false);
  });
});

describe('everyone else', () => {
  it('sees no trace of the demo, and everything they had before', async () => {
    server.who = 'owner';
    await open(`/deliveries/${SCHEDULED.id}`);
    await screen.findByRole('group', { name: 'Delivery actions' });
    expect(screen.queryByRole('complementary', { name: 'Guest demo' })).toBeNull();
    expect(screen.queryByRole('button', { name: /End demo|Delete post/ })).toBeNull();
    expect(screen.getByRole('group', { name: 'Delivery actions' }).textContent).toBe('Publish nowRescheduleCancelUnschedule');
    expect(linksTo()).toEqual(expect.arrayContaining(['/channels', '/media', '/settings', '/users', '/campaigns', '/submissions', '/sandbox']));
    expect(visible()).toContain('Campaign');
  });

  it('an expired session still goes to the plain sign-in page and back to where they were', async () => {
    await open('/deliveries');
    await screen.findByRole('button', { name: 'Sign in' });
    expect(router.state.location.search).toEqual({ next: '/deliveries' });
  });
});
