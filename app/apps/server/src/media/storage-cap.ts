/**
 * The storage cap per workspace (ADR 0009 §3): how much media a user may keep in Cloudy.
 *
 * `workspace.storage_limit_mb` is NULL for the owner (no cap) and set for each invited user when
 * their workspace is made (USER_STORAGE_LIMIT_MB, 5 GB unless changed); the owner can change it
 * on the Users page. What counts is every upload and every fixed copy the workspace keeps
 * (asset and rendition bytes), whether or not another workspace happens to hold the same file.
 *
 * The cap is checked before an upload is read and limits how much of it may be read. Two uploads
 * at the same moment can together go a little over it; the next upload is then refused.
 */
import type { Queryable } from '../db/index';

export const BYTES_PER_MB = 1024 * 1024;

/** Media bytes a workspace keeps: uploads plus their fixed copies. A freed upload (ADR 0018) counts 0. */
export async function storageUsedBytes(db: Queryable, workspaceId: string): Promise<number> {
  const assets = await db
    .selectFrom('asset')
    .select((eb) => eb.fn.sum<number | string | null>('bytes').as('n'))
    .where('workspace_id', '=', workspaceId)
    .where('freed_at', 'is', null)
    .executeTakeFirst();
  const renditions = await db
    .selectFrom('rendition as r')
    .innerJoin('asset as a', (j) => j.onRef('a.workspace_id', '=', 'r.workspace_id').onRef('a.id', '=', 'r.asset_id'))
    .select((eb) => eb.fn.sum<number | string | null>('r.bytes').as('n'))
    .where('r.workspace_id', '=', workspaceId)
    .where('a.workspace_id', '=', workspaceId)
    .where('a.freed_at', 'is', null)
    .executeTakeFirst();
  return Number(assets?.n ?? 0) + Number(renditions?.n ?? 0);
}

/** The workspace's cap in MB; null: no cap. */
export async function storageLimitMb(db: Queryable, workspaceId: string): Promise<number | null> {
  const row = await db.selectFrom('workspace').select('storage_limit_mb').where('id', '=', workspaceId).executeTakeFirst();
  return row?.storage_limit_mb ?? null;
}

export interface StorageUse {
  usedBytes: number;
  limitMb: number | null;
  /** Bytes that still fit; null: no cap. Never below 0. */
  roomBytes: number | null;
}

export async function storageUse(db: Queryable, workspaceId: string): Promise<StorageUse> {
  const [usedBytes, limitMb] = await Promise.all([storageUsedBytes(db, workspaceId), storageLimitMb(db, workspaceId)]);
  return { usedBytes, limitMb, roomBytes: limitMb === null ? null : Math.max(0, limitMb * BYTES_PER_MB - usedBytes) };
}

/** "1.2 GB of 5 GB" for messages. */
export function describeStorage(use: Pick<StorageUse, 'usedBytes' | 'limitMb'>): string {
  const fmt = (bytes: number): string => (bytes >= 1024 * BYTES_PER_MB ? `${(bytes / (1024 * BYTES_PER_MB)).toFixed(1)} GB` : `${Math.ceil(bytes / BYTES_PER_MB)} MB`);
  return use.limitMb === null ? fmt(use.usedBytes) : `${fmt(use.usedBytes)} of ${fmt(use.limitMb * BYTES_PER_MB)}`;
}
