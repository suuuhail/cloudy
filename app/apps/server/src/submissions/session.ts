/**
 * The user's Content Rewards session (ADR 0013 §7): the site's cookies and stored data, made on
 * the PC by `cloudy-push cr-session` from the user's own sign-in. Never a password.
 *
 * - Sealed by the vault, like a channel's tokens, bound to its workspace and site (aad), and
 *   opened only inside the submit job. No endpoint ever returns it; only its dates are shown.
 * - After every run the session the site renewed is sealed again, so a sign-in lasts as long as
 *   the site allows. When a run finds the site signed it out, it is marked, and the bell says so.
 *
 * Every statement names its workspace, except the one marked reminder scan.
 */
import { marketplaceSessionViewSchema, sessionStateSchema, type MarketplaceSessionView, type SessionState } from '@cloudclipp/shared';
import type { Kysely } from 'kysely';
import { acrossWorkspaces, type Queryable, type Trx } from '../db/index';
import type { DB, MarketplaceSessionRow } from '../db/types';
import { emitEvent } from '../events/index';
import { fromCredentialColumns, toCredentialColumns, type Vault } from '../vault/index';
import { SITE_HOST, sessionEndsAt } from './content-rewards/site';
import { SESSION_REMINDER_MS } from './rules';

export const SESSION_SITE = SITE_HOST;

/** Binds a sealed session to its workspace and site: a copy in another row does not open. */
export function sessionAad(workspaceId: string): string {
  return `marketplace-session:${workspaceId}:${SESSION_SITE}`;
}

export function sessionView(row: Pick<MarketplaceSessionRow, 'saved_at' | 'ends_at' | 'last_used_at' | 'signed_out_at'>): MarketplaceSessionView {
  return marketplaceSessionViewSchema.parse({
    site: SESSION_SITE,
    savedAt: row.saved_at.toISOString(),
    endsAt: row.ends_at ? row.ends_at.toISOString() : null,
    lastUsedAt: row.last_used_at ? row.last_used_at.toISOString() : null,
    signedOutAt: row.signed_out_at ? row.signed_out_at.toISOString() : null,
  });
}

const VIEW_COLUMNS = ['id', 'saved_at', 'ends_at', 'last_used_at', 'signed_out_at'] as const;

/** The workspace's session, by its dates; null when none was sent. */
export async function getSessionView(trx: Queryable, workspaceId: string): Promise<MarketplaceSessionView | null> {
  const row = await trx.selectFrom('marketplace_session').select(VIEW_COLUMNS).where('workspace_id', '=', workspaceId).where('site', '=', SESSION_SITE).executeTakeFirst();
  return row ? sessionView(row) : null;
}

/** Saves a session the user sent (a fresh sign-in): replaces any earlier one and clears the signed-out mark. */
export async function saveSession(trx: Trx, vault: Vault, workspaceId: string, state: SessionState, now: Date): Promise<MarketplaceSessionView> {
  const sealed = toCredentialColumns(vault.sealJson(state, { aad: sessionAad(workspaceId) }));
  const endsAt = sessionEndsAt(state.cookies);
  const existing = await trx.selectFrom('marketplace_session').select('id').where('workspace_id', '=', workspaceId).where('site', '=', SESSION_SITE).forUpdate().executeTakeFirst();
  if (existing) {
    await trx
      .updateTable('marketplace_session')
      .set({ ...sealed, ends_at: endsAt, saved_at: now, signed_out_at: null, reminded_at: null })
      .where('workspace_id', '=', workspaceId)
      .where('id', '=', existing.id)
      .execute();
  } else {
    await trx
      .insertInto('marketplace_session')
      .values({ workspace_id: workspaceId, site: SESSION_SITE, ...sealed, ends_at: endsAt, saved_at: now })
      .execute();
  }
  const view = await getSessionView(trx, workspaceId);
  if (!view) throw new Error('the session vanished inside its own transaction');
  return view;
}

/** Keeps the session the site renewed during a run (the sign-in time stays). */
export async function storeRenewedSession(trx: Trx, vault: Vault, workspaceId: string, state: SessionState, now: Date): Promise<void> {
  const sealed = toCredentialColumns(vault.sealJson(state, { aad: sessionAad(workspaceId) }));
  await trx
    .updateTable('marketplace_session')
    .set({ ...sealed, ends_at: sessionEndsAt(state.cookies), last_used_at: now })
    .where('workspace_id', '=', workspaceId)
    .where('site', '=', SESSION_SITE)
    .where('signed_out_at', 'is', null)
    .execute();
}

export interface OpenedSession {
  id: string;
  state: SessionState;
  signedOut: boolean;
}

/** Opens the workspace's session for a run; null when none was sent. Throws when it cannot be read (wrong key). */
export async function openSession(trx: Queryable, vault: Vault, workspaceId: string): Promise<OpenedSession | null> {
  const row = await trx
    .selectFrom('marketplace_session')
    .select(['id', 'ciphertext', 'nonce', 'wrapped_dek', 'dek_nonce', 'key_id', 'signed_out_at'])
    .where('workspace_id', '=', workspaceId)
    .where('site', '=', SESSION_SITE)
    .executeTakeFirst();
  if (!row) return null;
  const state = sessionStateSchema.parse(vault.openJson(fromCredentialColumns(row), { aad: sessionAad(workspaceId) }));
  return { id: row.id, state, signedOut: row.signed_out_at !== null };
}

/** Marks the session signed out by the site, and writes the bell's "sign in again" once. */
export async function markSignedOut(trx: Trx, workspaceId: string, now: Date): Promise<void> {
  const row = await trx.selectFrom('marketplace_session').select(['id', 'signed_out_at']).where('workspace_id', '=', workspaceId).where('site', '=', SESSION_SITE).forUpdate().executeTakeFirst();
  if (!row || row.signed_out_at) return;
  await trx.updateTable('marketplace_session').set({ signed_out_at: now }).where('workspace_id', '=', workspaceId).where('id', '=', row.id).execute();
  await emitEvent(trx, { type: 'submission.signed_out', subjectKind: 'workspace', subjectId: workspaceId, workspaceId, payload: { site: SESSION_SITE } });
}

/** Removes the session (Settings or the Submissions page). */
export async function deleteSession(trx: Trx, workspaceId: string): Promise<boolean> {
  const res = await trx.deleteFrom('marketplace_session').where('workspace_id', '=', workspaceId).where('site', '=', SESSION_SITE).executeTakeFirst();
  return Number(res.numDeletedRows) > 0;
}

/**
 * Writes the "your sign-in ends on <date>" reminder, once per session, 3 days before its end.
 * Runs from the submit job for every workspace.
 */
export async function remindSessionsEnding(db: Kysely<DB>, now: Date): Promise<number> {
  const soon = new Date(now.getTime() + SESSION_REMINDER_MS);
  const rows = await acrossWorkspaces({ reason: 'submissions: finds the Content Rewards sign-ins that end within three days, in every workspace', tables: ['marketplace_session'] }, () =>
    db
      .selectFrom('marketplace_session')
      .select(['workspace_id', 'id'])
      .where('reminded_at', 'is', null)
      .where('signed_out_at', 'is', null)
      .where('ends_at', 'is not', null)
      .where('ends_at', '<=', soon)
      .execute(),
  );
  let written = 0;
  for (const r of rows) {
    await db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('marketplace_session')
        .select(['id', 'ends_at', 'reminded_at'])
        .where('workspace_id', '=', r.workspace_id)
        .where('id', '=', r.id)
        .forUpdate()
        .executeTakeFirst();
      if (!row || row.reminded_at || !row.ends_at) return;
      await trx.updateTable('marketplace_session').set({ reminded_at: now }).where('workspace_id', '=', r.workspace_id).where('id', '=', r.id).execute();
      await emitEvent(trx, {
        type: 'submission.session_ending',
        subjectKind: 'workspace',
        subjectId: r.workspace_id,
        workspaceId: r.workspace_id,
        payload: { site: SESSION_SITE, endsAt: row.ends_at.toISOString() },
      });
      written++;
    });
  }
  return written;
}
