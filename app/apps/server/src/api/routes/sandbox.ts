/**
 * Sandbox feed for the dev-only "Sandbox feed" page (ui.md §3.8). Mounted only when ENABLE_SANDBOX.
 *
 * GET /api/sandbox/feed?channelId  -> sandboxFeedResponseSchema
 *   Posts the in-process fake platform holds for this workspace's Sandbox channels, newest first,
 *   with per-part request counters (proof of no duplicates).
 *
 * The fake platform itself is mounted at /sandbox-platform/* (no session, no Origin check) by api/app.ts.
 */
import { Hono } from 'hono';
import { sandboxFeedQuerySchema, sandboxFeedResponseSchema, sandboxPlatform, type SandboxPost } from '@cloudclipp/shared';
import { withWorkspaceOn } from '../../db/index';
import { ProblemError } from '../problem';
import type { AppDeps, AppEnv } from '../types';
import { parseQuery, respond } from '../validate';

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
    const byAccount = new Map(channels.map((ch) => [ch.external_id, ch.id]));
    const counters = platform.counters();
    const posts: SandboxPost[] = platform
      .posts({ accounts: [...byAccount.keys()] })
      .reverse()
      .slice(0, 500)
      .flatMap((p) => {
        const channelId = byAccount.get(p.account);
        if (!channelId) return [];
        return [
          {
            id: p.id,
            channelId,
            partKey: p.partKey,
            kind: p.kind,
            parentId: p.parentId,
            text: p.text,
            mediaCount: p.mediaCount,
            permalink: p.permalink,
            createdAt: p.createdAt,
            visibleAt: p.visibleAt,
            requestCount: counters.requestsByPartKey[p.partKey] ?? 0,
            postsForPartKey: counters.postsByPartKey[p.partKey] ?? 0,
          },
        ];
      });
    const keys = new Set(posts.map((p) => p.partKey));
    const duplicatePartKeys = [...keys].filter((k) => (counters.postsByPartKey[k] ?? 0) > 1).length;
    return respond(c, sandboxFeedResponseSchema, { posts, counters: { requestsByEndpoint: counters.requestsByEndpoint, duplicatePartKeys } });
  });

  return r;
}
