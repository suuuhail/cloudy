/**
 * Engine side of two connector hooks wired during M1 integration:
 *
 * - `ctx.checkpoint(ref)` (sdk.ts `Ctx`): offered to commit only. It persists `part.prepared_ref`
 *   in its own committed transaction before the connector sends anything (platforms/youtube.md §3:
 *   store the resumable session URI before any bytes are sent).
 * - A reconcile that throws `ConnectorError(transient | rate_limited | platform_down, { retryAt })`
 *   is asked again at `retryAt` without spending the read-failure budget (connectors.md lookup
 *   protocol: "call it again at retryAt"), and still concludes with exactly one post.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sandboxConnector } from '../../src/connectors/sandbox/index';
import { ConnectorError, type Connector, type Ctx, type PreparedRef } from '../../src/connectors/sdk';
import { useTestDatabase } from '../helpers/db';
import { attemptsOf, createHarness, deliveryRow, newPiece, ownerWorkspace, partKey, partsOf, runFor, sandboxChannel, step, target, type Harness } from './harness';

const tdb = useTestDatabase({ queues: true, workerMax: 8, appMax: 4 });
let h: Harness;
let owner: { workspaceId: string; userId: string };

/** What the wrapped connector saw, per part id. */
const seen = new Map<string, { commitHadCheckpoint?: boolean; persistedBeforeSend?: unknown; prepareHadCheckpoint?: boolean; reconcileHadCheckpoint?: boolean; reconcileCalls: number }>();
const deferOnce = new Set<string>();
const DEFER_MS = 120_000;
type SandboxS = Parameters<typeof sandboxConnector.commit>[2];

function record(partId: string) {
  let r = seen.get(partId);
  if (!r) {
    r = { reconcileCalls: 0 };
    seen.set(partId, r);
  }
  return r;
}

const hookedSandbox: Connector = {
  ...sandboxConnector,
  async prepare(ctx, part, settings, prev) {
    record(part.id).prepareHadCheckpoint = typeof (ctx as Ctx).checkpoint === 'function';
    return sandboxConnector.prepare(ctx, part, settings as SandboxS, prev);
  },
  async commit(ctx, part, settings, preparedRef, idemKey) {
    const r = record(part.id);
    r.commitHadCheckpoint = typeof ctx.checkpoint === 'function';
    if (ctx.checkpoint) {
      const next: PreparedRef = { ...(preparedRef ?? {}), session: { uri: `sbx-session-${part.id}` } };
      await ctx.checkpoint(next);
      // Read through a different connection: the checkpoint must already be committed.
      const row = await h.t.dbs.owner.selectFrom('part').select('prepared_ref').where('id', '=', part.id).executeTakeFirstOrThrow();
      r.persistedBeforeSend = row.prepared_ref;
    }
    return sandboxConnector.commit(ctx, part, settings as SandboxS, preparedRef, idemKey);
  },
  async reconcile(ctx, attempt, part, preparedRef) {
    const r = record(part.id);
    r.reconcileCalls += 1;
    r.reconcileHadCheckpoint = typeof ctx.checkpoint === 'function';
    if (deferOnce.delete(part.id)) {
      throw new ConnectorError('transient', 'Too early to decide; ask again later.', { retryAt: new Date(ctx.now().getTime() + DEFER_MS) });
    }
    return sandboxConnector.reconcile(ctx, attempt, part, preparedRef);
  },
} as Connector;

beforeAll(async () => {
  h = await createHarness(tdb(), { connectors: { sandbox: hookedSandbox } });
  owner = await ownerWorkspace(h.t);
});
afterAll(async () => {
  await h?.close();
});

describe('ctx.checkpoint', () => {
  it('is offered to commit only, and persists prepared_ref in a committed transaction before sending', async () => {
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'record_key' });
    const { deliveryIds } = await newPiece(h, owner, { text: 'checkpoint', targets: [target(ch)], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    const [part] = await partsOf(h, id);
    const partId = part?.id as string;
    await step(h);

    expect((await deliveryRow(h, id)).state).toBe('published');
    const r = seen.get(partId);
    expect(r?.commitHadCheckpoint).toBe(true);
    expect(r?.prepareHadCheckpoint ?? false).toBe(false);
    expect(r?.persistedBeforeSend).toMatchObject({ session: { uri: `sbx-session-${partId}` } });
    const [after] = await partsOf(h, id);
    expect(after?.prepared_ref).toMatchObject({ session: { uri: `sbx-session-${partId}` } });
    expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['accepted']);
    expect(h.platform.counters().postsByPartKey[partKey(partId)]).toBe(1);
  });
});

describe('reconcile deferral (ConnectorError with retryAt)', () => {
  it('asks again at retryAt without counting a read failure, then finds the post once', async () => {
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'record_key' });
    const { deliveryIds } = await newPiece(h, owner, { text: 'deferred reconcile', targets: [target(ch)], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    const [part] = await partsOf(h, id);
    const partId = part?.id as string;
    deferOnce.add(partId);
    h.platform.injectFault({ partKey: partKey(partId) }, 'server_error_after_create');
    const t0 = h.clock.t;

    await step(h);
    expect((await deliveryRow(h, id)).state).toBe('publishing');
    expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['unknown']);
    expect(seen.get(partId)?.reconcileCalls).toBe(1);
    expect(seen.get(partId)?.reconcileHadCheckpoint).toBe(false);
    const timer = await h.t.dbs.owner.selectFrom('engine_timer').selectAll().where('delivery_id', '=', id).where('kind', '=', 'reconcile').executeTakeFirstOrThrow();
    expect(timer.run_at.getTime()).toBe(t0 + DEFER_MS);
    expect(timer.payload).toMatchObject({ deferrals: 1 });
    expect(Number(timer.payload.failures ?? 0)).toBe(0); // the read-failure budget is untouched

    // Not asked again before retryAt.
    await runFor(h, DEFER_MS - 10_000);
    expect(seen.get(partId)?.reconcileCalls).toBe(1);
    expect((await deliveryRow(h, id)).state).toBe('publishing');

    await runFor(h, 20_000);
    expect(seen.get(partId)?.reconcileCalls).toBe(2);
    expect((await deliveryRow(h, id)).state).toBe('published');
    expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['reconciled_found']);
    expect(h.platform.counters().postsByPartKey[partKey(partId)]).toBe(1);
  });
});
