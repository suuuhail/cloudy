/**
 * The Media page's list (GET /api/media): every upload a workspace keeps, what it takes in storage
 * with its fixed copies, and whether DELETE /api/media/:id would accept it.
 *
 * `use` follows the rules of deleteAsset() in ./index.ts, which stays the one that decides:
 * - `in_use`: a delivery that is not finished reaches the upload through its piece (piece_asset)
 *   or through one of its parts (part_asset);
 * - `kept`: a piece or part still points at it, but every such delivery is finished;
 * - `unused`: nothing points at it.
 *
 * MariaDB has no row-level security: every statement names the workspace, also on each joined
 * table (test/helpers/workspace-filter.ts reads them all under the test suite).
 */
import { displaySize, MEDIA_LIST_LIMIT, mediaProbeSchema, TERMINAL_STATES, type ListMediaResponse, type MediaListItem, type MediaUse } from '@cloudclipp/shared';
import type { Queryable } from '../db/index';
import { storageUse } from './storage-cap';

function num(v: number | string | bigint | null | undefined): number {
  return v === null || v === undefined ? 0 : Number(v);
}

export async function listWorkspaceMedia(db: Queryable, workspaceId: string, limit: number = MEDIA_LIST_LIMIT): Promise<ListMediaResponse> {
  const finished = [...TERMINAL_STATES];

  const assets = await db
    .selectFrom('asset')
    .select(['id', 'kind', 'mime', 'bytes', 'original_name', 'probe', 'created_at'])
    .where('workspace_id', '=', workspaceId)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(limit + 1)
    .execute();
  const more = assets.length > limit;
  if (more) assets.length = limit;

  const totals = await db
    .selectFrom('asset')
    .select((eb) => [eb.fn.countAll<number | string>().as('n'), eb.fn.sum<number | string | null>('bytes').as('bytes')])
    .where('workspace_id', '=', workspaceId)
    .executeTakeFirst();

  const copies = await db
    .selectFrom('rendition')
    .select((eb) => ['asset_id', eb.fn.countAll<number | string>().as('n'), eb.fn.sum<number | string | null>('bytes').as('bytes')])
    .where('workspace_id', '=', workspaceId)
    .groupBy('asset_id')
    .execute();

  // Posts per upload, and every upload any piece or part points at.
  const viaPieces = await db
    .selectFrom('piece_asset')
    .select((eb) => ['asset_id', eb.fn.count<number | string>('piece_id').distinct().as('posts')])
    .where('workspace_id', '=', workspaceId)
    .groupBy('asset_id')
    .execute();
  const viaParts = await db.selectFrom('part_asset').select('asset_id').distinct().where('workspace_id', '=', workspaceId).execute();

  // Uploads a delivery that is not finished still needs.
  const activeViaPieces = await db
    .selectFrom('piece_asset as pa')
    .innerJoin('delivery as d', (j) => j.onRef('d.workspace_id', '=', 'pa.workspace_id').onRef('d.piece_id', '=', 'pa.piece_id'))
    .select('pa.asset_id')
    .distinct()
    .where('pa.workspace_id', '=', workspaceId)
    .where('d.state', 'not in', finished)
    .execute();
  const activeViaParts = await db
    .selectFrom('part_asset as pt')
    .innerJoin('part as p', (j) => j.onRef('p.workspace_id', '=', 'pt.workspace_id').onRef('p.id', '=', 'pt.part_id'))
    .innerJoin('delivery as d', (j) => j.onRef('d.workspace_id', '=', 'p.workspace_id').onRef('d.id', '=', 'p.delivery_id'))
    .select('pt.asset_id')
    .distinct()
    .where('pt.workspace_id', '=', workspaceId)
    .where('d.state', 'not in', finished)
    .execute();

  const copiesBy = new Map(copies.map((r) => [r.asset_id, { n: num(r.n), bytes: num(r.bytes) }]));
  const postsBy = new Map(viaPieces.map((r) => [r.asset_id, num(r.posts)]));
  const referenced = new Set<string>([...viaPieces.map((r) => r.asset_id), ...viaParts.map((r) => r.asset_id)]);
  const active = new Set<string>([...activeViaPieces.map((r) => r.asset_id), ...activeViaParts.map((r) => r.asset_id)]);

  const items: MediaListItem[] = assets.map((a) => {
    const probe = mediaProbeSchema.safeParse(a.probe);
    const size = probe.success ? displaySize(probe.data) : null;
    const use: MediaUse = active.has(a.id) ? 'in_use' : referenced.has(a.id) ? 'kept' : 'unused';
    const c = copiesBy.get(a.id);
    return {
      id: a.id,
      kind: a.kind,
      mime: a.mime,
      originalName: a.original_name,
      width: size?.width ?? null,
      height: size?.height ?? null,
      durationMs: probe.success && probe.data.kind === 'video' ? Math.round(probe.data.durationSec * 1000) : null,
      bytes: num(a.bytes),
      copies: c?.n ?? 0,
      copiesBytes: c?.bytes ?? 0,
      posts: postsBy.get(a.id) ?? 0,
      use,
      contentUrl: `/api/media/${a.id}/content`,
      createdAt: a.created_at.toISOString(),
    };
  });

  const storage = await storageUse(db, workspaceId);
  return {
    items,
    total: { count: num(totals?.n), bytes: num(totals?.bytes) },
    more,
    storage: { usedBytes: storage.usedBytes, limitMb: storage.limitMb },
  };
}
