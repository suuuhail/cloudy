/**
 * unknown -> reconcile per strategy (engine.md §10, first-run.md §13.3), against the Sandbox:
 *   5xx AFTER create   -> found (every strategy that can check), needs_review for `none`
 *   5xx BEFORE create  -> absent -> a new attempt (lookup only after TWO absent reads, +60 s / +5 min)
 *   commit then hang past the deadline -> unknown -> found
 * Always: at most one post per part on the platform.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IdempotencyStrategy, SandboxFault } from '@cloudclipp/shared';
import { withWorkspaceOn } from '../../src/db/index';
import { applyDeliveryAction } from '../../src/engine/actions';
import { useTestDatabase } from '../helpers/db';
import { attemptsOf, createHarness, deliveryRow, newPiece, ownerWorkspace, partKey, partsOf, runFor, sandboxChannel, step, target, type Harness } from './harness';

const tdb = useTestDatabase({ queues: true, workerMax: 8, appMax: 4 });
let h: Harness;
let owner: { workspaceId: string; userId: string };

beforeAll(async () => {
  h = await createHarness(tdb());
  owner = await ownerWorkspace(h.t);
});
afterAll(async () => {
  await h?.close();
});

async function postWithFault(strategy: IdempotencyStrategy, fault: SandboxFault, text: string): Promise<{ id: string; partId: string }> {
  const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: strategy });
  const { deliveryIds } = await newPiece(h, owner, { text, targets: [target(ch)], schedule: { mode: 'now' } });
  const id = deliveryIds[0] as string;
  const [part] = await partsOf(h, id);
  const partId = part?.id as string;
  h.platform.injectFault({ partKey: partKey(partId) }, fault);
  return { id, partId };
}

function posts(partId: string): number {
  return h.platform.counters().postsByPartKey[partKey(partId)] ?? 0;
}

describe('5xx after the post was created', () => {
  for (const strategy of ['native_key', 'record_key', 'container'] as const) {
    it(`${strategy}: reconcile finds the post`, async () => {
      const { id, partId } = await postWithFault(strategy, 'server_error_after_create', `after-${strategy}`);
      await step(h);
      expect((await deliveryRow(h, id)).state).toBe('published');
      expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['reconciled_found']);
      expect(posts(partId)).toBe(1);
    });
  }

  it('lookup: waits until dispatch + 60 s before reading, then finds it', async () => {
    const { id, partId } = await postWithFault('lookup', 'server_error_after_create', 'after-lookup');
    await step(h);
    expect((await deliveryRow(h, id)).state).toBe('publishing');
    expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['unknown']);
    await runFor(h, 55_000);
    expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['unknown']);
    await runFor(h, 10_000);
    expect((await deliveryRow(h, id)).state).toBe('published');
    expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['reconciled_found']);
    expect(posts(partId)).toBe(1);
  });

  it('none: goes to needs_review with evidence; "it is live" closes it', async () => {
    const { id, partId } = await postWithFault('none', 'server_error_after_create', 'after-none');
    await step(h);
    const d = await deliveryRow(h, id);
    expect(d.state).toBe('needs_review');
    expect(d.state_reason).toMatch(/Could not confirm/);
    const ev = await h.t.dbs.owner.selectFrom('event').selectAll().where('subject_id', '=', id).where('type', '=', 'delivery.needs_review').executeTakeFirstOrThrow();
    expect(ev.payload.evidence).toBeTruthy();
    await withWorkspaceOn(h.t.dbs.app, owner.workspaceId, (trx) =>
      applyDeliveryAction(h.engine.core, trx, { workspaceId: owner.workspaceId }, id, { action: 'resolve_live', permalink: 'https://sandbox.invalid/p/x' }),
    );
    expect((await deliveryRow(h, id)).state).toBe('published');
    expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['reconciled_found']);
    expect(posts(partId)).toBe(1);
  });
});

describe('5xx before anything was created', () => {
  it('native_key: the resend with the same key creates it once', async () => {
    const { id, partId } = await postWithFault('native_key', 'server_error_before_create', 'before-native');
    await step(h);
    expect((await deliveryRow(h, id)).state).toBe('published');
    expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['reconciled_found']);
    expect(posts(partId)).toBe(1);
  });

  for (const strategy of ['record_key', 'container'] as const) {
    it(`${strategy}: absent after one read, then a new attempt`, async () => {
      const { id, partId } = await postWithFault(strategy, 'server_error_before_create', `before-${strategy}`);
      await step(h);
      // absent -> retry_at now -> the next tick commits again
      await step(h);
      expect((await deliveryRow(h, id)).state).toBe('published');
      expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['reconciled_absent', 'accepted']);
      expect(posts(partId)).toBe(1);
    });
  }

  it('lookup: needs two absent reads (+60 s and +5 min) before a new attempt', async () => {
    const { id, partId } = await postWithFault('lookup', 'server_error_before_create', 'before-lookup');
    await step(h);
    await runFor(h, 65_000);
    // one absent read so far: still unknown
    expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['unknown']);
    await runFor(h, 4 * 60_000);
    expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['reconciled_absent', 'accepted']);
    expect((await deliveryRow(h, id)).state).toBe('published');
    expect(posts(partId)).toBe(1);
  });

  it('none: needs_review; "not posted, publish now" makes a new attempt', async () => {
    const { id, partId } = await postWithFault('none', 'server_error_before_create', 'before-none');
    await step(h);
    expect((await deliveryRow(h, id)).state).toBe('needs_review');
    await withWorkspaceOn(h.t.dbs.app, owner.workspaceId, (trx) => applyDeliveryAction(h.engine.core, trx, { workspaceId: owner.workspaceId }, id, { action: 'resolve_not_posted' }));
    await step(h);
    expect((await deliveryRow(h, id)).state).toBe('published');
    expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['reconciled_absent', 'accepted']);
    expect(posts(partId)).toBe(1);
  });
});

describe('other uncertain outcomes', () => {
  it('commit then hang past the deadline -> unknown -> found', async () => {
    const { id, partId } = await postWithFault('record_key', 'commit_then_hang', 'hang-record');
    await step(h);
    expect((await deliveryRow(h, id)).state).toBe('published');
    expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['reconciled_found']);
    expect(posts(partId)).toBe(1);
  });

  it('lookup with a read-after-write delay still finds the post at +60 s', async () => {
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'lookup' });
    const { deliveryIds } = await newPiece(h, owner, { text: 'raw-delay', targets: [target(ch)], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    const [part] = await partsOf(h, id);
    const pk = partKey(part?.id as string);
    h.platform.injectFault({ partKey: pk }, 'commit_then_hang');
    await step(h);
    await runFor(h, 65_000);
    expect((await deliveryRow(h, id)).state).toBe('published');
    expect(posts(part?.id as string)).toBe(1);
  });
});
