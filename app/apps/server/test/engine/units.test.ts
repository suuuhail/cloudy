/**
 * Engine building blocks against a temp database: rate buckets (bucket / rolling / calendar,
 * all-or-nothing, blocked_until), the projector (digest, cursor, gaps), pre-due check planning,
 * the guarded transition helper and evidence scrubbing.
 */
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { TransitionError } from '@cloudclipp/shared';
import { edb } from '../../src/engine/db';
import { emitEvent } from '../../src/events/index';
import { describeEvent, projectPendingEvents } from '../../src/events/projector';
import { planPrecheck } from '../../src/engine/precheck';
import { blockBuckets, calendarWindow, takeTokens, type BucketRef } from '../../src/engine/rate';
import { safeEvidence } from '../../src/engine/reconcile';
import { transition } from '../../src/engine/transition';
import { useTestDatabase } from '../helpers/db';
import { addMember, createUser, createWorkspace } from '../helpers/fixtures';

const tdb = useTestDatabase();

const T0 = new Date('2026-11-11T09:00:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);

function ref(scopeKey: string, def: BucketRef['def']): BucketRef {
  return { scopeKey, def };
}

async function take(refs: BucketRef[], now: Date) {
  const db = edb(tdb().dbs.worker);
  return db.transaction().execute((trx) => takeTokens(trx, refs, now));
}

describe('rate buckets', () => {
  it('token bucket refills evenly over its window', async () => {
    const r = ref('chan:a:publish', { scope: 'channel', op: 'publish', kind: 'bucket', capacity: 2, windowSeconds: 60 });
    expect((await take([r], at(0))).ok).toBe(true);
    expect((await take([r], at(0))).ok).toBe(true);
    const refused = await take([r], at(0));
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.retryAt.getTime()).toBe(at(30_000).getTime());
    expect((await take([r], at(30_000))).ok).toBe(true);
  });

  it('rolling window counts uses in the last window', async () => {
    const r = ref('chan:b:publish', { scope: 'channel', op: 'publish', kind: 'rolling', capacity: 2, windowSeconds: 3600 });
    expect((await take([r], at(0))).ok).toBe(true);
    expect((await take([r], at(10 * 60_000))).ok).toBe(true);
    const refused = await take([r], at(20 * 60_000));
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.retryAt.getTime()).toBe(at(3600_000 + 1).getTime());
    expect((await take([r], at(3600_000 + 1))).ok).toBe(true);
  });

  it('calendar window resets at midnight in its time zone', async () => {
    const w = calendarWindow(T0, 86_400, 'America/Los_Angeles');
    expect(w.start.toISOString()).toBe('2026-11-11T08:00:00.000Z');
    expect(w.end.toISOString()).toBe('2026-11-12T08:00:00.000Z');
    // DST: the day after the spring-forward change starts at 07:00Z.
    expect(calendarWindow(new Date('2027-03-15T12:00:00Z'), 86_400, 'America/Los_Angeles').start.toISOString()).toBe('2027-03-15T07:00:00.000Z');
    const r = ref('app:y:upload', { scope: 'app', op: 'upload', kind: 'calendar', capacity: 1, windowSeconds: 86_400, resetTz: 'America/Los_Angeles' });
    expect((await take([r], at(0))).ok).toBe(true);
    const refused = await take([r], at(60_000));
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.retryAt.toISOString()).toBe('2026-11-12T08:00:00.000Z');
    expect((await take([r], new Date('2026-11-12T08:00:00.000Z'))).ok).toBe(true);
  });

  it('takes all or nothing, and honours blocked_until', async () => {
    const a = ref('chan:c:publish', { scope: 'channel', op: 'publish', kind: 'bucket', capacity: 5, windowSeconds: 60 });
    const b = ref('app:c:units', { scope: 'app', op: 'units', kind: 'calendar', capacity: 1, windowSeconds: 86_400 });
    expect((await take([a, b], at(0))).ok).toBe(true);
    expect((await take([a, b], at(0))).ok).toBe(false);
    const row = await tdb().dbs.owner.selectFrom('rate_bucket').select(['tokens']).where('scope_key', '=', a.scopeKey).executeTakeFirstOrThrow();
    expect(Number(row.tokens)).toBe(4); // the refused take left bucket a untouched
    const db = edb(tdb().dbs.worker);
    await blockBuckets(db, [a], at(90_000), at(0));
    const blocked = await take([a], at(1000));
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.retryAt.getTime()).toBe(at(90_000).getTime());
  });
});

describe('projector', () => {
  it('describes events, collapses missed digests and projects once per user', async () => {
    expect(describeEvent({ type: 'delivery.published', payload: { permalink: 'https://x' } }, { channelName: 'Main' })).toMatchObject({ title: 'Published on Main', body: 'https://x', level: 'success' });
    // The pretend platform's addresses lead nowhere.
    expect(describeEvent({ type: 'delivery.published', payload: { permalink: 'https://sandbox.invalid/p/1' } }, { channelName: 'Demo' })).toMatchObject({ title: 'Published on Demo', body: 'It is in the Sandbox feed.' });
    expect(describeEvent({ type: 'delivery.scheduled', payload: {} })).toBeNull();
    expect(describeEvent({ type: 'delivery.missed', payload: { digestId: 'd', digestFirst: false } })).toBeNull();
    expect(describeEvent({ type: 'delivery.missed', payload: { digestId: 'd', digestFirst: true, digestSize: 7 } })?.title).toBe('7 posts were missed');

    const t = tdb();
    const ws = await createWorkspace(t.dbs.owner);
    const user = await createUser(t.dbs.owner);
    await addMember(t.dbs.owner, ws, user);
    await t.dbs.worker.transaction().execute(async (trx) => {
      await emitEvent(trx, { type: 'delivery.failed', subjectKind: 'delivery', subjectId: null, workspaceId: ws, payload: { reason: 'nope' } });
      await emitEvent(trx, { type: 'delivery.scheduled', subjectKind: 'delivery', subjectId: null, workspaceId: ws });
    });
    // A rolled-back event leaves a permanent gap in seq.
    await t.dbs.worker
      .transaction()
      .execute(async (trx) => {
        await emitEvent(trx, { type: 'delivery.failed', subjectKind: 'delivery', subjectId: null, workspaceId: ws });
        throw new Error('rollback');
      })
      .catch(() => undefined);
    await t.dbs.worker.transaction().execute((trx) => emitEvent(trx, { type: 'delivery.needs_review', subjectKind: 'delivery', subjectId: null, workspaceId: ws }));
    expect(await projectPendingEvents(t.dbs.worker, { gapWaitMs: 0 })).toBe(3);
    expect(await projectPendingEvents(t.dbs.worker, { gapWaitMs: 0 })).toBe(0);
    const notes = await t.dbs.owner.selectFrom('notification').select(['title', 'level']).where('workspace_id', '=', ws).orderBy('created_at').execute();
    expect(notes.map((n) => n.level).sort()).toEqual(['error', 'warning']);
  });

  it('refuses secret-looking event payload keys', async () => {
    const t = tdb();
    const ws = await createWorkspace(t.dbs.owner);
    await expect(
      t.dbs.worker.transaction().execute((trx) => emitEvent(trx, { type: 'delivery.failed', subjectKind: 'delivery', subjectId: null, workspaceId: ws, payload: { evidence: { access_token: 'x' } } })),
    ).rejects.toThrow(/secrets/);
    expect(safeEvidence({ ok: 'yes', token: 'abc', nested: { refreshToken: 'r', text: 'Bearer abcdef' } })).toEqual({ ok: 'yes', nested: { text: 'Bearer [redacted]' } });
  });
});

describe('pre-due checks and transitions', () => {
  it('plans T-24 h, T-1 h (warn) and the T-30 min gate', () => {
    const due = at(48 * 3600_000);
    expect(planPrecheck(due, T0)).toMatchObject({ stage: 'warn', runAt: at(24 * 3600_000) });
    expect(planPrecheck(due, at(30 * 3600_000))).toMatchObject({ stage: 'warn', runAt: at(47 * 3600_000) });
    expect(planPrecheck(due, at(47 * 3600_000 + 1))).toMatchObject({ stage: 'gate', runAt: at(48 * 3600_000 - 1800_000) });
    expect(planPrecheck(due, at(48 * 3600_000 - 600_000))).toMatchObject({ stage: 'gate' });
    expect(planPrecheck(due, at(48 * 3600_000 - 30_000))).toBeNull();
  });

  it('the transition helper refuses unlisted pairs and loses races without writing', async () => {
    const t = tdb();
    const ws = await createWorkspace(t.dbs.owner);
    const fake = { id: '00000000-0000-4000-8000-000000000001', workspace_id: ws, state: 'draft' as const, piece_id: '00000000-0000-4000-8000-000000000002', channel_id: '00000000-0000-4000-8000-000000000003' };
    const db = edb(t.dbs.worker);
    await expect(transition(db, { delivery: fake, to: 'published', trigger: 'all_parts_live', actor: 'engine', reason: 'x', anyPartLive: true, at: T0 })).rejects.toBeInstanceOf(TransitionError);
    // Listed, but the row does not exist / is not in that state: nothing is written.
    expect(await transition(db, { delivery: { ...fake }, to: 'scheduled', trigger: 'schedule', actor: 'user', reason: 'x', anyPartLive: false, at: T0 })).toBe(false);
    const n = await sql<{ n: number }>`select count(*) as n from delivery_state_change`.execute(t.dbs.owner);
    expect(Number(n.rows[0]?.n)).toBe(0);
  });
});
