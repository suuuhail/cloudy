/**
 * Regression tests from the M1 review: native platform scheduling (engine.md §5) combined with user
 * actions (§4, §10, §13).
 *
 * With native scheduling the irreversible commit happens during prepare: the platform holds a
 * scheduled post (part live) while the delivery waits in `ready` with platform_scheduled = true.
 *
 *  R-NATIVE-1  needs_review after the platform did not publish its scheduled post, then the person
 *              chooses "It's not there, publish now": the engine marks the delivery `published`
 *              without any new attempt (engine.md §10: "reconciled_absent plus a new attempt").
 *  R-NATIVE-2  "unschedule" is accepted for a natively scheduled delivery: it moves to `draft` while
 *              the platform still publishes the post at the due time (published without permission,
 *              and the delivery sits in draft forever: silent). First fixed by refusing it; since
 *              2026-11-26 (ADR 0014, engine.md §13.3) it takes the post back from the platform first,
 *              so the delivery reaches `draft` only once the platform no longer has the post.
 *  R-NATIVE-3  an edit of a natively scheduled piece returns ok, but the platform publishes the old
 *              content (§13.1: edits allowed only while no part is live; nothing tells the user).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sandboxConnector } from '../../src/connectors/sandbox/index';
import type { Connector } from '../../src/connectors/sdk';
import { withWorkspaceOn } from '../../src/db/index';
import { applyDeliveryAction } from '../../src/engine/actions';
import type { ConnectorEngineExtras } from '../../src/engine/connector-extras';
import { patchPiece } from '../../src/engine/pieces';
import { useTestDatabase } from '../helpers/db';
import { attemptsOf, createHarness, deliveryRow, newPiece, ownerWorkspace, partKey, partsOf, runFor, sandboxChannel, stateTrail, target, type Harness } from '../engine/harness';

const nativeSandbox: Connector & ConnectorEngineExtras = {
  ...sandboxConnector,
  manifest: { ...sandboxConnector.manifest, capabilities: { ...sandboxConnector.manifest.capabilities, nativeSchedule: true }, prepareLeadSeconds: () => 600 },
  nativeScheduleApplies: () => true,
} as Connector & ConnectorEngineExtras;

describe('review: native scheduling + user actions', () => {
  const tdb = useTestDatabase({ queues: true, workerMax: 8, appMax: 4 });
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness(tdb(), { connectors: { sandbox: nativeSandbox as Connector } });
  });
  afterAll(async () => {
    await h?.close();
  });

  async function act(ws: string, deliveryId: string, body: Parameters<typeof applyDeliveryAction>[4]) {
    return withWorkspaceOn(h.t.dbs.app, ws, (trx) => applyDeliveryAction(h.engine.core, trx, { workspaceId: ws }, deliveryId, body));
  }

  /** A delivery natively scheduled on the platform (ready, platform_scheduled, part live). */
  async function nativelyScheduled(text: string) {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'native_key' });
    const due = new Date(h.clock.t + 30 * 60_000);
    const { pieceId, deliveryIds } = await newPiece(h, owner, { text, targets: [target(ch)], schedule: { mode: 'at', at: due.toISOString() } });
    const id = deliveryIds[0] as string;
    await runFor(h, 21 * 60_000, 60_000);
    const d = await deliveryRow(h, id);
    expect(d.state).toBe('ready');
    expect(d.platform_scheduled).toBe(true);
    const [part] = await partsOf(h, id);
    const key = partKey(part?.id as string);
    const post = h.platform.posts().find((p) => p.partKey === key);
    expect(post?.publishAt).toBe(due.toISOString());
    return { owner, ch, due, pieceId, id, key, post: post as NonNullable<typeof post> };
  }

  it('R-NATIVE-1: "not posted, publish now" after a failed native schedule must make a new attempt, not mark it published', async () => {
    const s = await nativelyScheduled('native review 1');
    // The platform drops the scheduled post (it never goes live): the verify at due + 2 min sees it missing.
    expect(h.platform.removePost(s.post.id)).toBe(true);
    await runFor(h, 12 * 60_000, 60_000);
    expect((await deliveryRow(h, s.id)).state).toBe('needs_review');

    // The person says: it's not there, publish now (engine.md §10: reconciled_absent + a new attempt).
    await act(s.owner.workspaceId, s.id, { action: 'resolve_not_posted' });
    await runFor(h, 5 * 60_000, 30_000);

    const d = await deliveryRow(h, s.id);
    const attempts = await attemptsOf(h, s.id);
    // The new attempt belongs to a NEW part (the native part's accepted attempt can never be committed
    // again, I3/I4, and its idempotency key would replay the removed post): look the post up by
    // delivery (the Sandbox records the delivery id of every post).
    const livePosts = h.platform.posts().filter((p) => p.postKey === s.id);
    const parts = await h.t.dbs.owner.selectFrom('part').select(['seq', 'state', 'platform_id']).where('delivery_id', '=', s.id).orderBy('seq').execute();
    console.info('R-NATIVE-1', JSON.stringify({ state: d.state, reason: d.state_reason, attempts: attempts.map((a) => `${a.seq}:${a.outcome}`), livePostsOnPlatform: livePosts.length, parts, trail: await stateTrail(h, s.id) }));
    expect(livePosts.length, 'a post exists on the platform after "publish now"').toBe(1);
    expect(attempts.length, 'a new attempt was made after the person said it is not there').toBeGreaterThan(1);
    expect(attempts.map((a) => `${a.seq}:${a.outcome}`)).toEqual(['1:accepted', '2:accepted']);
    expect(parts.map((p) => p.state)).toEqual(['replaced', 'live']);
    expect(parts[1]?.platform_id).toBe(livePosts[0]?.id);
    expect(d.state).toBe('published');
    expect(d.platform_scheduled).toBe(false);
  });

  it('R-NATIVE-2: unscheduling a natively scheduled delivery must not leave a draft that the platform still publishes', async () => {
    const s = await nativelyScheduled('native review 2');
    let refused = false;
    try {
      await act(s.owner.workspaceId, s.id, { action: 'unschedule' });
    } catch {
      refused = true;
    }
    const afterAction = await deliveryRow(h, s.id);
    // Past the due time and past the verify read.
    await runFor(h, 15 * 60_000, 60_000);
    const d = await deliveryRow(h, s.id);
    const post = h.platform.posts().find((p) => p.partKey === s.key);
    const liveOnPlatform = !!post && !post.removed && (post.publishAt === null || Date.parse(post.publishAt) <= h.clock.t);
    console.info('R-NATIVE-2', JSON.stringify({ refused, stateAfterAction: afterAction.state, finalState: d.state, platform_scheduled: d.platform_scheduled, liveOnPlatform, trail: await stateTrail(h, s.id) }));
    // A draft with a post that went live on the platform is "published without permission" and silent.
    expect(liveOnPlatform && d.state === 'draft', 'the delivery sits in draft while the platform published it').toBe(false);
    // Today: the request is accepted, the delivery waits in ready until the post is taken back.
    expect(refused).toBe(false);
    expect(afterAction.state).toBe('ready');
    expect(d.state).toBe('draft');
    expect(liveOnPlatform).toBe(false);
  });

  it('R-NATIVE-4: an undeterminable native commit is reported before the due time, not at it', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'none' });
    const due = new Date(h.clock.t + 30 * 60_000);
    const { deliveryIds } = await newPiece(h, owner, { text: 'native review 4', targets: [target(ch)], schedule: { mode: 'at', at: due.toISOString() } });
    const id = deliveryIds[0] as string;
    const [part] = await partsOf(h, id);
    // The native commit at T-10 min answers 5xx: outcome unknown; strategy none cannot check.
    h.platform.injectFault({ partKey: partKey(part?.id as string) }, 'server_error_before_create');
    await runFor(h, 25 * 60_000, 60_000); // T-5 min
    const d = await deliveryRow(h, id);
    const attempts = await attemptsOf(h, id);
    const told = await h.t.dbs.owner.selectFrom('event').select(['type']).where('subject_id', '=', id).where('type', '=', 'delivery.needs_review').execute();
    console.info('R-NATIVE-4', JSON.stringify({ minutesBeforeDue: (due.getTime() - h.clock.t) / 60_000, state: d.state, reason: d.state_reason, attempts: attempts.map((a) => a.outcome), needsReviewEvents: told.length }));
    expect(attempts.map((a) => a.outcome)).toEqual(['unknown']);
    expect(told.length, 'the engine knew 5+ minutes before due that it cannot tell, but nobody was told').toBeGreaterThan(0);
  });

  it('R-NATIVE-3: editing a natively scheduled piece must not report success while the platform publishes the old content', async () => {
    const s = await nativelyScheduled('native review 3: original text');
    const piece = await h.t.dbs.owner.selectFrom('piece').selectAll().where('id', '=', s.pieceId).executeTakeFirstOrThrow();
    let refused = false;
    let result: unknown;
    try {
      result = await withWorkspaceOn(h.t.dbs.app, s.owner.workspaceId, (trx) =>
        patchPiece(h.engine.core, trx, { workspaceId: s.owner.workspaceId }, s.pieceId, { expectedContentVersion: piece.content_version, text: 'native review 3: EDITED text' }),
      );
    } catch {
      refused = true;
    }
    await runFor(h, 15 * 60_000, 60_000);
    const d = await deliveryRow(h, s.id);
    const post = h.platform.posts().find((p) => p.partKey === s.key);
    const pieceAfter = await h.t.dbs.owner.selectFrom('piece').select(['base_text', 'content_version']).where('id', '=', s.pieceId).executeTakeFirstOrThrow();
    console.info('R-NATIVE-3', JSON.stringify({ refused, result, finalState: d.state, platformText: post?.text, pieceText: pieceAfter.base_text }));
    // The edit was accepted (ok) but the platform published the old text: the UI now shows text that is not what went out.
    expect(refused || post?.text === pieceAfter.base_text, 'edit reported ok, platform published different content').toBe(true);
  });
});
