/**
 * GET /api/me and PATCH /api/workspace (first-run.md §8).
 */
import { Hono } from 'hono';
import { meResponseSchema, workspacePatchResponseSchema, workspacePatchSchema, type Workspace } from '@cloudclipp/shared';
import { withWorkspaceOn } from '../../db/index';
import { hasCampaignTools } from '../../auth/campaign-tools';
import { storageUsedBytes } from '../../media/storage-cap';
import type { WorkspaceRow } from '../../db/types';
import { problems } from '../problem';
import { parseJson, respond } from '../validate';
import type { AppDeps, AppEnv } from '../types';

export function toWorkspaceDto(row: WorkspaceRow): Workspace {
  return {
    id: row.id,
    name: row.name,
    timezone: row.timezone,
    maxLatenessMinutes: row.max_lateness_minutes,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function meRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();

  r.get('/api/me', async (c) => {
    const workspaceId = c.var.workspaceId;
    const row = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) =>
      trx.selectFrom('workspace').selectAll().where('id', '=', workspaceId).executeTakeFirst(),
    );
    if (!row) throw problems.notFound('Workspace');
    const usedBytes = await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => storageUsedBytes(trx, workspaceId));
    return respond(c, meResponseSchema, {
      user: c.var.user,
      workspace: toWorkspaceDto(row),
      role: c.var.role,
      isOwner: c.var.isOwner,
      campaignTools: await hasCampaignTools(deps.dbs.app, c.var.user.id),
      storage: { usedBytes, limitMb: row.storage_limit_mb },
      isGuest: c.var.guest !== null,
      guestEndsAt: c.var.guest?.endsAt.toISOString() ?? null,
    });
  });

  r.patch('/api/workspace', async (c) => {
    const body = await parseJson(c, workspacePatchSchema);
    const workspaceId = c.var.workspaceId;
    // No UPDATE … RETURNING on MariaDB: update, then read the row back in the same transaction.
    // `workspace.id` is this table's workspace condition.
    const row = await withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
      await trx
        .updateTable('workspace')
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.timezone !== undefined ? { timezone: body.timezone } : {}),
          ...(body.maxLatenessMinutes !== undefined ? { max_lateness_minutes: body.maxLatenessMinutes } : {}),
        })
        .where('id', '=', workspaceId)
        .execute();
      return trx.selectFrom('workspace').selectAll().where('id', '=', workspaceId).executeTakeFirst();
    });
    if (!row) throw problems.notFound('Workspace');
    return respond(c, workspacePatchResponseSchema, { workspace: toWorkspaceDto(row) });
  });

  return r;
}
