import { useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { CalendarDays, FlaskConical, Globe, Images, Keyboard, LayoutDashboard, ListChecks, LogOut, Megaphone, PanelLeftClose, PanelLeftOpen, RadioTower, Rocket, Send, Settings, SquarePen, Users, type LucideIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Logo } from '../../components/Brand';
import { Avatar, buttonClass, Chip, ConfirmDialog, Dialog, IconButton, Kbd, Popover, useToast } from '../../components/ui';
import { authApi } from '../../lib/api';
import { cn } from '../../lib/cn';
import { useGuest, useMe, useSandboxEnabled } from '../../lib/session';
import { SHORTCUTS, useShortcuts } from '../../lib/shortcuts';
import { zoneAbbrev } from '../../lib/time';
import { clearStoredDrafts } from '../compose/draft';
import { GuestBanner } from './GuestBanner';
import { NotificationsBell } from './Notifications';

type NavTo = '/' | '/compose' | '/calendar' | '/deliveries' | '/channels' | '/media' | '/campaigns' | '/submissions' | '/settings' | '/users' | '/sandbox';

interface NavItem {
  to: NavTo;
  label: string;
  icon: LucideIcon;
  exact?: boolean;
}

const NAV: readonly NavItem[] = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard, exact: true },
  { to: '/compose', label: 'Compose', icon: SquarePen },
  { to: '/calendar', label: 'Calendar', icon: CalendarDays },
  { to: '/deliveries', label: 'Deliveries', icon: ListChecks },
  { to: '/channels', label: 'Channels', icon: RadioTower },
  { to: '/media', label: 'Media', icon: Images },
  { to: '/settings', label: 'Settings', icon: Settings },
];
const SANDBOX_NAV: NavItem = { to: '/sandbox', label: 'Sandbox feed', icon: FlaskConical };
/** The Campaigns section (ADR 0012): only for users with Campaign tools. Sits before Settings. */
const CAMPAIGNS_NAV: NavItem = { to: '/campaigns', label: 'Campaigns', icon: Megaphone };
/** Content Rewards submissions (ADR 0013): with Campaign tools, after Campaigns. */
const SUBMISSIONS_NAV: NavItem = { to: '/submissions', label: 'Submissions', icon: Send };
/** The owner's Users page (ADR 0009); nobody else sees it. */
const USERS_NAV: NavItem = { to: '/users', label: 'Users', icon: Users };
/** A guest of the demo (ADR 0023) sees only what they can use. "End demo" follows as a button. */
const GUEST_SCREENS: readonly NavTo[] = ['/', '/compose', '/calendar', '/deliveries'];
const GUEST_NAV: readonly NavItem[] = [...NAV.filter((i) => GUEST_SCREENS.includes(i.to)), SANDBOX_NAV];

const RAIL_KEY = 'cc.rail.collapsed';

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(RAIL_KEY) === '1';
  } catch {
    return false;
  }
}

const RAIL_ITEM = 'cc-focus cc-press group flex h-11 items-center gap-3 rounded-control px-3 text-sm font-semibold text-ink-2 hover:bg-white/70 hover:text-ink';
const MOBILE_ITEM = 'cc-focus flex min-w-0 flex-1 flex-col items-center gap-0.5 rounded-control py-1.5 text-[10px] font-semibold text-ink-2';

/** Left rail (glass, collapsible to icons). Becomes a bottom bar under 768 px. */
function Rail({ items, collapsed, onToggle, onEndDemo }: { items: readonly NavItem[]; collapsed: boolean; onToggle: () => void; onEndDemo: (() => void) | null }) {
  return (
    <aside
      className={cn('sticky top-0 z-30 hidden h-dvh shrink-0 flex-col p-3 transition-[width] duration-300 md:flex', collapsed ? 'w-[var(--cc-rail-width-collapsed)]' : 'w-[var(--cc-rail-width)]')}
      aria-label="Main navigation"
    >
      <div className="cc-glass flex h-full flex-col rounded-card p-2.5">
        <div className={cn('flex items-center px-1.5 pt-1.5 pb-4', collapsed ? 'justify-center' : 'justify-between')}>
          <Link to="/" className="cc-focus rounded-xl" aria-label="CloudClipp home">
            <Logo compact={collapsed} />
          </Link>
        </div>
        <nav className="flex flex-1 flex-col gap-1">
          {items.map((item) => (
            <Link
              key={item.to}
              to={item.to}
              activeOptions={{ exact: item.exact ?? false }}
              title={collapsed ? item.label : undefined}
              className={cn(
                RAIL_ITEM,
                'data-[status=active]:bg-white data-[status=active]:text-ink data-[status=active]:shadow-[0_6px_18px_rgba(31,38,135,0.10)]',
                collapsed && 'justify-center px-0',
              )}
            >
              <item.icon size={19} strokeWidth={1.75} className="shrink-0 group-data-[status=active]:text-tone-violet" aria-hidden="true" />
              <span className={cn(collapsed && 'sr-only')}>{item.label}</span>
            </Link>
          ))}
          {onEndDemo ? (
            <button type="button" onClick={onEndDemo} title={collapsed ? 'End demo' : undefined} className={cn(RAIL_ITEM, 'hover:text-tone-rose', collapsed && 'justify-center px-0')}>
              <LogOut size={19} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />
              <span className={cn(collapsed && 'sr-only')}>End demo</span>
            </button>
          ) : null}
        </nav>
        <div className={cn('pt-2', collapsed ? 'flex justify-center' : 'px-1')}>
          <IconButton
            label={collapsed ? 'Expand navigation' : 'Collapse navigation'}
            icon={collapsed ? <PanelLeftOpen size={18} strokeWidth={1.75} /> : <PanelLeftClose size={18} strokeWidth={1.75} />}
            onClick={onToggle}
            tooltipSide="right"
          />
        </div>
      </div>
    </aside>
  );
}

function MobileNav({ items, onEndDemo }: { items: readonly NavItem[]; onEndDemo: (() => void) | null }) {
  return (
    <nav className="cc-glass fixed inset-x-2 bottom-2 z-40 flex justify-around rounded-card p-1.5 md:hidden" aria-label="Main navigation">
      {items.map((item) => (
        <Link
          key={item.to}
          to={item.to}
          activeOptions={{ exact: item.exact ?? false }}
          className={cn(MOBILE_ITEM, 'data-[status=active]:bg-white data-[status=active]:text-tone-violet')}
        >
          <item.icon size={19} strokeWidth={1.75} aria-hidden="true" />
          <span className="max-w-full truncate">{item.label.split(' ')[0]}</span>
        </Link>
      ))}
      {onEndDemo ? (
        <button type="button" onClick={onEndDemo} className={MOBILE_ITEM}>
          <LogOut size={19} strokeWidth={1.75} aria-hidden="true" />
          <span className="max-w-full truncate">End demo</span>
        </button>
      ) : null}
    </nav>
  );
}

/** Signs out, which for a guest ends the demo, and leaves nothing of theirs in this browser. */
function useSignOut(): { busy: boolean; signOut: () => Promise<void> } {
  const { isGuest } = useMe();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const signOut = async () => {
    setBusy(true);
    try {
      await authApi.signOut();
      qc.clear();
      // Unsent drafts stay in this browser otherwise, readable by whoever uses it next.
      clearStoredDrafts(isGuest);
      await navigate({ to: '/signin', search: isGuest ? { demo: 'ended' } : {} });
      // The compose screen autosaves every two seconds until it is left: clear again now it is gone.
      clearStoredDrafts(isGuest);
    } catch (err) {
      toast.problem(err, isGuest ? 'Could not end the demo' : 'Could not sign out');
    } finally {
      setBusy(false);
    }
  };
  return { busy, signOut };
}

function EndDemoDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { busy, signOut } = useSignOut();
  return (
    <ConfirmDialog
      open={open}
      onClose={onClose}
      title="End the demo?"
      body="Everything you made here is deleted, and you go back to the sign-in page."
      confirmLabel="End demo"
      tone="danger"
      busy={busy}
      onConfirm={() => void signOut()}
    />
  );
}

function UserMenu({ onShortcuts, onEndDemo }: { onShortcuts: () => void; onEndDemo: (() => void) | null }) {
  const me = useMe();
  const { busy, signOut } = useSignOut();
  return (
    <Popover
      label="Account"
      width="w-64"
      trigger={(props) => (
        <button {...props} type="button" className="cc-focus cc-press rounded-full [--cc-focus-radius:999px]" aria-label={`Account: ${me.user.name}`}>
          <Avatar name={me.user.name || me.user.email} src={me.user.image} size={38} decorative />
        </button>
      )}
    >
      {(close) => (
        <div className="p-1">
          <div className="px-2.5 py-2">
            <p className="truncate text-sm font-bold text-ink">{me.user.name}</p>
            <p className="truncate text-xs text-ink-2">{me.isGuest ? 'Trying Cloudy without an account' : me.user.email}</p>
          </div>
          <div className="my-1 border-t border-hairline" />
          <button
            type="button"
            onClick={() => {
              close();
              onShortcuts();
            }}
            className="cc-focus flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-sm font-semibold text-ink-2 hover:bg-white hover:text-ink"
          >
            <Keyboard size={16} strokeWidth={1.75} aria-hidden="true" /> Keyboard shortcuts
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (!onEndDemo) return void signOut();
              close();
              onEndDemo();
            }}
            className="cc-focus flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-sm font-semibold text-ink-2 hover:bg-white hover:text-tone-rose"
          >
            <LogOut size={16} strokeWidth={1.75} aria-hidden="true" /> {onEndDemo ? 'End demo' : 'Sign out'}
          </button>
        </div>
      )}
    </Popover>
  );
}

function TopBar({ onShortcuts, onEndDemo }: { onShortcuts: () => void; onEndDemo: (() => void) | null }) {
  const me = useMe();
  const tz = me.workspace.timezone;
  const zone = (
    <Chip tone="indigo" size="md" icon={<Globe size={13} strokeWidth={2} aria-hidden="true" />}>
      {tz} <span className="font-mono opacity-70">{zoneAbbrev(tz)}</span>
    </Chip>
  );
  return (
    <header className="sticky top-0 z-20 px-3 pt-3 md:px-6">
      <div className="cc-glass flex h-[var(--cc-topbar-height)] items-center gap-3 rounded-card px-3 sm:px-4">
        <div className="md:hidden">
          <Logo compact />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-[11px] font-bold tracking-wider text-muted-strong uppercase">Workspace</p>
          <p className="truncate text-sm font-extrabold text-ink">{me.workspace.name}</p>
        </div>
        {me.isGuest ? (
          <span className="hidden sm:inline-flex" title="Time zone of this demo">
            {zone}
          </span>
        ) : (
          <Link to="/settings" className="cc-focus hidden rounded-pill [--cc-focus-radius:999px] sm:inline-flex" title="Workspace time zone (change in Settings)">
            {zone}
          </Link>
        )}
        <Link to="/compose" className={buttonClass({ variant: 'primary', className: 'max-sm:px-3' })}>
          <Rocket size={17} strokeWidth={2} aria-hidden="true" />
          <span className="max-sm:sr-only">Launch post</span>
        </Link>
        <NotificationsBell />
        <UserMenu onShortcuts={onShortcuts} onEndDemo={onEndDemo} />
      </div>
    </header>
  );
}

function ShortcutSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { isGuest } = useMe();
  return (
    <Dialog open={open} onClose={onClose} title="Keyboard shortcuts" size="sm">
      <ul className="space-y-2">
        {SHORTCUTS.filter((s) => !(isGuest && s.keys === 'g k')).map((s) => (
          <li key={s.keys} className="flex items-center justify-between gap-4 rounded-control bg-white/60 px-3 py-2">
            <span className="text-sm text-ink">{s.label}</span>
            <span className="flex gap-1">
              {s.keys.split(' ').map((k, i) => (
                <Kbd key={`${k}${i}`}>{k}</Kbd>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}

/**
 * App shell (ui.md §2): rail, top bar with Launch button, timezone chip, notifications; shortcuts.
 * A guest of the demo (ADR 0023) gets a banner, a shorter menu, and "End demo" instead of signing out.
 */
export function AppShell() {
  const sandbox = useSandboxEnabled();
  const { isOwner, campaignTools } = useMe();
  const guest = useGuest();
  const main = campaignTools ? [...NAV.slice(0, -1), CAMPAIGNS_NAV, SUBMISSIONS_NAV, ...NAV.slice(-1)] : NAV;
  const items = guest ? GUEST_NAV : [...main, ...(isOwner ? [USERS_NAV] : []), ...(sandbox ? [SANDBOX_NAV] : [])];
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [help, setHelp] = useState(false);
  const [ending, setEnding] = useState(false);
  const onEndDemo = guest ? () => setEnding(true) : null;
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  useEffect(() => {
    try {
      window.localStorage.setItem(RAIL_KEY, collapsed ? '1' : '0');
    } catch {
      // storage unavailable: the rail just forgets
    }
  }, [collapsed]);

  useShortcuts((a) => {
    if (a === 'help') setHelp(true);
    else if (a === 'compose') void navigate({ to: '/compose' });
    else if (a === 'dashboard') void navigate({ to: '/' });
    else if (a === 'calendar') void navigate({ to: '/calendar' });
    else if (a === 'channels' && !guest) void navigate({ to: '/channels' });
  });

  // Move focus to the page on navigation (screen readers announce the new screen).
  useEffect(() => {
    document.getElementById('main')?.focus({ preventScroll: true });
  }, [pathname]);

  return (
    <div className="relative z-10 flex min-h-dvh">
      <a href="#main" className="cc-focus sr-only z-50 rounded-control bg-white px-3 py-2 font-semibold focus:not-sr-only focus:fixed focus:top-3 focus:left-3">
        Skip to content
      </a>
      <Rail items={items} collapsed={collapsed} onToggle={() => setCollapsed((c) => !c)} onEndDemo={onEndDemo} />
      <div className="flex min-w-0 flex-1 flex-col">
        {guest ? <GuestBanner endsAt={guest.endsAt} /> : null}
        <TopBar onShortcuts={() => setHelp(true)} onEndDemo={onEndDemo} />
        <main id="main" tabIndex={-1} className="flex-1 px-3 pt-5 pb-28 outline-none md:px-6 md:pb-10">
          <Outlet />
        </main>
      </div>
      <MobileNav items={items} onEndDemo={onEndDemo} />
      <ShortcutSheet open={help} onClose={() => setHelp(false)} />
      <EndDemoDialog open={ending} onClose={() => setEnding(false)} />
    </div>
  );
}
