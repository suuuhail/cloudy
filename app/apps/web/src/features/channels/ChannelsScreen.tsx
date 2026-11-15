import { getPlatform, isOAuthConnect, PLATFORMS, type Channel } from '@cloudclipp/shared';
import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Activity, Clock, Gauge, Plus, PlugZap, RefreshCw, Trash2 } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useRef, useState } from 'react';
import { Burst } from '../../components/Burst';
import { ChannelAvatar } from '../../components/ChannelAvatar';
import { PlatformIcon } from '../../components/PlatformIcon';
import { Button, Chip, ConfirmDialog, EmptyState, GlassPanel, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { cn } from '../../lib/cn';
import { connectorUi, oauthStartUrl } from '../../lib/connector-ui';
import { riseIn, stagger } from '../../lib/motion';
import { channelsQuery, qk } from '../../lib/queries';
import type { ChannelsSearch } from '../../lib/search';
import { useMe, useTimeZone } from '../../lib/session';
import { HEALTH_LOOK, toneColor } from '../../lib/states';
import { formatCountdown, formatDateTime } from '../../lib/time';
import { useNow } from '../../lib/use-now';
import { ConnectWizard, type WizardStart } from './ConnectWizard';
import { PageHeader } from '../../components/PageHeader';

function settingChips(settings: Record<string, unknown>): string[] {
  return ['profile', 'idempotency'].flatMap((k) => (typeof settings[k] === 'string' ? [`${k}: ${String(settings[k]).replace(/_/g, ' ')}`] : []));
}

/**
 * The token line on a card, from the platform's token policy: long-lived tokens count down with the
 * platform's warning windows; short access tokens that renew themselves are not alarming.
 */
function tokenLine(channel: Channel, now: number): { text: string; tone: 'rose' | 'amber' | null } {
  const platform = getPlatform(channel.connectorId);
  const policy = platform.token;
  if (!channel.tokenExpiresAt) {
    // refresh 'none' with no expiry: no token at all (Sandbox), or a token that never expires (Instagram, spec §3).
    return { text: policy.refresh !== 'none' ? 'renews automatically' : platform.connect === 'none' ? 'no token' : 'does not expire', tone: null };
  }
  const left = (Date.parse(channel.tokenExpiresAt) - now) / 1000;
  if (policy.refresh === 'oauth_refresh') return left > 0 ? { text: 'renews automatically', tone: null } : { text: 'renewing…', tone: null };
  if (left <= 0) return { text: 'expired', tone: 'rose' };
  const warn = [...(policy.warnBeforeExpirySeconds ?? [])].sort((a, b) => a - b);
  const tone = warn[0] !== undefined && left <= warn[0] ? 'rose' : warn.length && left <= (warn[warn.length - 1] ?? 0) ? 'amber' : null;
  return { text: `expires in ${formatCountdown(channel.tokenExpiresAt, now)}`, tone };
}

function ChannelCard({ channel, highlight, onReconnect }: { channel: Channel; highlight: boolean; onReconnect: (c: Channel) => void }) {
  const tz = useTimeZone();
  const now = useNow(60_000);
  const qc = useQueryClient();
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const look = HEALTH_LOOK[channel.health];
  const ui = connectorUi(channel.connectorId);
  const platform = PLATFORMS[channel.connectorId];
  const token = tokenLine(channel, now);

  const check = useMutation({
    mutationFn: () => api.checkChannel({ params: { id: channel.id } }),
    onSuccess: (res) => {
      qc.setQueryData(qk.channels, (old: { items: Channel[] } | undefined) => (old ? { items: old.items.map((c) => (c.id === res.channel.id ? res.channel : c)) } : old));
      toast.success(`${channel.displayName}: ${HEALTH_LOOK[res.probe.health].label}`, res.probe.reason ?? undefined);
    },
    onError: (err) => toast.problem(err, 'Check failed'),
  });
  const remove = useMutation({
    mutationFn: () => api.deleteChannel({ params: { id: channel.id } }),
    onSuccess: () => {
      setConfirm(false);
      void qc.invalidateQueries({ queryKey: qk.channels });
      toast.success('Channel removed', channel.displayName);
    },
    onError: (err) => {
      setConfirm(false);
      toast.problem(err, 'Could not remove the channel');
    },
  });

  const quotaLeft = channel.quota ? Math.max(0, channel.quota.total - channel.quota.used) : null;
  return (
    <motion.li variants={riseIn} layout className="relative">
      <GlassPanel lift className={cn('flex h-full flex-col gap-4', highlight && 'shadow-[0_0_0_2px_var(--cc-accent-from),var(--cc-glass-shadow-lift)]')}>
        {highlight ? <Burst burstKey={1} count={18} spread={110} /> : null}
        <div className="flex items-start gap-3">
          <ChannelAvatar channel={channel} size={44} health={channel.health} decorative={false} />
          <div className="min-w-0 flex-1">
            <p className="truncate text-base font-extrabold text-ink">{channel.displayName}</p>
            <p className="flex items-center gap-1.5 truncate text-xs text-ink-2">
              <PlatformIcon id={channel.connectorId} size={11} tile={false} />
              {platform.name}
              {channel.handle ? <span className="truncate">· @{channel.handle.replace(/^@/, '')}</span> : null}
            </p>
          </div>
          <Chip tone={look.tone}>{look.label}</Chip>
        </div>

        {channel.healthReason ? <p className="rounded-control bg-white/70 p-2.5 text-xs text-ink-2" style={{ borderLeft: `3px solid ${toneColor(look.tone)}` }}>{channel.healthReason}</p> : null}

        <dl className="grid grid-cols-2 gap-2 text-xs">
          <div className="rounded-control bg-white/60 p-2.5">
            <dt className="flex items-center gap-1 font-bold text-muted-strong">
              <Clock size={12} aria-hidden="true" /> Token
            </dt>
            <dd className={cn('cc-tabular mt-0.5 font-mono font-semibold', token.tone === 'rose' ? 'text-tone-rose' : token.tone === 'amber' ? 'text-tone-amber' : 'text-ink')} title={channel.tokenExpiresAt ? `Access token expires ${formatDateTime(channel.tokenExpiresAt, tz)}` : undefined}>
              {token.text}
            </dd>
          </div>
          <div className="rounded-control bg-white/60 p-2.5">
            <dt className="flex items-center gap-1 font-bold text-muted-strong">
              <Gauge size={12} aria-hidden="true" /> Quota
            </dt>
            <dd className="cc-tabular mt-0.5 font-semibold text-ink">
              {quotaLeft !== null && channel.quota ? (
                <>
                  {quotaLeft}/{channel.quota.total} <span className="font-normal text-ink-2">{ui.quotaNoun}</span>
                  <span className="mt-1 block h-1.5 overflow-hidden rounded-full bg-slate-200" aria-hidden="true">
                    <span className="cc-accent-bg block h-full rounded-full" style={{ width: `${channel.quota.total ? (quotaLeft / channel.quota.total) * 100 : 0}%` }} />
                  </span>
                </>
              ) : (
                <span className="font-normal text-ink-2">unknown until checked</span>
              )}
            </dd>
          </div>
        </dl>

        {settingChips(channel.settings).length ? (
          <div className="flex flex-wrap gap-1.5">
            {settingChips(channel.settings).map((t) => (
              <Chip key={t} tone="violet">
                {t}
              </Chip>
            ))}
          </div>
        ) : null}

        <div className="mt-auto flex flex-wrap gap-2">
          {platform.connect !== 'none' ? (
            <Button size="sm" variant={channel.health === 'needs_reconnect' || channel.health === 'revoked' ? 'primary' : 'soft'} icon={<PlugZap size={14} />} onClick={() => onReconnect(channel)}>
              Reconnect
            </Button>
          ) : null}
          <Button size="sm" variant="soft" icon={<Activity size={14} />} loading={check.isPending} onClick={() => check.mutate()}>
            Check now
          </Button>
          <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} onClick={() => setConfirm(true)} className="ml-auto hover:text-tone-rose">
            Remove
          </Button>
        </div>
      </GlassPanel>
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        onConfirm={() => remove.mutate()}
        busy={remove.isPending}
        tone="danger"
        title={`Remove ${channel.displayName}?`}
        body="Its scheduled posts stop. Removal is refused while a post is being published on it. Published history stays."
        confirmLabel="Remove channel"
      />
    </motion.li>
  );
}

/** Text for the error codes the connect callback puts in /channels?error=… (connect.ts). */
const CONNECT_ERROR_TEXT: Readonly<Record<string, string>> = {
  needs_app_credential: 'Add your app for this platform (client ID and secret) in Settings → Platform apps first.',
  not_found: 'That channel no longer exists.',
  invalid_state: 'This sign-in link is invalid, expired or already used. Start again from Channels.',
  state_expired: 'The sign-in took longer than 10 minutes. Start again from Channels.',
  access_denied: 'The sign-in was cancelled.',
  oauth_error: 'The platform could not complete the sign-in. Try again.',
  missing_code: 'The platform did not return an authorization code. Try again.',
  permission_missing: 'The permissions CloudClipp needs were not granted. Reconnect and allow them.',
  auth_revoked: 'The platform refused the sign-in. Reconnect and try again.',
  auth_expired: 'The sign-in expired. Reconnect and try again.',
  rate_limited: 'The platform is rate limiting requests. Try again in a few minutes.',
  quota_exhausted: 'The platform quota is used up for today. Try again after it resets.',
  transient: 'The platform could not be reached. Try again.',
  platform_down: 'The platform is not answering right now. Try again later.',
  connect_failed: 'Connecting the channel failed. Check the server log and try again.',
};

export function connectErrorText(code: string | undefined, opts: { isOwner?: boolean } = {}): string {
  // Only the owner adds platform apps (ADR 0009 §2); anyone else has to ask them.
  if (code === 'needs_app_credential' && opts.isOwner === false) return 'This platform is not set up on this Cloudy yet. Ask the owner to add its app, then connect again.';
  if (code && Object.hasOwn(CONNECT_ERROR_TEXT, code)) return CONNECT_ERROR_TEXT[code] as string;
  const safe = code && /^[a-z0-9_]{1,40}$/.test(code) ? ` (${code})` : '';
  return `Connecting the channel failed${safe}. Try again, or check the server log.`;
}

/** Channels (ui.md §3.6): channel cards plus the connect wizard. */
export function ChannelsScreen({ search }: { search: ChannelsSearch }) {
  const channels = useSuspenseQuery(channelsQuery).data.items;
  const { isOwner } = useMe();
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const [wizard, setWizard] = useState(false);
  const [start, setStart] = useState<WizardStart | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const handled = useRef(false);

  // Return from the OAuth callback: /channels?connected=<id> or ?error=<code>&message=…
  useEffect(() => {
    if (handled.current || (!search.connected && !search.error)) return;
    handled.current = true;
    if (search.connected) {
      setHighlight(search.connected);
      void qc.invalidateQueries({ queryKey: qk.channels });
      toast.success('Channel connected', 'It is ready for launches.');
      window.setTimeout(() => setHighlight(null), 2500);
    } else {
      // Only our own codes are trusted from the URL; free-form text in it is ignored (a crafted link
      // must not show attacker-chosen words inside the app).
      toast.error('Connection failed', connectErrorText(search.error, { isOwner }));
    }
    void navigate({ to: '/channels', search: {}, replace: true });
  }, [search, navigate, toast, qc, isOwner]);

  const reconnect = (c: Channel) => {
    if (isOAuthConnect(PLATFORMS[c.connectorId].connect)) {
      window.location.assign(oauthStartUrl(c.connectorId, c.id));
      return;
    }
    setStart({ connectorId: c.connectorId, reconnectChannelId: c.id });
    setWizard(true);
  };

  return (
    <div className="mx-auto max-w-7xl space-y-5">
      <PageHeader
        eyebrow="Fleet"
        title="Channels"
        actions={
          <>
            <Button variant="ghost" icon={<RefreshCw size={15} />} onClick={() => void qc.invalidateQueries({ queryKey: qk.channels })}>
              Refresh
            </Button>
            <Button
              variant="primary"
              icon={<Plus size={17} />}
              onClick={() => {
                setStart(null);
                setWizard(true);
              }}
            >
              Connect a channel
            </Button>
          </>
        }
      />

      {channels.length === 0 ? (
        <GlassPanel pad="lg">
          <EmptyState
            icon={<PlugZap size={22} strokeWidth={1.75} />}
            title="No channels yet"
            action={
              <Button variant="primary" icon={<Plus size={16} />} onClick={() => setWizard(true)}>
                Connect a channel
              </Button>
            }
          >
            {isOwner
              ? 'Connect Instagram with a token, YouTube with your own Google app, LinkedIn with your own LinkedIn app, or try a Sandbox channel first.'
              : 'Connect your YouTube, Instagram or LinkedIn account. You sign in to your own account; the apps belong to the owner of this Cloudy.'}
          </EmptyState>
        </GlassPanel>
      ) : (
        <motion.ul variants={stagger} initial="hidden" animate="show" className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          <AnimatePresence initial={false}>
            {channels.map((c) => (
              <ChannelCard key={c.id} channel={c} highlight={highlight === c.id} onReconnect={reconnect} />
            ))}
          </AnimatePresence>
        </motion.ul>
      )}

      <ConnectWizard
        open={wizard}
        onClose={() => {
          setWizard(false);
          setStart(null);
        }}
        start={start}
      />
    </div>
  );
}
