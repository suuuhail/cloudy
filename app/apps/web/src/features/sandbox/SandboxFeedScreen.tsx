import type { SandboxPost } from '@cloudclipp/shared';
import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { CornerDownRight, FlaskConical, ImageIcon, MessageSquare } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { Avatar, Chip, EmptyState, GlassPanel, PanelTitle, Select } from '../../components/ui';
import { cn } from '../../lib/cn';
import { isPretendPlatform } from '../../lib/connector-ui';
import { riseIn } from '../../lib/motion';
import { channelsQuery, sandboxFeedQuery } from '../../lib/queries';
import { useTimeZone } from '../../lib/session';
import { dayKey, formatDateTime, formatStamp, formatTime } from '../../lib/time';
import { PageHeader } from '../../components/PageHeader';

/** What Cloudy did to get one post out, as the platform saw it: the proof that it went out once. */
export function postNumbers(post: Pick<SandboxPost, 'postsForPartKey' | 'checkCount' | 'waitCount'>): { label: string; value: number; bad?: boolean }[] {
  const duplicates = Math.max(0, post.postsForPartKey - 1);
  return [
    { label: 'Posts sent', value: post.postsForPartKey },
    // Only when it happened: a platform that is never busy has nothing to say here.
    ...(post.waitCount > 0 ? [{ label: 'Told to wait', value: post.waitCount }] : []),
    { label: 'Checks after a lost reply', value: post.checkCount },
    { label: 'Duplicates', value: duplicates, bad: duplicates > 0 },
  ];
}

const NUMBERS_HELP: readonly { label: string; help: string }[] = [
  { label: 'Posts sent', help: 'Copies of the post the platform holds.' },
  { label: 'Told to wait', help: 'The platform was busy, so Cloudy tried again later.' },
  { label: 'Checks after a lost reply', help: 'The platform’s answer got lost. Cloudy asks what happened instead of sending the post again.' },
  { label: 'Duplicates', help: 'Posts that went out twice. This should always be 0.' },
];

function publishedAt(at: string, tz: string): string {
  return dayKey(at, tz) === dayKey(Date.now(), tz) ? formatTime(at, tz) : formatDateTime(at, tz);
}

function PostCard({ post, channelName, tz }: { post: SandboxPost; channelName: string; tz: string }) {
  const numbers = postNumbers(post);
  return (
    <motion.li variants={riseIn} initial="hidden" animate="show" exit="exit" layout>
      <GlassPanel pad="sm" className={numbers.some((n) => n.bad) ? 'shadow-[0_0_0_2px_var(--cc-tone-rose)]' : ''}>
        <div className="flex gap-3 p-1">
          <Avatar name={channelName} size={40} decorative />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-sm font-bold text-ink">{channelName}</span>
              <span className="text-xs text-ink-2" title={formatStamp(post.createdAt, tz)}>
                Published {publishedAt(post.createdAt, tz)}
              </span>
              {post.kind !== 'root' ? (
                <Chip tone="indigo" icon={post.kind === 'reply' ? <CornerDownRight size={11} /> : <MessageSquare size={11} />}>
                  {post.kind}
                </Chip>
              ) : null}
            </div>
            <p className="mt-1 text-sm break-words whitespace-pre-wrap text-ink">{post.text || <span className="text-muted-strong italic">(no text)</span>}</p>
            {post.mediaCount ? (
              <p className="mt-2 inline-flex items-center gap-1.5 rounded-pill bg-white/80 px-2.5 py-1 text-xs font-semibold text-ink-2">
                <ImageIcon size={13} aria-hidden="true" /> {post.mediaCount} media
              </p>
            ) : null}
            <dl className="mt-2.5 flex flex-wrap gap-1.5">
              {numbers.map((n) => (
                <div key={n.label} className={cn('flex items-baseline gap-1.5 rounded-lg px-2.5 py-1 text-xs', n.bad ? 'bg-tone-rose/10 text-tone-rose' : 'bg-white/75 text-ink-2')}>
                  <dt>{n.label}</dt>
                  <dd className={cn('cc-tabular font-bold', n.bad ? 'text-tone-rose' : 'text-ink')}>{n.value}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      </GlassPanel>
    </motion.li>
  );
}

/** Sandbox feed (ui.md §3.8): posts land here live, with the numbers that prove each went out once. */
export function SandboxFeedScreen({ channelId }: { channelId?: string }) {
  const tz = useTimeZone();
  const navigate = useNavigate();
  const { data } = useSuspenseQuery(sandboxFeedQuery(channelId));
  const channels = useQuery(channelsQuery).data?.items ?? [];
  const sandboxChannels = channels.filter((c) => isPretendPlatform(c.connectorId));
  const nameOf = (id: string) => channels.find((c) => c.id === id)?.displayName ?? 'Sandbox';
  const posts = data.posts.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const dupes = data.counters.duplicatePartKeys;

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <PageHeader
        eyebrow="Pretend platform"
        title="Sandbox feed"
        actions={
          <div className="w-64 max-w-full">
            <Select
              aria-label="Channel"
              value={channelId ?? ''}
              onValueChange={(v) => void navigate({ to: '/sandbox', search: v ? { channelId: v } : {}, replace: true })}
              placeholder="All sandbox channels"
              options={sandboxChannels.map((c) => ({ value: c.id, label: c.displayName }))}
            />
          </div>
        }
      />

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <section aria-labelledby="feed-title">
          <h2 id="feed-title" className="sr-only">
            Posts
          </h2>
          {posts.length === 0 ? (
            <GlassPanel pad="lg">
              <EmptyState icon={<FlaskConical size={22} strokeWidth={1.75} />} title="No posts have landed yet">
                Publish a post to a Sandbox channel and watch it appear here.
              </EmptyState>
            </GlassPanel>
          ) : (
            <ul className="space-y-3" aria-live="polite">
              <AnimatePresence initial={false}>
                {posts.map((p) => (
                  <PostCard key={p.id} post={p} channelName={nameOf(p.channelId)} tz={tz} />
                ))}
              </AnimatePresence>
            </ul>
          )}
        </section>

        <aside className="space-y-4">
          <GlassPanel>
            <PanelTitle>Duplicate check</PanelTitle>
            <p className={dupes ? 'text-3xl font-extrabold text-tone-rose' : 'text-3xl font-extrabold text-tone-emerald'}>{dupes}</p>
            <p className="text-xs text-ink-2">{dupes ? 'posts went out more than once. This should never happen.' : 'posts went out more than once.'}</p>
          </GlassPanel>
          <GlassPanel>
            <PanelTitle>What the numbers mean</PanelTitle>
            <dl className="space-y-2.5">
              {NUMBERS_HELP.map((n) => (
                <div key={n.label}>
                  <dt className="text-xs font-bold text-ink">{n.label}</dt>
                  <dd className="text-xs text-ink-2">{n.help}</dd>
                </div>
              ))}
            </dl>
          </GlassPanel>
        </aside>
      </div>
    </div>
  );
}
