/**
 * The Sandbox over MariaDB (ADR 0023 §7): what the real programs run. Each program has its own copy
 * of the platform's app (./platform.ts); the posts and counts are rows (`sandbox_post`,
 * `sandbox_part`), so the website shows what the cron publisher sent.
 *
 *   const sandbox = createDatabaseSandbox({ db: dbs.worker, log });
 *   const http = new HttpClient({ log, local: sandboxAddress(sandbox) });
 *
 * The connector names the workspace and the channel in its headers, and every statement here
 * carries both. These tables are the pretend platform's memory, not Cloudy's record of a post: the
 * engine never reads them, it asks the platform, as it asks a real one.
 *
 * One post per key is the database's job (`sandbox_post_request_key_uq`), and a container is
 * published by one UPDATE that finds it unpublished. So two programs, or two requests at once, can
 * never make two posts from one key or one container.
 */
import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type Selectable } from 'kysely';
import { isDuplicateKey } from '../../db/errors';
import { retryOnDeadlock, type DB } from '../../db/index';
import type { SandboxPartTable, SandboxPostTable } from '../../db/types';
import type { Logger } from '../../log';
import {
  sandboxApp,
  sandboxFingerprint,
  sandboxPermalink,
  type Sandbox,
  type SandboxContainerRecord,
  type SandboxKey,
  type SandboxPlatformOptions,
  type SandboxPostRecord,
  type SandboxScope,
  type SandboxStore,
} from './platform';

type PostRow = Selectable<SandboxPostTable>;
type Counter = 'requests' | 'checks' | 'waits' | 'faults_used';

const storedKey = (key: SandboxKey): string => `${key.kind === 'record' ? 'rec' : 'key'}:${key.value}`;

function postOf(row: PostRow, account: string): SandboxPostRecord {
  const at = row.published_at ?? row.created_at;
  return {
    id: row.id,
    account,
    partKey: row.part_key,
    postKey: row.post_key,
    kind: row.kind,
    parentId: row.parent_id,
    text: row.body,
    mediaCount: row.media_count,
    permalink: sandboxPermalink(row.id),
    createdAt: at.toISOString(),
    visibleAt: (row.visible_at ?? at).toISOString(),
    publishAt: row.publish_at?.toISOString() ?? null,
    fingerprint: sandboxFingerprint(row.body, row.media_count, row.parent_id),
    removed: row.removed_at !== null,
  };
}

function containerOf(row: PostRow, account: string): SandboxContainerRecord {
  return {
    id: row.id,
    account,
    partKey: row.part_key,
    postKey: row.post_key,
    kind: row.kind,
    parentId: row.parent_id,
    text: row.body,
    mediaCount: row.media_count,
    expiresAt: (row.expires_at ?? row.created_at).toISOString(),
    // A published container is the post itself: one row, one id.
    postId: row.published_at === null ? null : row.id,
  };
}

export function databaseSandboxStore(db: Kysely<DB>): SandboxStore {
  /** The channel's rows, and nobody else's: every read starts from here. */
  const rowsOf = (s: SandboxScope) => db.selectFrom('sandbox_post').selectAll().where('workspace_id', '=', s.workspaceId).where('channel_id', '=', s.channelId);
  const partOf = (s: SandboxScope, partKey: string) => sql<boolean>`workspace_id = ${s.workspaceId} and channel_id = ${s.channelId} and part_key = ${partKey}`;

  /** Adds one to a counter of the part's row, making the row the first time. Returns the new number. */
  const count = (s: SandboxScope, partKey: string, postKey: string | null, column: Counter): Promise<number> =>
    retryOnDeadlock(db, async (trx) => {
      const add = async (): Promise<boolean> => {
        const r = await trx
          .updateTable('sandbox_part')
          .set((eb) => ({ [column]: eb(column, '+', 1), post_key: sql`coalesce(post_key, ${postKey})` }) as never)
          .where(partOf(s, partKey))
          .executeTakeFirst();
        return Number(r.numUpdatedRows) > 0;
      };
      if (!(await add())) {
        try {
          await trx
            .insertInto('sandbox_part')
            .values({ workspace_id: s.workspaceId, channel_id: s.channelId, part_key: partKey, post_key: postKey, [column]: 1 })
            .execute();
        } catch (err) {
          // Another request made the row meanwhile.
          if (!isDuplicateKey(err) || !(await add())) throw err;
        }
      }
      const row = await trx.selectFrom('sandbox_part').select(['requests', 'checks', 'waits', 'faults_used']).where(partOf(s, partKey)).executeTakeFirstOrThrow();
      return row[column];
    });

  const postByKey = async (s: SandboxScope, key: SandboxKey): Promise<SandboxPostRecord | null> => {
    const row = await rowsOf(s).where('request_key', '=', storedKey(key)).executeTakeFirst();
    return row ? postOf(row, s.account ?? '') : null;
  };
  const postById = async (s: SandboxScope, id: string): Promise<SandboxPostRecord | null> => {
    const row = await rowsOf(s).where('id', '=', id).where('published_at', 'is not', null).executeTakeFirst();
    return row ? postOf(row, s.account ?? '') : null;
  };

  return {
    countRequest: (s, partKey, postKey) => count(s, partKey, postKey, 'requests'),
    async countCheck(s, partKey, postKey) {
      await count(s, partKey, postKey, 'checks');
    },
    async countWait(s, partKey, postKey) {
      await count(s, partKey, postKey, 'waits');
    },
    async takeFault(s, partKey, postKey, available) {
      // The list belongs to the whole post: its parts use it up together, one request at a time.
      const row = await db
        .selectFrom('sandbox_part')
        .select((eb) => eb.fn.sum<number | null>('faults_used').as('used'))
        .where('workspace_id', '=', s.workspaceId)
        .where('channel_id', '=', s.channelId)
        .where('post_key', '=', postKey)
        .executeTakeFirst();
      const used = Number(row?.used ?? 0);
      if (used >= available) return null;
      await count(s, partKey, postKey, 'faults_used');
      return used;
    },
    postByKey,
    async forgetKey(s, key) {
      await db.updateTable('sandbox_post').set({ request_key: null }).where('workspace_id', '=', s.workspaceId).where('channel_id', '=', s.channelId).where('request_key', '=', storedKey(key)).execute();
    },
    async createPost(s, input) {
      const id = randomUUID();
      try {
        await db
          .insertInto('sandbox_post')
          .values({
            id,
            workspace_id: s.workspaceId,
            channel_id: s.channelId,
            request_key: input.key ? storedKey(input.key) : null,
            part_key: input.partKey,
            post_key: input.postKey,
            kind: input.kind,
            parent_id: input.parentId,
            body: input.text,
            media_count: input.mediaCount,
            publish_at: input.publishAt,
            visible_at: input.visibleAt,
            published_at: input.at,
          })
          .execute();
      } catch (err) {
        const holder = input.key && isDuplicateKey(err) ? await postByKey(s, input.key) : null;
        if (!holder) throw err;
        return { post: holder, created: false };
      }
      const post = await postById(s, id);
      if (!post) throw new Error('the post is gone right after it was saved');
      return { post, created: true };
    },
    postById,
    async removePost(s, id, at) {
      const r = await db
        .updateTable('sandbox_post')
        .set({ removed_at: at })
        .where('workspace_id', '=', s.workspaceId)
        .where('channel_id', '=', s.channelId)
        .where('id', '=', id)
        .where('published_at', 'is not', null)
        .where('removed_at', 'is', null)
        .executeTakeFirst();
      return Number(r.numUpdatedRows) > 0;
    },
    async recentPosts(s, q) {
      const rows = await rowsOf(s)
        .where('published_at', '>=', q.since)
        .where('visible_at', '<=', q.now)
        .where('removed_at', 'is', null)
        .orderBy('published_at', 'desc')
        .orderBy('id', 'desc')
        .limit(q.limit)
        .execute();
      return rows.map((row) => postOf(row, s.account ?? ''));
    },
    async countPostsSince(s, since) {
      const r = await db
        .selectFrom('sandbox_post')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('workspace_id', '=', s.workspaceId)
        .where('channel_id', '=', s.channelId)
        .where('published_at', '>=', since)
        .executeTakeFirst();
      return Number(r?.n ?? 0);
    },
    async createContainer(s, input) {
      const id = randomUUID();
      await db
        .insertInto('sandbox_post')
        .values({
          id,
          workspace_id: s.workspaceId,
          channel_id: s.channelId,
          part_key: input.partKey,
          post_key: input.postKey,
          kind: input.kind,
          parent_id: input.parentId,
          body: input.text,
          media_count: input.mediaCount,
          expires_at: input.expiresAt,
        })
        .execute();
      const row = await rowsOf(s).where('id', '=', id).executeTakeFirstOrThrow();
      return containerOf(row, s.account ?? '');
    },
    async containerById(s, id) {
      const row = await rowsOf(s).where('id', '=', id).where('expires_at', 'is not', null).executeTakeFirst();
      return row ? containerOf(row, s.account ?? '') : null;
    },
    async publishContainer(s, container, input) {
      const r = await db
        .updateTable('sandbox_post')
        .set({ published_at: input.at, visible_at: input.visibleAt, ...(input.postKey ? { post_key: input.postKey } : {}) })
        .where('workspace_id', '=', s.workspaceId)
        .where('channel_id', '=', s.channelId)
        .where('id', '=', container.id)
        .where('published_at', 'is', null)
        .executeTakeFirst();
      const post = await postById(s, container.id);
      if (!post) throw new Error('the container is gone');
      return { post, created: Number(r.numUpdatedRows) > 0 };
    },
    async feed(q) {
      const channelIds = q.channels.map((ch) => ch.id);
      if (channelIds.length === 0) return [];
      const rows = await db
        .selectFrom('sandbox_post')
        .selectAll()
        .where('workspace_id', '=', q.workspaceId)
        .where('channel_id', 'in', channelIds)
        .where('published_at', 'is not', null)
        .where('removed_at', 'is', null)
        .orderBy('published_at', 'desc')
        .orderBy('id', 'desc')
        .limit(q.limit)
        .execute();
      if (rows.length === 0) return [];
      const partKeys = [...new Set(rows.map((r) => r.part_key))];
      const [counted, held] = await Promise.all([
        db.selectFrom('sandbox_part').selectAll().where('workspace_id', '=', q.workspaceId).where('channel_id', 'in', channelIds).where('part_key', 'in', partKeys).execute(),
        db
          .selectFrom('sandbox_post')
          .select((eb) => ['channel_id', 'part_key', eb.fn.countAll<number>().as('n')])
          .where('workspace_id', '=', q.workspaceId)
          .where('channel_id', 'in', channelIds)
          .where('part_key', 'in', partKeys)
          .where('published_at', 'is not', null)
          .groupBy(['channel_id', 'part_key'])
          .execute(),
      ]);
      const name = (channelId: string, partKey: string): string => `${channelId}/${partKey}`;
      const counts = new Map<string, Selectable<SandboxPartTable>>(counted.map((p) => [name(p.channel_id, p.part_key), p]));
      const posts = new Map(held.map((h) => [name(h.channel_id, h.part_key), Number(h.n)]));
      const accountOf = new Map(q.channels.map((ch) => [ch.id, ch.account]));
      return rows.map((row) => {
        const { id, partKey, kind, parentId, text, mediaCount, permalink, createdAt, visibleAt } = postOf(row, accountOf.get(row.channel_id) ?? '');
        const c = counts.get(name(row.channel_id, row.part_key));
        return {
          ...{ id, partKey, kind, parentId, text, mediaCount, permalink, createdAt, visibleAt },
          channelId: row.channel_id,
          requests: c?.requests ?? 0,
          checks: c?.checks ?? 0,
          waits: c?.waits ?? 0,
          postsForPart: posts.get(name(row.channel_id, row.part_key)) ?? 0,
        };
      });
    },
  };
}

export interface DatabaseSandboxOptions extends SandboxPlatformOptions {
  db: Kysely<DB>;
  log?: Logger;
}

/** This program's copy of the Sandbox over the shared tables. */
export function createDatabaseSandbox(opts: DatabaseSandboxOptions): Sandbox {
  const { db, ...rest } = opts;
  const store = databaseSandboxStore(db);
  return { app: sandboxApp(store, { ...rest, needsChannel: true }), feed: (q) => store.feed(q) };
}
