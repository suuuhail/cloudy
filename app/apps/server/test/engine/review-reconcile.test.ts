/**
 * Regression test from the M1 review: reconcile, cancel-while-publishing and the sweeper race (engine.md §10, §13.2, §13.5).
 *
 *  R-LOOKUP-1  a `lookup` reconcile matches another delivery's identical post (same text, same
 *              channel, inside the window) and marks this part `reconciled_found` with the other
 *              delivery's platform id: the post is never published (lost post) and two deliveries
 *              claim one platform post.
 *  R-CANCEL-1  "cancel" during publishing while the only part's attempt is unknown: reconcile then
 *              proves the post absent, and the engine starts a NEW attempt and publishes, although
 *              the person cancelled and nothing was live (§13.2: result must be `cancelled`).
 *  R-SWEEP-1   the sweeper turns a `dispatching` attempt into `unknown` while the worker, alive but
 *              slow after the send, holds a definite `accepted` answer. Recording it then violates
 *              the ledger trigger (unknown -> accepted), the classify transaction rolls back, the
 *              platform id is thrown away, and the delivery ends in needs_review instead of published.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withWorkspaceOn } from '../../src/db/index';
import { applyDeliveryAction } from '../../src/engine/actions';
import { useTestDatabase } from '../helpers/db';
import { attemptsOf, createHarness, deliveryRow, newPiece, ownerWorkspace, partKey, partsOf, runFor, sandboxChannel, stateTrail, step, target, type Harness } from '../engine/harness';

describe('review: reconcile and cancel', () => {
  const tdb = useTestDatabase({ queues: true, workerMax: 8, appMax: 4 });
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness(tdb());
  });
  afterAll(async () => {
    await h?.close();
  });

  async function act(ws: string, deliveryId: string, body: Parameters<typeof applyDeliveryAction>[4]) {
    return withWorkspaceOn(h.t.dbs.app, ws, (trx) => applyDeliveryAction(h.engine.core, trx, { workspaceId: ws }, deliveryId, body));
  }

  it('R-LOOKUP-1: lookup must not adopt another delivery\'s identical post as this part\'s post', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'lookup' });
    const a = await newPiece(h, owner, { text: 'Doors open at nine!', targets: [target(ch)], schedule: { mode: 'now' } });
    const b = await newPiece(h, owner, { text: 'Doors open at nine!', targets: [target(ch)], schedule: { mode: 'now' } });
    const aId = a.deliveryIds[0] as string;
    const bId = b.deliveryIds[0] as string;
    const [bPart] = await partsOf(h, bId);
    const bKey = partKey(bPart?.id as string);
    // B's create fails with a 503 BEFORE anything is created: outcome unknown, nothing on the platform.
    h.platform.injectFault({ partKey: bKey }, 'server_error_before_create');

    await runFor(h, 7 * 60_000, 15_000);

    const da = await deliveryRow(h, aId);
    const db = await deliveryRow(h, bId);
    const [aPartRow] = await partsOf(h, aId);
    const [bPartRow] = await partsOf(h, bId);
    const counters = h.platform.counters();
    console.info(
      'R-LOOKUP-1',
      JSON.stringify({
        a: { state: da.state, platformId: aPartRow?.platform_id },
        b: { state: db.state, platformId: bPartRow?.platform_id, attempts: (await attemptsOf(h, bId)).map((x) => x.outcome) },
        postsForB: counters.postsByPartKey[bKey] ?? 0,
      }),
    );
    expect(da.state).toBe('published');
    // If B is "published", the platform must hold a post for B, and it must not be A's post.
    if (db.state === 'published') {
      expect(bPartRow?.platform_id, 'B claims A\'s platform post').not.toBe(aPartRow?.platform_id);
      expect(counters.postsByPartKey[bKey] ?? 0, 'B is marked published but nothing was ever posted for B').toBe(1);
    }
  });

  it('R-CANCEL-1: after "cancel" during publishing, an absent current part must not be re-sent', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'lookup' });
    const { deliveryIds } = await newPiece(h, owner, { text: 'cancel me while unknown', targets: [target(ch)], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    const [part] = await partsOf(h, id);
    const key = partKey(part?.id as string);
    h.platform.injectFault({ partKey: key }, 'server_error_before_create');
    await step(h);
    expect((await deliveryRow(h, id)).state).toBe('publishing');
    expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['unknown']);

    // The person cancels (allowed during publishing: "stop after the current part").
    await act(owner.workspaceId, id, { action: 'cancel' });

    // Lookup: two absent reads (+60 s, +5 min), then the engine decides.
    await runFor(h, 8 * 60_000, 15_000);
    const d = await deliveryRow(h, id);
    const attempts = await attemptsOf(h, id);
    const posts = h.platform.counters().postsByPartKey[key] ?? 0;
    console.info('R-CANCEL-1', JSON.stringify({ state: d.state, reason: d.state_reason, attempts: attempts.map((a) => a.outcome), postsOnPlatform: posts, trail: await stateTrail(h, id) }));
    expect(posts, 'a post was published after the person cancelled and nothing was live').toBe(0);
    expect(d.state).toBe('cancelled');
  });
});

describe('review: sweeper vs a slow (alive) worker', () => {
  const tdb = useTestDatabase({ queues: true, workerMax: 8, appMax: 4 });
  let h: Harness;
  const stallFor = new Set<string>();
  beforeAll(async () => {
    h = await createHarness(tdb(), {
      engine: {
        hooks: {
          // The worker received the platform's answer but stalls (GC pause, pool wait, lock wait)
          // longer than 2 x the deadline before classifying; the sweeper runs meanwhile.
          async killPoint(point, info) {
            if (point === 'after_send' && stallFor.has(info.deliveryId)) {
              stallFor.delete(info.deliveryId);
              h.clock.advance(10_000);
              await h.engine.sweep();
            }
          },
        },
      },
    });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('R-SWEEP-1: a definite accepted answer that arrives after the sweeper marked the attempt unknown is not thrown away', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'none' });
    const { deliveryIds } = await newPiece(h, owner, { text: 'slow worker', targets: [target(ch)], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    const [part] = await partsOf(h, id);
    stallFor.add(id);
    await runFor(h, 3 * 60_000, 15_000);
    const d = await deliveryRow(h, id);
    const attempts = await attemptsOf(h, id);
    const posts = h.platform.counters().postsByPartKey[partKey(part?.id as string)] ?? 0;
    console.info('R-SWEEP-1', JSON.stringify({ state: d.state, reason: d.state_reason, attempts: attempts.map((a) => `${a.outcome}:${a.platform_id ?? '-'}`), postsOnPlatform: posts }));
    expect(posts).toBe(1);
    // The platform answered 201 with an id: the engine knew the outcome.
    expect(d.state, 'definite accepted discarded; person asked to decide').toBe('published');
  });
});
