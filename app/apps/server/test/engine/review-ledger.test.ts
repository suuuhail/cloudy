/**
 * Regression test from the M1 review: ledger invariants and the job queue (engine.md §6, §8 I6/I9/I10, §11.3, §13.1).
 *
 *  R-QUEUE-0    (control, expected to PASS) every engine job is queued with queue retries off and
 *               an ids-only payload (timer and refresh jobs: queue_job rows; prepare and commit
 *               jobs: the engine_job rows themselves).
 *  R-I6-1       an `accepted` attempt is recorded without a permalink although the connector
 *               manifest declares `permalink: 'required'` (I6).
 *  R-PARTIAL-1  a multi-part delivery with part 1 live is paused (auth), reconnected -> ready, and the
 *               person may "unschedule" it (the unschedule row of the table has no live-part
 *               condition). It then sits in `draft` forever: the remaining part never goes out, no
 *               lateness, no partially_published, no alert (G3, I11 digest). Editing it afterwards
 *               rewrites the live part's row (state live -> pending), changing a recorded success.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isSettledState } from '@cloudclipp/shared';
import { sandboxConnector } from '../../src/connectors/sandbox/index';
import { outcomes, type Connector } from '../../src/connectors/sdk';
import { withWorkspaceOn } from '../../src/db/index';
import { applyDeliveryAction } from '../../src/engine/actions';
import { QUEUE_DEFINITIONS } from '../../src/engine/queues';
import { patchPiece } from '../../src/engine/pieces';
import { replaceCredentialSecret } from '../../src/vault/credentials';
import { useTestDatabase } from '../helpers/db';
import { attemptsOf, createHarness, deliveryRow, newPiece, ownerWorkspace, partsOf, runFor, sandboxChannel, stateTrail, step, target, type Harness } from '../engine/harness';

describe('review: queue and partial publish', () => {
  const tdb = useTestDatabase({ queues: true, workerMax: 8, appMax: 4 });
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness(tdb(), { platform: { profileRates: { reliable: {} } } });
  });
  afterAll(async () => {
    await h?.close();
  });

  async function act(ws: string, deliveryId: string, body: Parameters<typeof applyDeliveryAction>[4]) {
    return withWorkspaceOn(h.t.dbs.app, ws, (trx) => applyDeliveryAction(h.engine.core, trx, { workspaceId: ws }, deliveryId, body));
  }

  it('R-QUEUE-0 (control): engine jobs have retries off and ids-only payloads', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'record_key', token: 'queue-check-secret-token' });
    const { deliveryIds } = await newPiece(h, owner, { text: 'queue check', targets: [target(ch)], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    // Prepare and commit jobs are the engine_job rows: read each one while it is outstanding.
    const jobRows: Record<string, unknown>[] = [];
    const queued: unknown[] = [];
    const look = async () => {
      jobRows.push(...(await h.t.dbs.owner.selectFrom('engine_job').selectAll().where('delivery_id', '=', id).execute()));
      queued.push(...(await h.t.dbs.owner.selectFrom('queue_job').select(['queue', 'dedupe_key', 'payload']).where('workspace_id', '=', owner.workspaceId).execute()));
    };
    await h.engine.tick();
    await look();
    await h.engine.drain();
    await h.engine.tick();
    await look();
    await step(h);
    expect((await deliveryRow(h, id)).state).toBe('published');
    // The verify read at +2 min is a timer job: a queue_job row, sent through the job sink.
    h.clock.advance(130_000);
    await h.engine.tick();
    await look();
    await step(h);

    expect(jobRows.map((j) => j.phase)).toEqual(['prepare', 'commit']);
    expect(h.sent.length).toBeGreaterThan(0);
    expect(queued.length).toBeGreaterThan(0);
    // Retries are off for every queue, and no job row has anywhere to count one.
    for (const [name, def] of Object.entries(QUEUE_DEFINITIONS)) expect(def.retryLimit, name).toBe(0);
    const cols = await sql<{ c: string }>`
      select column_name as c from information_schema.columns
      where table_schema = database() and table_name in ('queue_job', 'engine_job')`.execute(h.t.dbs.owner);
    expect(cols.rows.map((r) => r.c).filter((c) => /retry|attempt|fail|tries/i.test(c))).toEqual([]);
    // Ids only.
    const allowed = new Set(['deliveryId', 'token', 'timerId', 'claim', 'credentialId', 'workspaceId']);
    const extraKeys = h.sent.flatMap((j) => Object.keys(j.data).filter((k) => !allowed.has(k)));
    expect(extraKeys).toEqual([]);
    const jobColumns = new Set(['delivery_id', 'workspace_id', 'channel_id', 'phase', 'token', 'enqueued_at', 'stale_at', 'run_at', 'claimed_at', 'claimed_by', 'created_at', 'updated_at']);
    expect(jobRows.flatMap((j) => Object.keys(j).filter((k) => !jobColumns.has(k)))).toEqual([]);
    expect(JSON.stringify([h.sent, jobRows, queued]).includes('queue-check-secret-token')).toBe(false);
  });

  it('R-PARTIAL-1: a delivery with a live part cannot be parked in draft; edits never rewrite a live part', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'record_key', token: 'good-token-1' });
    const chRow = await h.t.dbs.owner.selectFrom('channel').selectAll().where('id', '=', ch).executeTakeFirstOrThrow();
    const credentialId = chRow.credential_id as string;
    const { pieceId, deliveryIds } = await newPiece(h, owner, {
      text: 'thread root',
      targets: [target(ch, { thread: [{ text: 'thread reply', delayAfterPrevSeconds: 120 }] })],
      schedule: { mode: 'now' },
    });
    const id = deliveryIds[0] as string;
    await step(h);
    let parts = await partsOf(h, id);
    expect(parts.map((p) => p.state)).toEqual(['live', 'pending']);

    // The token is revoked before part 2 is due: part 2 fails auth twice -> paused (channel needs_reconnect).
    await replaceCredentialSecret(h.t.dbs.owner, h.vault, { workspaceId: owner.workspaceId, credentialId, secret: { accessToken: 'revoked-token' } });
    await runFor(h, 3 * 60_000, 15_000);
    expect((await deliveryRow(h, id)).state).toBe('paused');

    // Another delivery's long commit occupies the channel (cap 1), so after the reconnect this one waits in ready.
    const other = await newPiece(h, owner, { text: 'other post', targets: [target(ch)], schedule: { mode: 'draft' } });
    const now = h.clock.now();
    await h.t.dbs.owner
      .insertInto('engine_job')
      .values({ delivery_id: other.deliveryIds[0] as string, workspace_id: owner.workspaceId, channel_id: ch, phase: 'commit', token: randomUUID(), enqueued_at: now, stale_at: new Date(now.getTime() + 3600_000) })
      .execute();
    // Reconnect.
    await replaceCredentialSecret(h.t.dbs.owner, h.vault, { workspaceId: owner.workspaceId, credentialId, secret: { accessToken: 'good-token-2' } });
    await h.t.dbs.owner.updateTable('channel').set({ health: 'healthy', health_reason: null }).where('id', '=', ch).execute();
    await h.engine.tick();
    expect((await deliveryRow(h, id)).state).toBe('ready');

    // The person unschedules it (the UI offers "unschedule" for ready).
    let refused = false;
    try {
      await act(owner.workspaceId, id, { action: 'unschedule' });
    } catch {
      refused = true;
    }
    await h.t.dbs.owner.deleteFrom('engine_job').where('delivery_id', '=', other.deliveryIds[0] as string).execute();
    await runFor(h, 2 * 3600_000, 60_000);
    const d = await deliveryRow(h, id);
    const events = await h.t.dbs.owner.selectFrom('event').select(['type']).where('subject_id', '=', id).execute();
    console.info('R-PARTIAL-1/a', JSON.stringify({ refused, state: d.state, reason: d.state_reason, parts: (await partsOf(h, id)).map((p) => p.state), events: events.map((e) => e.type), trail: await stateTrail(h, id) }));
    expect.soft(refused || isSettledState(d.state), 'a delivery with a live part sits in draft 2 h past due: remaining part never sent, nobody told').toBe(true);

    // An edit of the piece now rewrites the live part's row.
    const piece = await h.t.dbs.owner.selectFrom('piece').selectAll().where('id', '=', pieceId).executeTakeFirstOrThrow();
    let editRefused = false;
    try {
      await withWorkspaceOn(h.t.dbs.app, owner.workspaceId, (trx) =>
        patchPiece(h.engine.core, trx, { workspaceId: owner.workspaceId }, pieceId, { expectedContentVersion: piece.content_version, text: 'thread root (edited)' }),
      );
    } catch {
      editRefused = true;
    }
    parts = await partsOf(h, id);
    const attempts = await attemptsOf(h, id);
    console.info('R-PARTIAL-1/b', JSON.stringify({ editRefused, parts: parts.map((p) => ({ seq: p.seq, state: p.state, platformId: p.platform_id })), attempts: attempts.map((a) => `${a.seq}:${a.outcome}`) }));
    expect.soft(parts[0]?.state, 'the live part 1 row was reset by an edit (recorded success changed)').toBe('live');
  });
});

describe('review: I6 permalink', () => {
  const tdb = useTestDatabase({ queues: true, workerMax: 8, appMax: 4 });
  let h: Harness;
  const noPermalink: Connector = {
    ...sandboxConnector,
    async commit(ctx, part, settings, ref, key) {
      const o = await sandboxConnector.commit(ctx, part, settings as Parameters<typeof sandboxConnector.commit>[2], ref, key);
      return o.outcome === 'accepted' ? outcomes.accepted(o.platformId) : o;
    },
  } as Connector;
  beforeAll(async () => {
    h = await createHarness(tdb(), { connectors: { sandbox: noPermalink } });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('R-I6-1: accepted without a permalink when the manifest says permalink is required', async () => {
    expect(sandboxConnector.manifest.permalink).toBe('required');
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'record_key' });
    const { deliveryIds } = await newPiece(h, owner, { text: 'no permalink', targets: [target(ch)], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    await step(h);
    const rows = await h.t.dbs.owner.selectFrom('attempt').innerJoin('part', 'part.id', 'attempt.part_id').select(['attempt.outcome', 'attempt.platform_id', 'attempt.permalink']).where('part.delivery_id', '=', id).execute();
    const d = await deliveryRow(h, id);
    console.info('R-I6-1', JSON.stringify({ state: d.state, attempts: rows }));
    const acceptedWithoutPermalink = rows.filter((r) => r.outcome === 'accepted' && !r.permalink);
    expect(acceptedWithoutPermalink, 'I6: accepted requires a permalink unless the manifest says the platform has none').toEqual([]);
  });
});
