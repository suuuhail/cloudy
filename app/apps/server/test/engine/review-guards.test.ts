/**
 * Regression tests from the M1 review: database and engine backstops added with the fixes.
 *
 *  - I10 part guard: a live part stays live and its platform id never changes (an edit can never
 *    rewrite a recorded success, R-PARTIAL-1).
 *  - R-LOOKUP-1 (engine side): a reconcile `found` that names a post already recorded for another
 *    delivery on the channel is refused: a person decides (needs_review), nothing is adopted.
 *  - O-1: deep health counts only what the dispatcher would claim (not natively scheduled `ready`
 *    deliveries waiting for their verify read, not `scheduled` ones in a prepare backoff).
 *  - O-5: queues created earlier with other settings are brought back to retries off.
 */
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sandboxConnector } from '../../src/connectors/sandbox/index';
import { platformId, type Connector } from '../../src/connectors/sdk';
import { ensureQueues } from '../../src/engine/queues';
import { useTestDatabase } from '../helpers/db';
import { attemptsOf, createHarness, deliveryRow, newPiece, ownerWorkspace, partKey, partsOf, sandboxChannel, step, target, type Harness } from './harness';

describe('backstops added by the review fixes', () => {
  const tdb = useTestDatabase({ queues: true, workerMax: 8, appMax: 4 });
  let h: Harness;
  let forcedFound: string | null = null;
  const lyingLookup: Connector = {
    ...sandboxConnector,
    // A connector whose lookup ignores claimedPlatformIds and names another delivery's post.
    async reconcile(ctx, attempt, part, ref) {
      if (forcedFound) return { found: { platformId: platformId(forcedFound) } };
      return sandboxConnector.reconcile(ctx, attempt, part, ref);
    },
  } as Connector;

  beforeAll(async () => {
    h = await createHarness(tdb(), { connectors: { sandbox: lyingLookup }, platform: { profileRates: { reliable: {} } } });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('refuses a reconcile match already recorded for another delivery (needs_review), and the live part stays untouchable (I10)', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'record_key' });
    const a = await newPiece(h, owner, { text: 'Same words', targets: [target(ch)], schedule: { mode: 'now' } });
    await step(h);
    const aId = a.deliveryIds[0] as string;
    expect((await deliveryRow(h, aId)).state).toBe('published');
    const [aPart] = await partsOf(h, aId);
    forcedFound = aPart?.platform_id ?? null;
    expect(forcedFound).not.toBeNull();

    const b = await newPiece(h, owner, { text: 'Same words', targets: [target(ch)], schedule: { mode: 'now' } });
    const bId = b.deliveryIds[0] as string;
    const [bPart] = await partsOf(h, bId);
    h.platform.injectFault({ partKey: partKey(bPart?.id as string) }, 'server_error_before_create');
    for (let i = 0; i < 4; i++) await step(h);
    const d = await deliveryRow(h, bId);
    const [bAfter] = await partsOf(h, bId);
    expect(d.state).toBe('needs_review');
    expect((await attemptsOf(h, bId)).map((x) => x.outcome)).toEqual(['unknown']);
    expect(bAfter?.platform_id ?? null).toBeNull();
    forcedFound = null;

    // I10 backstop in the database: a live part never goes back to pending, its platform id never changes.
    await expect(h.t.dbs.owner.updateTable('part').set({ state: 'pending' }).where('id', '=', aPart?.id as string).execute()).rejects.toThrow(/live part stays live/);
    await expect(h.t.dbs.owner.updateTable('part').set({ platform_id: 'sp_other' }).where('id', '=', aPart?.id as string).execute()).rejects.toThrow(/immutable/);
  });

  it('deep health counts only deliveries the dispatcher would claim (O-1)', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'record_key' });
    const count = async () => (await sql<{ n: number }>`select cc_unclaimed_due_count('60 seconds'::interval) as n`.execute(h.t.dbs.app)).rows[0]?.n ?? -1;
    const before = await count();
    const piece = await h.t.dbs.owner.insertInto('piece').values({ workspace_id: owner.workspaceId, base_text: 'health' }).returning('id').executeTakeFirstOrThrow();
    const past = new Date(Date.now() - 10 * 60_000);
    const future = new Date(Date.now() + 10 * 60_000);
    let n = 0;
    const row = (state: 'ready' | 'scheduled', extra: { platform_scheduled?: boolean; retry_at?: Date | null }) => ({
      workspace_id: owner.workspaceId,
      piece_id: piece.id,
      channel_id: ch,
      occurrence_at: new Date(past.getTime() + ++n * 1000),
      prepare_at: past,
      due_at: past,
      state,
      ...extra,
    });
    // Waiting on purpose: natively scheduled (verify read), and a prepare backoff.
    await h.t.dbs.owner.insertInto('delivery').values(row('ready', { platform_scheduled: true })).execute();
    await h.t.dbs.owner.insertInto('delivery').values(row('scheduled', { retry_at: future })).execute();
    expect(await count()).toBe(before);
    // Really due and unclaimed.
    await h.t.dbs.owner.insertInto('delivery').values(row('ready', {})).execute();
    expect(await count()).toBe(before + 1);
    // The app role cannot read other workspaces' deliveries directly (RLS), only this count.
    expect((await h.t.dbs.app.selectFrom('delivery').select('id').execute()).length).toBe(0);
  });

  it('brings existing queues back to retries off and the defined expiry (O-5)', async () => {
    const boss = h.engine.core.deps.boss;
    await boss.updateQueue('cc.verify', { retryLimit: 3, expireInSeconds: 60 });
    const r = await ensureQueues(boss);
    expect(r.updated).toContain('cc.verify');
    const q = await boss.getQueue('cc.verify');
    expect({ retryLimit: q?.retryLimit, expireInSeconds: q?.expireInSeconds }).toEqual({ retryLimit: 0, expireInSeconds: 600 });
  });
});
