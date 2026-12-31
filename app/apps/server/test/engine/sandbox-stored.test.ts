/**
 * The real engine against the Sandbox whose posts are in the database (ADR 0023 §7), the one the
 * website and the publisher run. The chaos suite uses the copy in memory; this holds the stored one
 * to the same promise, and shows what a guest's three channels do.
 */
import { sql } from 'kysely';
import { IDEMPOTENCY_STRATEGIES, isSettledState } from '@cloudclipp/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FetchLike } from '../../src/connectors/http';
import { createDatabaseSandbox } from '../../src/connectors/sandbox/db-store';
import { sandboxFetch, type Sandbox } from '../../src/connectors/sandbox/platform';
import { toJson } from '../../src/db/index';
import { useTestDatabase } from '../helpers/db';
import { attemptsOf, createHarness, deliveryRow, FakeClock, newPiece, ownerWorkspace, runFor, sandboxChannel, step, target, type Harness } from './harness';

const tdb = useTestDatabase({ queues: true });

let h: Harness;
let stored: Sandbox;
beforeAll(async () => {
  const clock = new FakeClock();
  stored = createDatabaseSandbox({ db: tdb().dbs.worker, now: clock.now, seed: 11, slowMs: 1, hangMs: 700, readAfterWriteDelayMs: 20_000 });
  h = await createHarness(tdb(), { clock, wrapFetch: () => sandboxFetch(stored) as unknown as FetchLike });
});
afterAll(async () => {
  await h.close();
});

async function scriptedChannel(workspaceId: string, profile: string, idempotency: string): Promise<{ id: string; account: string }> {
  const id = await sandboxChannel(h, workspaceId, { profile, idempotency, name: `Demo ${profile}` });
  await tdb().dbs.owner.updateTable('channel').set({ settings: toJson({ profile, idempotency, scripted: true }) }).where('id', '=', id).execute();
  const row = await tdb().dbs.owner.selectFrom('channel').select('external_id').where('id', '=', id).executeTakeFirstOrThrow();
  return { id, account: row.external_id };
}

const feedOf = (workspaceId: string, channel: { id: string; account: string }) => stored.feed({ workspaceId, channels: [channel], limit: 100 });

describe('a guest demo’s channels', () => {
  it('unreliable: every post loses its reply once, is checked once, and is there once', async () => {
    const o = await ownerWorkspace(tdb(), 'unreliable');
    const channel = await scriptedChannel(o.workspaceId, 'flaky', 'record_key');
    for (let n = 1; n <= 5; n++) {
      const { deliveryIds } = await newPiece(h, o, { text: `post ${n}`, targets: [target(channel.id)], schedule: { mode: 'now' } });
      await step(h);
      await runFor(h, 60_000);
      const id = deliveryIds[0] as string;
      expect((await deliveryRow(h, id)).state).toBe('published');
      // One attempt, whose outcome was unknown until the check found the post.
      expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['reconciled_found']);
    }
    const posts = await feedOf(o.workspaceId, channel);
    expect(posts.map((p) => [p.text, p.requests, p.checks, p.waits, p.postsForPart])).toEqual([5, 4, 3, 2, 1].map((n) => [`post ${n}`, 1, 1, 0, 1]));
  });

  it('rate limited: every post is told to wait once, then goes out once', async () => {
    const o = await ownerWorkspace(tdb(), 'rate-limited');
    const channel = await scriptedChannel(o.workspaceId, 'rate_limited', 'native_key');
    const { deliveryIds } = await newPiece(h, o, { text: 'wait for it', targets: [target(channel.id)], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    await step(h);
    expect((await deliveryRow(h, id)).state).toBe('retry_wait');
    await runFor(h, 60_000);
    expect((await deliveryRow(h, id)).state).toBe('published');
    expect((await feedOf(o.workspaceId, channel)).map((p) => [p.requests, p.checks, p.waits, p.postsForPart])).toEqual([[2, 0, 1, 1]]);
  });

  it('reliable: one request, one post', async () => {
    const o = await ownerWorkspace(tdb(), 'reliable');
    const channel = await scriptedChannel(o.workspaceId, 'reliable', 'native_key');
    const { deliveryIds } = await newPiece(h, o, { text: 'no surprises', targets: [target(channel.id)], schedule: { mode: 'now' } });
    await step(h);
    expect((await deliveryRow(h, deliveryIds[0] as string)).state).toBe('published');
    expect((await feedOf(o.workspaceId, channel)).map((p) => [p.requests, p.checks, p.waits, p.postsForPart])).toEqual([[1, 0, 0, 1]]);
  });
});

describe('at most once', () => {
  it('100 posts on chaotic channels of every strategy: never two posts for one part', async () => {
    const o = await ownerWorkspace(tdb(), 'chaos');
    const channels: string[] = [];
    for (const idempotency of IDEMPOTENCY_STRATEGIES) channels.push(await sandboxChannel(h, o.workspaceId, { profile: 'chaos', idempotency }));
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) {
      const settings = i % 4 === 0 ? { thread: [{ text: `reply ${i}`, delayAfterPrevSeconds: 0 }] } : {};
      const { deliveryIds } = await newPiece(h, o, { text: `chaos ${i}`, targets: [target(channels[i % channels.length] as string, settings)], schedule: { mode: 'at', at: new Date(h.clock.t + 60_000 + i * 2_000).toISOString() } });
      ids.push(...deliveryIds);
    }
    const open = async () => (await tdb().dbs.owner.selectFrom('delivery').select(['id', 'state']).where('id', 'in', ids).execute()).filter((d) => !isSettledState(d.state));
    for (let round = 0; round < 12 && (await open()).length > 0; round++) await runFor(h, 10 * 60_000, 15_000);
    expect(await open()).toEqual([]);

    const twice = await sql<{ part_key: string; n: number }>`select part_key, count(*) as n from sandbox_post where workspace_id = ${o.workspaceId} and published_at is not null group by part_key having count(*) > 1`.execute(tdb().dbs.owner);
    expect(twice.rows).toEqual([]);
    // Every post the platform holds is recorded live, or its delivery waits for a person.
    const silent = await sql<{ part_key: string; state: string }>`
      select s.part_key, d.state from sandbox_post s
        left join part p on concat('cc:', p.id) = s.part_key
        left join delivery d on d.id = p.delivery_id
        where s.workspace_id = ${o.workspaceId} and s.published_at is not null and not (p.state <=> 'live') and not (d.state <=> 'needs_review')`.execute(tdb().dbs.owner);
    expect(silent.rows).toEqual([]);
    const published = await tdb().dbs.owner.selectFrom('delivery').select('id').where('id', 'in', ids).where('state', '=', 'published').execute();
    expect(published.length).toBeGreaterThan(50);
  });
});
