/**
 * Deleting an invited user from the owner's Users page (ADR 0009 §3).
 *
 * Steps, in order. Each is safe to run again when a later one fails, so the owner can simply try
 * again:
 *
 * 1. The user is disabled and every session of theirs ends, so they start nothing new.
 * 2. Every post of their workspace that can be cancelled is cancelled through the engine's own
 *    transition guard (engine/actions.ts), so the publisher will not send it.
 * 3. If a post is still being sent, an attempt's outcome is unknown and being checked, or a post
 *    is in a state the publisher could still move on its own, the delete stops here (409).
 *    Deleting the ledger under the engine could lose the record of a post that went out.
 * 4. The rows of their workspace are deleted, children first. The ledger tables refuse deletes
 *    (attempt, delivery_state_change, event), so this runs on a connection of its own with the
 *    maintenance override switched on, in one transaction, and the connection is closed after.
 *    Every statement names the workspace.
 * 5. Their media goes through the media service, which removes a file from disk only when no
 *    other workspace holds the same file (identical uploads share one file).
 * 6. The workspace and the user row go. With the user go their sign-in rows, membership, status
 *    and reset links (ON DELETE CASCADE).
 *
 * Posts already on the platforms stay there: Cloudy never deletes a published post.
 */
import type { Kysely } from 'kysely';
import { DELIVERY_STATES, RESTING_STATES, TERMINAL_STATES, type DeliveryState } from '@cloudclipp/shared';
import { isDeadlock, isLockTimeout } from '../db/errors';
import { databaseInfoOf } from '../db/pool';
import { withWorkspaceOn } from '../db/index';
import type { DB, TenantTable } from '../db/types';
import { applyDeliveryAction } from '../engine/actions';
import type { EngineCore } from '../engine/core';
import type { Logger } from '../log';
import type { MediaService } from '../media/index';
import { setUserDisabled, workspaceOfUser } from './users';

/** States the publisher never moves on its own: a post left in one of them cannot be sent while the delete runs. */
const STILL_STATES: readonly DeliveryState[] = [...TERMINAL_STATES, ...RESTING_STATES, 'draft', 'awaiting_approval', 'changes_requested'];

/** Every state from which a user may cancel (engine.md §4: any non-terminal state except publishing, with no live part). */
const CANCELLABLE_STATES: readonly DeliveryState[] = DELIVERY_STATES.filter((s) => !(TERMINAL_STATES as readonly string[]).includes(s) && s !== 'publishing');

/**
 * Step 4's order: every child before the rows it points at (several of those keys are RESTRICT).
 * Media (asset, rendition) is left to step 5, and member to step 6. A test holds this list
 * together with those three to TENANT_TABLES, so a new tenant table cannot be forgotten.
 */
export const WORKSPACE_DELETE_ORDER = [
  'attempt',
  'take_back',
  'part_asset',
  'piece_asset',
  'engine_timer',
  'engine_job',
  'queue_job',
  'delivery_state_change',
  'clip_submission',
  'part',
  'delivery',
  'variant',
  'piece_client_ref',
  'piece',
  'notification',
  'event',
  'oauth_state',
  'channel',
  'credential',
  'campaign',
  'api_key',
  'marketplace_session',
] as const satisfies readonly TenantTable[];

/** Tenant tables that steps 5 and 6 handle instead of step 4. */
export const WORKSPACE_DELETE_LATER = ['asset', 'rendition', 'member'] as const satisfies readonly TenantTable[];

export class UserDeleteBlockedError extends Error {
  constructor(readonly reason: 'posts_in_flight') {
    super('a post of this user is being sent or checked');
  }
}

export interface RemoveUserDeps {
  db: Kysely<DB>;
  core: EngineCore;
  media: MediaService;
  log: Logger;
  /** Ends every session of the user (the sign-in library's own call). */
  endSessions(userId: string): Promise<void>;
}

/** Deletes an invited user and everything of theirs. The caller has checked that it is not the owner. */
export async function removeUser(deps: RemoveUserDeps, userId: string): Promise<void> {
  const log = deps.log.child({ component: 'remove-user' });

  // 1. Nothing new from them.
  await setUserDisabled(deps.db, userId, true);
  await deps.endSessions(userId);

  const workspaceId = await workspaceOfUser(deps.db, userId);
  if (workspaceId) {

    // 2. Cancel what can be cancelled, one post at a time, through the transition guard.
    const open = await withWorkspaceOn(deps.db, workspaceId, (trx) =>
      trx.selectFrom('delivery').select('id').where('workspace_id', '=', workspaceId).where('state', 'in', [...CANCELLABLE_STATES]).execute(),
    );
    for (const d of open) {
      try {
        await withWorkspaceOn(deps.db, workspaceId, (trx) => applyDeliveryAction(deps.core, trx, { workspaceId }, d.id, { action: 'cancel' }));
      } catch (err) {
        // A part already live, or the post moved on meanwhile: step 3 decides.
        log.info({ delivery_id: d.id, err }, 'could not cancel a post of a user being deleted');
      }
    }

    // 3. Nothing may be in the publisher's hands.
    const busy = await withWorkspaceOn(deps.db, workspaceId, async (trx) => {
      const moving = await trx.selectFrom('delivery').select('id').where('workspace_id', '=', workspaceId).where('state', 'not in', [...STILL_STATES]).limit(1).execute();
      if (moving.length > 0) return true;
      const attempts = await trx.selectFrom('attempt').select('id').where('workspace_id', '=', workspaceId).where('outcome', 'in', ['dispatching', 'unknown']).limit(1).execute();
      return attempts.length > 0;
    });
    if (busy) throw new UserDeleteBlockedError('posts_in_flight');

    // 4. The workspace's rows, children first, with the ledger's delete guards switched off on a
    //    connection of its own.
    await deleteWorkspaceRows(deps.db, workspaceId);

    // 5. Media, through the media service (files shared with other workspaces stay).
    const assets = await withWorkspaceOn(deps.db, workspaceId, (trx) => trx.selectFrom('asset').select('id').where('workspace_id', '=', workspaceId).execute());
    for (const a of assets) {
      try {
        await deps.media.deleteAsset(workspaceId, a.id);
      } catch (err) {
        // The row goes with the workspace below; at worst a file stays on disk.
        log.warn({ asset_id: a.id, err }, 'could not delete a media file of a user being deleted');
      }
    }

    // 6a. The workspace: its membership, and anything step 5 left (asset_workspace_fk cascades).
    await withWorkspaceOn(deps.db, workspaceId, async (trx) => {
      await trx.deleteFrom('member').where('workspace_id', '=', workspaceId).execute();
      await trx.deleteFrom('workspace').where('id', '=', workspaceId).execute();
    });
  }

  // 6b. The user, with their sessions, accounts, status and reset links.
  await deps.db.deleteFrom('user').where('id', '=', userId).execute();
  log.info({ user_id: userId }, 'user deleted');
}

async function deleteWorkspaceRows(db: Kysely<DB>, workspaceId: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const conn = await databaseInfoOf(db).openDedicated({ applicationName: 'cloudy-remove-user' });
    try {
      await conn.run("SET @cloudy_maintenance = 'on'");
      await conn.run('START TRANSACTION');
      for (const table of WORKSPACE_DELETE_ORDER) {
        await conn.run(`DELETE FROM \`${table}\` WHERE workspace_id = ?`, [workspaceId]);
      }
      await conn.run('COMMIT');
      return;
    } catch (err) {
      await conn.run('ROLLBACK').catch(() => undefined);
      if (attempt < 3 && (isDeadlock(err) || isLockTimeout(err))) continue;
      throw err;
    } finally {
      await conn.close();
    }
  }
}
