/**
 * Sandbox feed for the "Sandbox feed" page (ui.md §3.8). Mounted only when ENABLE_SANDBOX.
 *
 * GET /api/sandbox/feed?channelId  -> sandboxFeedResponseSchema
 *   Posts the Sandbox holds for this workspace's Sandbox channels, newest first (at most 500), each
 *   with what Cloudy asked the platform about it: the proof that nothing went out twice.
 *
 * The platform's posts are in the database (connectors/sandbox/db-store.ts), so this shows what the
 * cron publisher sent as well.
 */
import { Hono } from 'hono';
import { sandboxFeedQuerySchema, sandboxFeedResponseSchema, sandboxPlatform, type SandboxPost } from '@cloudclipp/shared';
import { withWorkspaceOn } from '../../db/index';
import { ProblemError } from '../problem';
import type { AppDeps, AppEnv } from '../types';
import { parseQuery, respond } from '../validate';

const FEED_MAX = 500;

export function sandboxRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();

  r.get('/api/sandbox/feed', async (c) => {
    const q = parseQuery(c, sandboxFeedQuerySchema);
    const platform = deps.sandbox;
    if (!platform) throw new ProblemError(404, 'Not found', { detail: 'The Sandbox platform is not running.', code: 'sandbox_disabled' });
    const workspaceId = c.var.workspaceId;
    const channels = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => {
      let query = trx.selectFrom('channel').select(['id', 'external_id']).where('workspace_id', '=', workspaceId).where('connector_id', '=', sandboxPlatform.id);
      if (q.channelId) query = query.where('id', '=', q.channelId);
      return query.execute();
    });
    const held = await platform.feed({ workspaceId, channels: channels.map((ch) => ({ id: ch.id, account: ch.external_id })), limit: FEED_MAX });
    const posts: SandboxPost[] = held.map(({ requests, checks, waits, postsForPart, ...post }) => ({
      ...post,
      requestCount: requests,
      checkCount: checks,
      waitCount: waits,
      postsForPartKey: postsForPart,
    }));
    const duplicatePartKeys = new Set(posts.filter((p) => p.postsForPartKey > 1).map((p) => p.partKey)).size;
    return respond(c, sandboxFeedResponseSchema, { posts, counters: { duplicatePartKeys } });
  });

  return r;
}
