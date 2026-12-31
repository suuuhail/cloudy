/**
 * The owner's Users page (ADR 0009 §3). **The owner only**: for anyone else these routes do not
 * exist (404, as for an unknown endpoint).
 *
 * GET    /api/users                    -> listUsersResponseSchema (every user, and the open invites)
 * POST   /api/invites                  body createInviteBodySchema -> 201 createInviteResponseSchema (the link is shown once)
 * DELETE /api/invites/:id              -> 204; 404 when the invite is not open
 * POST   /api/users/:id/disable        -> 204; the user's sessions end at once
 * POST   /api/users/:id/enable         -> 204
 * PUT    /api/users/:id/storage-limit  body userStorageLimitBodySchema -> 204
 * POST   /api/users/:id/reset-link     -> 201 resetLinkResponseSchema (the link is shown once)
 * PUT    /api/users/:id/campaign-tools body userCampaignToolsBodySchema -> 204 (ADR 0012: the Campaigns section)
 * DELETE /api/users/:id                -> 204; 409 while one of the user's posts is being sent or checked
 *
 * The owner's own account cannot be disabled, deleted or capped here (409). A guest of the demo is
 * not a user of this page: not listed, and 404 for every action (ADR 0023). Nothing here shows
 * another user's posts, channels or media: only counts and sizes.
 */
import { Hono, type Context } from 'hono';
import {
  createInviteBodySchema,
  createInviteResponseSchema,
  listUsersResponseSchema,
  resetLinkResponseSchema,
  userCampaignToolsBodySchema,
  userStorageLimitBodySchema,
  type Invite,
} from '@cloudclipp/shared';
import { createInvite, createResetLink, installOwnerId, listOpenInvites, listUsers, revokeInvite, setUserDisabled, workspaceOfUser } from '../../auth/users';
import { setCampaignTools } from '../../auth/campaign-tools';
import { removeUser, UserDeleteBlockedError } from '../../auth/remove-user';
import { isUuid, withWorkspaceOn } from '../../db/index';
import type { InviteRow } from '../../db/types';
import { serviceCore } from '../../engine/service';
import { requireOwner } from '../middleware';
import { problems } from '../problem';
import { parseJson, respond } from '../validate';
import type { AppDeps, AppEnv } from '../types';

function inviteDto(row: InviteRow): Invite {
  return { id: row.id, note: row.note, createdAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString() };
}

/** Better Auth user ids: letters, digits, `-` and `_`, at most 36 characters. */
function userIdParam(c: Context<AppEnv>): string {
  const id = c.req.param('id') ?? '';
  if (!/^[A-Za-z0-9_-]{1,36}$/.test(id)) throw problems.notFound('User');
  return id;
}

export function userRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();
  const core = serviceCore(deps);
  const endSessions = async (userId: string): Promise<void> => {
    await deps.dbs.app.deleteFrom('session').where('userId', '=', userId).execute();
  };

  /** The user the owner acts on: 404 when there is none; 409 when it is the owner and `notOwner` is asked. */
  async function target(c: Context<AppEnv>, opts: { notOwner?: string } = {}): Promise<string> {
    const id = userIdParam(c);
    const user = await deps.dbs.app.selectFrom('user').select('id').where('id', '=', id).where('isAnonymous', '=', false).executeTakeFirst();
    if (!user) throw problems.notFound('User');
    if (opts.notOwner && id === (await installOwnerId(deps.dbs.app))) throw problems.conflict(opts.notOwner, { code: 'owner_account' });
    return id;
  }

  r.get('/api/users', async (c) => {
    requireOwner(c);
    const [users, invites] = await Promise.all([listUsers(deps.dbs.app), listOpenInvites(deps.dbs.app)]);
    return respond(c, listUsersResponseSchema, {
      users: users.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        isOwner: u.isOwner,
        disabled: u.disabled,
        joinedAt: u.joinedAt.toISOString(),
        lastSignedInAt: u.lastSignedInAt ? u.lastSignedInAt.toISOString() : null,
        channels: u.channels,
        storageUsedBytes: u.storageUsedBytes,
        storageLimitMb: u.storageLimitMb,
        campaignTools: u.campaignTools,
      })),
      invites: invites.map(inviteDto),
      defaultStorageLimitMb: deps.config.USER_STORAGE_LIMIT_MB,
    });
  });

  r.post('/api/invites', async (c) => {
    requireOwner(c);
    const body = await parseJson(c, createInviteBodySchema);
    const note = body.note && body.note.length > 0 ? body.note : null;
    const made = await createInvite(deps.dbs.app, { createdBy: c.var.user.id, note, appUrl: deps.config.APP_URL });
    c.var.log.info({ invite_id: made.row.id }, 'invite created');
    return respond(c, createInviteResponseSchema, { invite: inviteDto(made.row), link: made.link }, 201);
  });

  r.delete('/api/invites/:id', async (c) => {
    requireOwner(c);
    const id = c.req.param('id');
    if (!isUuid(id) || !(await revokeInvite(deps.dbs.app, id))) throw problems.notFound('Invite');
    c.var.log.info({ invite_id: id }, 'invite revoked');
    return c.body(null, 204);
  });

  r.post('/api/users/:id/disable', async (c) => {
    requireOwner(c);
    const id = await target(c, { notOwner: 'Your own account cannot be disabled.' });
    await setUserDisabled(deps.dbs.app, id, true);
    await endSessions(id);
    c.var.log.info({ user_id: id }, 'user disabled');
    return c.body(null, 204);
  });

  r.post('/api/users/:id/enable', async (c) => {
    requireOwner(c);
    const id = await target(c);
    await setUserDisabled(deps.dbs.app, id, false);
    c.var.log.info({ user_id: id }, 'user enabled');
    return c.body(null, 204);
  });

  r.put('/api/users/:id/storage-limit', async (c) => {
    requireOwner(c);
    const id = await target(c, { notOwner: 'Your own account has no storage limit.' });
    const body = await parseJson(c, userStorageLimitBodySchema);
    const workspaceId = await workspaceOfUser(deps.dbs.app, id);
    if (!workspaceId) throw problems.notFound('User');
    await withWorkspaceOn(deps.dbs.app, workspaceId, (trx) => trx.updateTable('workspace').set({ storage_limit_mb: body.limitMb }).where('id', '=', workspaceId).execute());
    c.var.log.info({ user_id: id, storage_limit_mb: body.limitMb }, 'storage limit set');
    return c.body(null, 204);
  });

  r.put('/api/users/:id/campaign-tools', async (c) => {
    requireOwner(c);
    const id = await target(c, { notOwner: 'You always have campaign tools.' });
    const body = await parseJson(c, userCampaignToolsBodySchema);
    await setCampaignTools(deps.dbs.app, id, body.on);
    c.var.log.info({ user_id: id, on: body.on }, 'campaign tools set');
    return c.body(null, 204);
  });

  r.post('/api/users/:id/reset-link', async (c) => {
    requireOwner(c);
    const id = await target(c);
    const made = await createResetLink(deps.dbs.app, { userId: id, createdBy: c.var.user.id, appUrl: deps.config.APP_URL });
    c.var.log.info({ user_id: id }, 'password reset link created');
    return respond(c, resetLinkResponseSchema, { link: made.link, expiresAt: made.expiresAt.toISOString() }, 201);
  });

  r.delete('/api/users/:id', async (c) => {
    requireOwner(c);
    const id = await target(c, { notOwner: 'Your own account cannot be deleted.' });
    try {
      await removeUser({ db: deps.dbs.app, core, media: deps.media, log: c.var.log, endSessions }, id);
    } catch (err) {
      if (err instanceof UserDeleteBlockedError) {
        throw problems.conflict('One of this user’s posts is being sent, or its result is still being checked. The user is disabled and their other posts are cancelled. Try again in a few minutes.', {
          code: 'posts_in_flight',
        });
      }
      throw err;
    }
    return c.body(null, 204);
  });

  return r;
}
