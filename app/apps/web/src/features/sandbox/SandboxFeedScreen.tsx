import { PLATFORMS, type SandboxPost } from '@cloudclipp/shared';
import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { CornerDownRight, FlaskConical, ImageIcon, MessageSquare, ShieldCheck, ShieldX } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { Avatar, Chip, EmptyState, GlassPanel, PanelTitle, Select } from '../../components/ui';
import { riseIn } from '../../lib/motion';
import { channelsQuery, sandboxFeedQuery } from '../../lib/queries';
import { useTimeZone } from '../../lib/session';
import { formatStamp, relative } from '../../lib/time';
import { PageHeader } from '../../components/PageHeader';

function PostCard({ post, channelName, tz }: { post: SandboxPost; channelName: string; tz: string }) {
  const dup = post.postsForPartKey > 1;
  return (
    <motion.li variants={riseIn} initial="hidden" animate="show" exit="exit" layout>
      <GlassPanel pad="sm" className={dup ? 'shadow-[0_0_0_2px_var(--cc-tone-rose)]' : ''}>
        <div className="flex gap-3 p-1">
          <Avatar name={channelName} size={40} decorative />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-sm font-bold text-ink">{channelName}</span>
              <span className="font-mono text-[11px] text-muted-strong" title={formatStamp(post.createdAt, tz)}>
                {relative(post.createdAt)}
              </span>
              {post.kind !== 'root' ? (
                <Chip tone="indigo" icon={post.kind === 'reply' ? <CornerDownRight size={11} /> : <MessageSquare size={11} />}>
                  {post.kind}
                </Chip>
              ) : null}
            </div>
            <p className="mt-1 text-sm whitespace-pre-wrap text-ink">{post.text || <span className="text-muted-strong italic">(no text)</span>}</p>
            {post.mediaCount ? (
              <p className="mt-2 inline-flex items-center gap-1.5 rounded-pill bg-white/80 px-2.5 py-1 text-xs font-semibold text-ink-2">
                <ImageIcon size={13} aria-hidden="true" /> {post.mediaCount} media
              </p>
            ) : null}
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
              <Chip tone={dup ? 'rose' : 'emerald'} icon={dup ? <ShieldX size={11} /> : <ShieldCheck size={11} />}>
                {post.postsForPartKey} post · {post.requestCount} request{post.requestCount === 1 ? '' : 's'}
              </Chip>
              <span className="truncate font-mono text-[11px] text-muted-strong" title={post.partKey}>
                {post.partKey}
              </span>
            </div>
          </div>
        </div>
      </GlassPanel>
    </motion.li>
  );
}

/** Sandbox feed (ui.md §3.8): posts land here live, with request counters proving no duplicates. */
export function SandboxFeedScreen({ channelId }: { channelId?: string }) {
  const tz = useTimeZone();
  const navigate = useNavigate();
  const { data } = useSuspenseQuery(sandboxFeedQuery(channelId));
  const channels = useQuery(channelsQuery).data?.items ?? [];
  // Channels of connectors without auth are the in-process fake platform's.
  const sandboxChannels = channels.filter((c) => PLATFORMS[c.connectorId].connect === 'none');
  const nameOf = (id: string) => channels.find((c) => c.id === id)?.displayName ?? 'Sandbox';
  const posts = data.posts.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const dupes = data.counters.duplicatePartKeys;
  const endpoints = Object.entries(data.counters.requestsByEndpoint).sort((a, b) => b[1] - a[1]);

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <PageHeader
        eyebrow="Dev only"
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
                Schedule a post to a Sandbox channel and watch it appear here, live.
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
            <p className="text-xs text-ink-2">{dupes ? 'part keys with more than one post: this should never happen' : 'part keys with more than one post. At most once holds.'}</p>
          </GlassPanel>
          <GlassPanel>
            <PanelTitle>Requests by endpoint</PanelTitle>
            {endpoints.length === 0 ? (
              <p className="text-xs text-ink-2">No requests yet.</p>
            ) : (
              <dl className="space-y-1.5">
                {endpoints.map(([k, v]) => (
                  <div key={k} className="flex items-center justify-between gap-2 rounded-lg bg-white/65 px-2.5 py-1.5">
                    <dt className="truncate font-mono text-[11px] text-ink-2">{k}</dt>
                    <dd className="cc-tabular font-mono text-xs font-bold text-ink">{v}</dd>
                  </div>
                ))}
              </dl>
            )}
          </GlassPanel>
        </aside>
      </div>
    </div>
  );
}
