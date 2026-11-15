/**
 * Schema guarantees, through the app's own pool and types: composite foreign keys, the attempt
 * ledger rules (engine.md §8 I1-I6, I10), the append-only logs, who may become a user (ADR 0009), and
 * the columns the database computes. On Postgres some of these were role privileges or row-level
 * security; on MariaDB they are triggers, keys and constraints, and each refusal is recognised by
 * its error number (src/db/errors.ts).
 *
 * The same rules are tested below the pool in test/mariadb/schema.test.ts. The outbox writer
 * (emitEvent) has its tests in test/integration/events-outbox.test.ts.
 *
 * The last block proves the ledger rules case by case rather than by one example each: every
 * pair of outcomes against the transition table, each identity column, I4 after either kind of
 * success, the I3 key itself, every way out of `live`, and the maintenance override on each
 * trigger that has one. (With one example per rule, a migration that weakened a rule in a case
 * the example did not touch went unnoticed: 12 of 64 such changes left every test green.)
 */
import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import { constraintOf, isCheckViolation, isDuplicateKey, isForeignKeyViolation, isSignal } from '../../src/db/errors';
import { databaseInfoOf, type DedicatedConnection } from '../../src/db/pool';
import { toJson } from '../../src/db/index';
import type { DB } from '../../src/db/types';
import { useTestDatabase } from '../helpers/db';
import { createUser, createWorkspace } from '../helpers/rows';

const tdb = useTestDatabase();

async function seedDelivery(owner: Kysely<DB>, workspaceId: string) {
  const channel = await owner
    .insertInto('channel')
    .values({ workspace_id: workspaceId, connector_id: 'sandbox', external_id: randomUUID(), display_name: 'Sandbox' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const piece = await owner.insertInto('piece').values({ workspace_id: workspaceId, base_text: 'hello' }).returning('id').executeTakeFirstOrThrow();
  const now = new Date();
  const delivery = await owner
    .insertInto('delivery')
    .values({ workspace_id: workspaceId, piece_id: piece.id, channel_id: channel.id, occurrence_at: now, prepare_at: now, due_at: now, state: 'scheduled' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const part = await owner.insertInto('part').values({ workspace_id: workspaceId, delivery_id: delivery.id, seq: 1 }).returning('id').executeTakeFirstOrThrow();
  return { channelId: channel.id, pieceId: piece.id, deliveryId: delivery.id, partId: part.id };
}

function attemptValues(workspaceId: string, partId: string, attemptNo: number) {
  return {
    workspace_id: workspaceId,
    part_id: partId,
    attempt_no: attemptNo,
    idem_key: `cc:${partId}`,
    deadline_at: new Date(Date.now() + 30_000),
  };
}

/** The error a statement is refused with. */
async function refused(run: Promise<unknown>): Promise<Error> {
  const err = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err, 'expected the database to refuse this').toBeInstanceOf(Error);
  return err as Error;
}

describe('tenancy by keys', () => {
  it('composite foreign keys stop a row pointing into another workspace', async () => {
    const { dbs } = tdb();
    const a = await createWorkspace(dbs.owner);
    const b = await createWorkspace(dbs.owner);
    const sb = await seedDelivery(dbs.owner, b);
    const pieceA = await dbs.owner.insertInto('piece').values({ workspace_id: a }).returning('id').executeTakeFirstOrThrow();
    const now = new Date();
    const err = await refused(
      dbs.app
        .insertInto('delivery')
        .values({ workspace_id: a, piece_id: pieceA.id, channel_id: sb.channelId, occurrence_at: now, prepare_at: now, due_at: now })
        .execute(),
    );
    expect(err.message).toMatch(/foreign key/);
    expect(isForeignKeyViolation(err)).toBe(true);
    expect(constraintOf(err)).toBe('delivery_channel_fk');
    // The same row inside its own workspace is fine.
    await dbs.app.insertInto('delivery').values({ workspace_id: b, piece_id: sb.pieceId, channel_id: sb.channelId, occurrence_at: new Date(now.getTime() + 1), prepare_at: now, due_at: now }).execute();
  });
});

describe('attempt ledger', () => {
  it('allows one open attempt per part (I2) and one success (I3, I4, I6)', async () => {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner);
    const { partId } = await seedDelivery(dbs.owner, ws);
    const w = dbs.worker;
    const mine = (id: string) => w.updateTable('attempt').where('workspace_id', '=', ws).where('id', '=', id);

    const first = await w.insertInto('attempt').values(attemptValues(ws, partId, 1)).returning(['id', 'outcome', 'open_part_id', 'won_part_id']).executeTakeFirstOrThrow();
    expect(first).toMatchObject({ outcome: 'dispatching', open_part_id: partId, won_part_id: null });
    const second = await refused(w.insertInto('attempt').values(attemptValues(ws, partId, 2)).execute());
    expect(second.message).toMatch(/attempt_one_open_per_part_uq/);
    expect(isDuplicateKey(second)).toBe(true);
    expect(constraintOf(second)).toBe('attempt_one_open_per_part_uq');

    // I6: accepted needs a platform id
    const noId = await refused(mine(first.id).set({ outcome: 'accepted' }).execute());
    expect(noId.message).toMatch(/attempt_accepted_has_id_ck/);
    expect(isCheckViolation(noId)).toBe(true);
    expect(constraintOf(noId)).toBe('attempt_accepted_has_id_ck');
    await mine(first.id).set({ outcome: 'accepted', platform_id: 'p-1', resolved_at: new Date() }).execute();
    const won = await w.selectFrom('attempt').select(['open_part_id', 'won_part_id']).where('workspace_id', '=', ws).where('id', '=', first.id).executeTakeFirstOrThrow();
    expect(won).toEqual({ open_part_id: null, won_part_id: partId });

    // I4: nothing is committed again after a success
    const after = await refused(w.insertInto('attempt').values(attemptValues(ws, partId, 2)).execute());
    expect(after.message).toMatch(/I4/);
    expect(isSignal(after)).toBe(true);
    // closed outcomes never change; platform ids never change (I10)
    expect((await refused(mine(first.id).set({ outcome: 'rejected' }).execute())).message).toMatch(/not allowed/);
    expect((await refused(mine(first.id).set({ platform_id: 'p-2' }).execute())).message).toMatch(/immutable/);
    expect((await refused(mine(first.id).set({ idem_key: 'other' }).execute())).message).toMatch(/identity columns are immutable/);
    // a missing permalink may be filled later
    await mine(first.id).set({ permalink: 'https://example.com/p-1' }).execute();
  });

  it('only lets unknown attempts be reconciled, and new attempts start as dispatching (I1, I5)', async () => {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner);
    const { partId } = await seedDelivery(dbs.owner, ws);
    const w = dbs.worker;
    const mine = (id: string) => w.updateTable('attempt').where('workspace_id', '=', ws).where('id', '=', id);
    const born = await refused(w.insertInto('attempt').values({ ...attemptValues(ws, partId, 1), outcome: 'accepted', platform_id: 'x' }).execute());
    expect(born.message).toMatch(/I1/);
    expect(isSignal(born)).toBe(true);

    const a1 = await w.insertInto('attempt').values(attemptValues(ws, partId, 1)).returning('id').executeTakeFirstOrThrow();
    expect((await refused(mine(a1.id).set({ outcome: 'reconciled_absent' }).execute())).message).toMatch(/not allowed/);
    await mine(a1.id).set({ outcome: 'unknown', error_kind: 'outcome_unknown' }).execute();
    // I5: still open, so no new attempt
    expect((await refused(w.insertInto('attempt').values(attemptValues(ws, partId, 2)).execute())).message).toMatch(/attempt_one_open_per_part_uq/);
    await mine(a1.id).set({ outcome: 'reconciled_absent', resolved_at: new Date() }).execute();
    const a2 = await w.insertInto('attempt').values(attemptValues(ws, partId, 2)).returning('attempt_no').executeTakeFirstOrThrow();
    expect(a2.attempt_no).toBe(2);
  });

  it('is never deleted: a trigger refuses, whichever handle asks', async () => {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner);
    const { partId } = await seedDelivery(dbs.owner, ws);
    await dbs.worker.insertInto('attempt').values(attemptValues(ws, partId, 1)).execute();
    for (const db of [dbs.worker, dbs.app, dbs.owner]) {
      const err = await refused(db.deleteFrom('attempt').where('workspace_id', '=', ws).where('part_id', '=', partId).execute());
      expect(err.message).toMatch(/never deleted/);
      expect(isSignal(err)).toBe(true);
    }
    // Nor through its part.
    const viaPart = await refused(dbs.worker.deleteFrom('part').where('workspace_id', '=', ws).where('id', '=', partId).execute());
    expect(isForeignKeyViolation(viaPart)).toBe(true);
    expect(constraintOf(viaPart)).toBe('attempt_part_fk');
    expect(await dbs.owner.selectFrom('attempt').select('attempt_no').where('part_id', '=', partId).execute()).toEqual([{ attempt_no: 1 }]);
  });

  it('a part keeps what it recorded (I10)', async () => {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner);
    const { partId } = await seedDelivery(dbs.owner, ws);
    const mine = () => dbs.worker.updateTable('part').where('workspace_id', '=', ws).where('id', '=', partId);
    await mine().set({ state: 'live', platform_id: 'post-9', prepared_ref: toJson({ container: 'c-1' }) }).execute();
    expect((await refused(mine().set({ state: 'pending' }).execute())).message).toMatch(/live part stays live/);
    expect((await refused(mine().set({ platform_id: 'post-10' }).execute())).message).toMatch(/immutable/);
    const part = await dbs.worker.selectFrom('part').select(['state', 'platform_id', 'prepared_ref']).where('workspace_id', '=', ws).where('id', '=', partId).executeTakeFirstOrThrow();
    expect(part).toEqual({ state: 'live', platform_id: 'post-9', prepared_ref: { container: 'c-1' } });
  });
});

describe('append-only logs', () => {
  it('the outbox and the state-change log cannot be changed or deleted', async () => {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner);
    const { deliveryId } = await seedDelivery(dbs.owner, ws);
    const event = await dbs.worker
      .insertInto('event')
      .values({ workspace_id: ws, type: 'delivery.scheduled', subject_kind: 'delivery', subject_id: deliveryId, payload: toJson({ state: 'scheduled' }) })
      .returning(['id', 'seq', 'payload'])
      .executeTakeFirstOrThrow();
    expect(event.payload).toEqual({ state: 'scheduled' });
    const next = await dbs.worker.insertInto('event').values({ workspace_id: ws, type: 'delivery.published', subject_kind: 'delivery', subject_id: deliveryId }).returning(['seq', 'payload']).executeTakeFirstOrThrow();
    expect(next.seq).toBeGreaterThan(event.seq);
    expect(next.payload).toEqual({});

    const update = await refused(dbs.app.updateTable('event').set({ payload: toJson({}) }).where('workspace_id', '=', ws).execute());
    expect(update.message).toMatch(/append-only/);
    expect(isSignal(update)).toBe(true);
    expect((await refused(dbs.app.deleteFrom('event').where('workspace_id', '=', ws).execute())).message).toMatch(/append-only/);

    // The history of a delivery: seq gives the order even when the instants are equal.
    const at = new Date();
    for (const [from, to] of [
      ['draft', 'scheduled'],
      ['scheduled', 'preparing'],
      ['preparing', 'ready'],
    ] as const) {
      await dbs.worker.insertInto('delivery_state_change').values({ workspace_id: ws, delivery_id: deliveryId, from_state: from, to_state: to, actor: 'engine', at }).execute();
    }
    const trail = await dbs.worker.selectFrom('delivery_state_change').select(['seq', 'to_state']).where('workspace_id', '=', ws).where('delivery_id', '=', deliveryId).orderBy('seq').execute();
    expect(trail.map((r) => r.to_state)).toEqual(['scheduled', 'preparing', 'ready']);
    expect(trail.map((r) => r.seq)).toEqual([...trail.map((r) => r.seq)].sort((x, y) => x - y));
    expect((await refused(dbs.worker.updateTable('delivery_state_change').set({ reason: 'edited' }).where('workspace_id', '=', ws).execute())).message).toMatch(/append-only/);
    expect((await refused(dbs.worker.deleteFrom('delivery_state_change').where('workspace_id', '=', ws).execute())).message).toMatch(/append-only/);
  });

  it('only a connection that says it is the maintenance job may prune them: a connection of its own, closed afterwards', async () => {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner);
    const event = await dbs.owner.insertInto('event').values({ workspace_id: ws, type: 'delivery.failed', subject_kind: 'delivery' }).returning('id').executeTakeFirstOrThrow();
    // Never on a pooled connection: one missed reset would leave a session in the pool on which
    // the logs can be deleted. A dedicated connection takes the override with it when it closes.
    const maintenance = await databaseInfoOf(dbs.owner).openDedicated();
    try {
      await maintenance.run("SET @cloudy_maintenance = 'on'");
      expect((await maintenance.run('DELETE FROM event WHERE workspace_id = ? AND id = ?', [ws, event.id])).affectedRows).toBe(1);
    } finally {
      await maintenance.close();
    }
    const again = await dbs.owner.insertInto('event').values({ workspace_id: ws, type: 'delivery.failed', subject_kind: 'delivery' }).returning('id').executeTakeFirstOrThrow();
    for (const db of [dbs.owner, dbs.app, dbs.worker]) {
      expect((await refused(db.deleteFrom('event').where('workspace_id', '=', ws).where('id', '=', again.id).execute())).message).toMatch(/append-only/);
    }
  });
});

describe('the owner and invited users (ADR 0009)', () => {
  it('refuses a second user without an invite unless the test override is set, and the override does not stay switched on', async () => {
    const { dbs } = tdb();
    const plain = () =>
      dbs.app
        .insertInto('user')
        .values({ id: randomUUID().replace(/-/g, ''), name: 'x', email: `${randomUUID()}@example.com`, emailVerified: false, image: null })
        .execute();
    await plain(); // the first plain insert becomes the owner
    const slot = await dbs.owner.selectFrom('install_owner').selectAll().execute();
    expect(slot).toHaveLength(1);
    expect(slot[0]?.slot).toBe(1);

    const second = await refused(plain());
    expect(second.message).toMatch(/needs an invite/);
    expect(isSignal(second)).toBe(true);

    // The test helper adds a user past the rule, on one connection, for one insert.
    const extra = await createUser(dbs.owner);
    const user = await dbs.owner.selectFrom('user').select(['id', 'emailVerified', 'createdAt']).where('id', '=', extra).executeTakeFirstOrThrow();
    expect(user.emailVerified).toBe(false);
    expect(user.createdAt).toBeInstanceOf(Date);
    // Every pooled connection still enforces the rule afterwards.
    const after = await Promise.all(Array.from({ length: 8 }, () => refused(plain())));
    for (const err of after) expect(err.message).toMatch(/needs an invite/);
    expect(await dbs.owner.selectFrom('install_owner').select('slot').execute()).toHaveLength(1);
  });

  it('accepts a new user only with an open invite claimed for that email, and records the use', async () => {
    const { dbs } = tdb();
    // The owner (another test of this file may have made one already).
    await dbs.app
      .insertInto('user')
      .values({ id: randomUUID().replace(/-/g, ''), name: 'owner', email: `${randomUUID()}@example.com`, emailVerified: false, image: null })
      .execute()
      .catch(() => undefined);
    const ownerRow = await dbs.owner.selectFrom('install_owner').select('user_id').executeTakeFirstOrThrow();
    const now = Date.now();
    const invite = async (o: { claimEmail: string | null; claimedAgoMs?: number; expiresInMs?: number; revoked?: boolean; used?: boolean }) => {
      const row = await dbs.owner
        .insertInto('invite')
        .values({
          code_hash: randomUUID().replace(/-/g, '').repeat(2),
          created_by: ownerRow.user_id,
          expires_at: new Date(now + (o.expiresInMs ?? 7 * 86_400_000)),
          claimed_at: o.claimEmail === null ? null : new Date(now - (o.claimedAgoMs ?? 1000)),
          claim_email: o.claimEmail,
          used_at: o.used ? new Date(now - 1000) : null,
          revoked_at: o.revoked ? new Date(now - 1000) : null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    };
    const insert = (email: string) =>
      dbs.app.insertInto('user').values({ id: randomUUID().replace(/-/g, ''), name: 'guest', email, emailVerified: false, image: null }).execute();

    // Not one of these lets an account in: unclaimed, claimed for another email, claimed too long
    // ago, expired, revoked, already used.
    const email = `${randomUUID()}@example.com`;
    await invite({ claimEmail: null });
    await invite({ claimEmail: `${randomUUID()}@example.com` });
    await invite({ claimEmail: email, claimedAgoMs: 11 * 60_000 });
    await invite({ claimEmail: email, expiresInMs: -1000 });
    await invite({ claimEmail: email, revoked: true });
    await invite({ claimEmail: email, used: true });
    const err = await refused(insert(email));
    expect(isSignal(err)).toBe(true);
    expect(err.message).toMatch(/needs an invite/);

    // An open invite claimed for this email a moment ago: the account is created and the invite used.
    const good = await invite({ claimEmail: email });
    await insert(email);
    const user = await dbs.owner.selectFrom('user').select('id').where('email', '=', email).executeTakeFirstOrThrow();
    const used = await dbs.owner.selectFrom('invite').select(['used_at', 'used_by']).where('id', '=', good).executeTakeFirstOrThrow();
    expect(used.used_by).toBe(user.id);
    expect(used.used_at).toBeInstanceOf(Date);
    // The owner did not change, and the used invite cannot let in another account with this email.
    expect((await dbs.owner.selectFrom('install_owner').select('user_id').executeTakeFirstOrThrow()).user_id).toBe(ownerRow.user_id);
    await dbs.owner.deleteFrom('user').where('id', '=', user.id).execute();
    const again = await refused(insert(email));
    expect(again.message).toMatch(/needs an invite/);
  });
});

describe('computed columns', () => {
  it('one live channel per platform account; the same account again once removed', async () => {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner);
    const add = (name: string) =>
      dbs.app.insertInto('channel').values({ workspace_id: ws, connector_id: 'instagram', external_id: 'acct-1', display_name: name }).returning(['id', 'live_external_id']).executeTakeFirstOrThrow();
    const first = await add('A');
    expect(first.live_external_id).toBe('acct-1');
    const dup = await refused(add('B'));
    expect(isDuplicateKey(dup)).toBe(true);
    expect(constraintOf(dup)).toBe('channel_external_live_uq');
    await dbs.app.updateTable('channel').set({ deleted_at: new Date() }).where('workspace_id', '=', ws).where('id', '=', first.id).execute();
    const removed = await dbs.app.selectFrom('channel').select(['live_external_id', 'updated_at', 'created_at']).where('workspace_id', '=', ws).where('id', '=', first.id).executeTakeFirstOrThrow();
    expect(removed.live_external_id).toBeNull();
    expect(removed.updated_at.getTime()).toBeGreaterThanOrEqual(removed.created_at.getTime());
    expect((await add('C')).live_external_id).toBe('acct-1');
    // A computed column cannot be written, by SQL either.
    const write = await refused(sql`update channel set live_external_id = 'x' where workspace_id = ${ws}`.execute(dbs.app));
    expect(write.message).toMatch(/generated|virtual|computed/i);
  });
});

describe('the ledger rules, case by case (finding TEST-1)', () => {
  const OUTCOMES = ['dispatching', 'not_sent', 'rejected', 'accepted', 'unknown', 'reconciled_found', 'reconciled_absent'] as const;
  type Outcome = (typeof OUTCOMES)[number];
  /** engine.md §8: the only outcome changes there are. */
  const ALLOWED: ReadonlySet<string> = new Set([
    'dispatching -> not_sent',
    'dispatching -> rejected',
    'dispatching -> accepted',
    'dispatching -> unknown',
    'unknown -> reconciled_found',
    'unknown -> reconciled_absent',
  ]);
  /** How to get an attempt to each outcome, from dispatching. */
  const PATH: Record<Outcome, Outcome[]> = {
    dispatching: [],
    not_sent: ['not_sent'],
    rejected: ['rejected'],
    accepted: ['accepted'],
    unknown: ['unknown'],
    reconciled_found: ['unknown', 'reconciled_found'],
    reconciled_absent: ['unknown', 'reconciled_absent'],
  };

  /** A workspace with one delivery; `newPart()` adds a part to it. */
  async function ledger() {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner);
    const seeded = await seedDelivery(dbs.owner, ws);
    let seq = 1;
    const newPart = async (): Promise<string> => (await dbs.owner.insertInto('part').values({ workspace_id: ws, delivery_id: seeded.deliveryId, seq: ++seq }).returning('id').executeTakeFirstOrThrow()).id;
    const setOutcome = (attemptId: string, outcome: Outcome) =>
      dbs.worker
        .updateTable('attempt')
        // I6 wants a platform id with `accepted`; a found post has one too.
        .set(outcome === 'accepted' || outcome === 'reconciled_found' ? { outcome, platform_id: `post-${attemptId}` } : { outcome })
        .where('workspace_id', '=', ws)
        .where('id', '=', attemptId)
        .executeTakeFirst();
    /** A new attempt on a new part, walked to `outcome`. */
    const attemptAt = async (outcome: Outcome, partId?: string, attemptNo = 1): Promise<{ id: string; partId: string }> => {
      const part = partId ?? (await newPart());
      const row = await dbs.worker.insertInto('attempt').values(attemptValues(ws, part, attemptNo)).returning('id').executeTakeFirstOrThrow();
      for (const step of PATH[outcome]) expect((await setOutcome(row.id, step)).numUpdatedRows).toBe(1n);
      return { id: row.id, partId: part };
    };
    const outcomeOf = async (attemptId: string): Promise<string> => (await dbs.owner.selectFrom('attempt').select('outcome').where('id', '=', attemptId).executeTakeFirstOrThrow()).outcome;
    return { dbs, ws, seeded, newPart, setOutcome, attemptAt, outcomeOf };
  }

  it('outcomes: of the 42 changes between two different outcomes, exactly the 6 of the transition table are allowed', async () => {
    const l = await ledger();
    const allowed: string[] = [];
    for (const from of OUTCOMES) {
      for (const to of OUTCOMES) {
        if (from === to) continue;
        const attempt = await l.attemptAt(from);
        const change = `${from} -> ${to}`;
        const err = await l.setOutcome(attempt.id, to).then(
          () => null,
          (e: unknown) => e as Error,
        );
        if (err === null) {
          allowed.push(change);
          expect(await l.outcomeOf(attempt.id), change).toBe(to);
        } else {
          expect(isSignal(err), `${change}: ${err.message}`).toBe(true);
          expect(err.message, change).toMatch(/this outcome change is not allowed/);
          expect(await l.outcomeOf(attempt.id), change).toBe(from);
        }
      }
    }
    expect(allowed.sort()).toEqual([...ALLOWED].sort());
    // Setting an outcome to what it already is changes nothing and is not refused.
    for (const same of OUTCOMES) {
      const attempt = await l.attemptAt(same);
      expect((await l.dbs.worker.updateTable('attempt').set({ outcome: same, message: 'note' }).where('workspace_id', '=', l.ws).where('id', '=', attempt.id).executeTakeFirst()).numUpdatedRows, same).toBe(1n);
    }
  });

  it('identity: none of the five identity columns of an attempt can change, in any outcome', async () => {
    const l = await ledger();
    const otherWorkspace = await createWorkspace(l.dbs.owner);
    const otherPart = await l.newPart();
    for (const outcome of ['dispatching', 'unknown', 'rejected'] as const) {
      const attempt = await l.attemptAt(outcome);
      const before = await l.dbs.owner.selectFrom('attempt').select(['workspace_id', 'part_id', 'attempt_no', 'idem_key', 'dispatched_at']).where('id', '=', attempt.id).executeTakeFirstOrThrow();
      const changes: Record<string, object> = {
        workspace_id: { workspace_id: otherWorkspace },
        part_id: { part_id: otherPart },
        attempt_no: { attempt_no: 2 },
        idem_key: { idem_key: 'cc:another-key' },
        dispatched_at: { dispatched_at: new Date(before.dispatched_at.getTime() - 1000) },
      };
      expect(Object.keys(changes)).toHaveLength(5);
      for (const [column, set] of Object.entries(changes)) {
        const err = await refused(l.dbs.worker.updateTable('attempt').set(set).where('workspace_id', '=', l.ws).where('id', '=', attempt.id).execute());
        expect(isSignal(err), `${outcome} ${column}: ${err.message}`).toBe(true);
        expect(err.message, `${outcome} ${column}`).toMatch(/identity columns are immutable/);
      }
      expect(await l.dbs.owner.selectFrom('attempt').select(['workspace_id', 'part_id', 'attempt_no', 'idem_key', 'dispatched_at']).where('id', '=', attempt.id).executeTakeFirstOrThrow()).toEqual(before);
    }
    // A platform id, once recorded, never changes or goes away; a missing permalink may be filled in.
    const won = await l.attemptAt('accepted');
    for (const platform_id of ['another-post', null]) {
      const err = await refused(l.dbs.worker.updateTable('attempt').set({ platform_id }).where('workspace_id', '=', l.ws).where('id', '=', won.id).execute());
      expect(err.message).toMatch(/platform_id is immutable once recorded/);
    }
    expect((await l.dbs.worker.updateTable('attempt').set({ permalink: 'https://example.com/p/1' }).where('workspace_id', '=', l.ws).where('id', '=', won.id).executeTakeFirst()).numUpdatedRows).toBe(1n);
  });

  it('I1 and I4: a new attempt starts as dispatching, and none is opened after a success of either kind', async () => {
    const l = await ledger();
    // I1: every other starting outcome is refused.
    for (const outcome of OUTCOMES.filter((o) => o !== 'dispatching')) {
      const part = await l.newPart();
      const err = await refused(l.dbs.worker.insertInto('attempt').values({ ...attemptValues(l.ws, part, 1), outcome, platform_id: 'p' }).execute());
      expect(isSignal(err), `${outcome}: ${err.message}`).toBe(true);
      expect(err.message, outcome).toMatch(/must start as dispatching \(I1\)/);
    }
    // I4: after `accepted` and after `reconciled_found` alike.
    for (const success of ['accepted', 'reconciled_found'] as const) {
      const won = await l.attemptAt(success);
      const err = await refused(l.dbs.worker.insertInto('attempt').values(attemptValues(l.ws, won.partId, 2)).execute());
      expect(isSignal(err), `${success}: ${err.message}`).toBe(true);
      expect(err.message, success).toMatch(/already has a successful attempt \(I4\)/);
      expect(await l.dbs.owner.selectFrom('attempt').select('attempt_no').where('part_id', '=', won.partId).execute()).toEqual([{ attempt_no: 1 }]);
    }
    // After an attempt that ended without success, the next one opens.
    for (const ended of ['not_sent', 'rejected', 'reconciled_absent'] as const) {
      const lost = await l.attemptAt(ended);
      await l.dbs.worker.insertInto('attempt').values(attemptValues(l.ws, lost.partId, 2)).execute();
    }
    // I2: and never a second one while one is open, in either open outcome.
    for (const open of ['dispatching', 'unknown'] as const) {
      const first = await l.attemptAt(open);
      const err = await refused(l.dbs.worker.insertInto('attempt').values(attemptValues(l.ws, first.partId, 2)).execute());
      expect(isDuplicateKey(err), `${open}: ${err.message}`).toBe(true);
      expect(constraintOf(err)).toBe('attempt_one_open_per_part_uq');
    }
  });

  it('I3: the key that allows one success per part is there, and is what refuses a second one', async () => {
    const l = await ledger();
    // The key, as the schema defines it: unique, on the generated column that holds the part of a successful attempt.
    const key = await sql<{ non_unique: number; columns: string }>`
      select max(non_unique) as non_unique, group_concat(column_name order by seq_in_index) as columns
      from information_schema.statistics where table_schema = database() and table_name = 'attempt' and index_name = 'attempt_one_success_per_part_uq'`.execute(l.dbs.owner);
    expect(key.rows).toEqual([{ non_unique: 0, columns: 'won_part_id' }]);
    // What the column holds, outcome by outcome: the part for a success, nothing otherwise.
    for (const outcome of OUTCOMES) {
      const attempt = await l.attemptAt(outcome);
      const row = await l.dbs.owner.selectFrom('attempt').select(['part_id', 'won_part_id', 'open_part_id']).where('id', '=', attempt.id).executeTakeFirstOrThrow();
      expect(row.won_part_id, outcome).toBe(outcome === 'accepted' || outcome === 'reconciled_found' ? row.part_id : null);
      expect(row.open_part_id, outcome).toBe(outcome === 'dispatching' || outcome === 'unknown' ? row.part_id : null);
    }
    // With the triggers in place two successes on one part cannot even be attempted (I2 and I4
    // come first), so the key is proven on its own: a copy of the table has the keys and the
    // generated columns of the original and none of its triggers.
    await sql`create table attempt_keys_only like attempt`.execute(l.dbs.owner);
    try {
      const part = randomUUID();
      const row = (no: number, outcome: Outcome) => sql`insert into attempt_keys_only (workspace_id, part_id, attempt_no, idem_key, outcome, deadline_at, platform_id) values (${l.ws}, ${part}, ${no}, 'k', ${outcome}, now(3) + interval 1 minute, 'p')`.execute(l.dbs.owner);
      await row(1, 'rejected');
      await row(2, 'reconciled_absent');
      await row(3, 'accepted');
      for (const [no, second] of [[4, 'accepted'], [5, 'reconciled_found']] as const) {
        const err = await refused(row(no, second));
        expect(isDuplicateKey(err), `${second}: ${err.message}`).toBe(true);
        expect(constraintOf(err)).toBe('attempt_one_success_per_part_uq');
      }
      // Another part is another matter.
      await sql`insert into attempt_keys_only (workspace_id, part_id, attempt_no, idem_key, outcome, deadline_at, platform_id) values (${l.ws}, ${randomUUID()}, 1, 'k', 'reconciled_found', now(3) + interval 1 minute, 'p')`.execute(l.dbs.owner);
    } finally {
      await sql`drop table attempt_keys_only`.execute(l.dbs.owner);
    }
  });

  it('part guard: every way out of live except to replaced is refused, and replaced is final', async () => {
    const l = await ledger();
    const STATES = ['pending', 'live', 'failed', 'skipped', 'replaced'] as const;
    const setState = (partId: string, state: (typeof STATES)[number]) => l.dbs.worker.updateTable('part').set({ state }).where('workspace_id', '=', l.ws).where('id', '=', partId).executeTakeFirst();
    const stateOf = async (partId: string): Promise<string> => (await l.dbs.owner.selectFrom('part').select('state').where('id', '=', partId).executeTakeFirstOrThrow()).state;
    for (const to of STATES) {
      const live = await l.newPart();
      await setState(live, 'live');
      const err = await setState(live, to).then(
        () => null,
        (e: unknown) => e as Error,
      );
      if (to === 'live' || to === 'replaced') {
        expect(err, `live -> ${to}`).toBeNull();
        expect(await stateOf(live)).toBe(to);
      } else {
        expect(err && isSignal(err), `live -> ${to}`).toBe(true);
        expect(err?.message).toMatch(/a live part stays live \(I10\)/);
        expect(await stateOf(live)).toBe('live');
      }
      const replaced = await l.newPart();
      await setState(replaced, 'live');
      await setState(replaced, 'replaced');
      const back = await setState(replaced, to).then(
        () => null,
        (e: unknown) => e as Error,
      );
      if (to === 'replaced') expect(back, 'replaced -> replaced').toBeNull();
      else {
        expect(back && isSignal(back), `replaced -> ${to}`).toBe(true);
        expect(back?.message).toMatch(/a replaced part stays replaced/);
      }
    }
    // Before it is live a part may still move freely.
    const pending = await l.newPart();
    for (const to of ['failed', 'pending', 'skipped', 'pending', 'live'] as const) expect((await setState(pending, to)).numUpdatedRows).toBe(1n);
    // A live part keeps what it recorded, while other columns may still be written.
    await l.dbs.worker.updateTable('part').set({ platform_id: 'post-1' }).where('workspace_id', '=', l.ws).where('id', '=', pending).execute();
    for (const platform_id of ['post-2', null]) {
      const err = await refused(l.dbs.worker.updateTable('part').set({ platform_id }).where('workspace_id', '=', l.ws).where('id', '=', pending).execute());
      expect(err.message).toMatch(/platform_id is immutable once recorded/);
    }
    expect((await l.dbs.worker.updateTable('part').set({ permalink: 'https://example.com/p/1' }).where('workspace_id', '=', l.ws).where('id', '=', pending).executeTakeFirst()).numUpdatedRows).toBe(1n);
  });

  it('the maintenance override works on each of the three logs, only with the value on, and only for deletes', async () => {
    const l = await ledger();
    const run = async (conn: DedicatedConnection, statement: string, parameters: unknown[]): Promise<number | Error> =>
      conn.run(statement, parameters).then(
        (r) => r.affectedRows,
        (e: unknown) => e as Error,
      );
    const seed = async () => {
      const attempt = await l.attemptAt('rejected');
      const change = await l.dbs.owner
        .insertInto('delivery_state_change')
        .values({ workspace_id: l.ws, delivery_id: l.seeded.deliveryId, from_state: 'draft', to_state: 'scheduled', actor: 'user' })
        .returning('id')
        .executeTakeFirstOrThrow();
      const event = await l.dbs.owner.insertInto('event').values({ workspace_id: l.ws, type: 'delivery.failed', subject_kind: 'delivery' }).returning('id').executeTakeFirstOrThrow();
      return [
        ['attempt', attempt.id, /attempts are never deleted/],
        ['delivery_state_change', change.id, /append-only/],
        ['event', event.id, /append-only/],
      ] as const;
    };

    // Anything but exactly 'on' leaves the guard in place (a mutation that accepted any value survived the first tests).
    for (const value of ['off', 'ON', 'On', '1', 'true', 'yes', '', 'on!', null]) {
      const conn = await databaseInfoOf(l.dbs.owner).openDedicated();
      try {
        await conn.run('SET @cloudy_maintenance = ?', [value]);
        for (const [table, id, message] of await seed()) {
          const result = await run(conn, `DELETE FROM ${table} WHERE workspace_id = ? AND id = ?`, [l.ws, id]);
          expect(result, `${table} with ${String(value)}`).toBeInstanceOf(Error);
          expect(isSignal(result), `${table} with ${String(value)}`).toBe(true);
          expect((result as Error).message).toMatch(message);
        }
      } finally {
        await conn.close();
      }
    }

    const maintenance = await databaseInfoOf(l.dbs.owner).openDedicated();
    try {
      await maintenance.run("SET @cloudy_maintenance = 'on'");
      const rows = await seed();
      // The override is for pruning: it does not make the logs editable, and the ledger keeps its rules.
      expect(((await run(maintenance, "UPDATE event SET type = 'x' WHERE workspace_id = ? AND id = ?", [l.ws, rows[2][1]])) as Error).message).toMatch(/event is append-only/);
      expect(((await run(maintenance, "UPDATE delivery_state_change SET reason = 'x' WHERE workspace_id = ? AND id = ?", [l.ws, rows[1][1]])) as Error).message).toMatch(/append-only/);
      expect(((await run(maintenance, "UPDATE attempt SET outcome = 'accepted', platform_id = 'p' WHERE workspace_id = ? AND id = ?", [l.ws, rows[0][1]])) as Error).message).toMatch(/outcome change is not allowed/);
      for (const [table, id] of rows) expect(await run(maintenance, `DELETE FROM ${table} WHERE workspace_id = ? AND id = ?`, [l.ws, id]), table).toBe(1);
    } finally {
      await maintenance.close();
    }
  });

  it('the additional-users override is switched on by the value on, and by nothing else', async () => {
    const { dbs } = tdb();
    // Make sure the install has its owner (another test of this file may have made one already).
    await dbs.app
      .insertInto('user')
      .values({ id: randomUUID().replace(/-/g, ''), name: 'owner', email: `${randomUUID()}@example.com`, emailVerified: false, image: null })
      .execute()
      .catch(() => undefined);
    const insert = (conn: DedicatedConnection): Promise<unknown> =>
      conn.run('INSERT INTO `user` (`id`, `name`, `email`, `emailVerified`, `image`) VALUES (?, ?, ?, ?, NULL)', [randomUUID().replace(/-/g, ''), 'x', `${randomUUID()}@example.com`, false]);
    for (const value of ['off', 'ON', '1', 'true', '', null]) {
      const conn = await databaseInfoOf(dbs.owner).openDedicated();
      try {
        await conn.run('SET @cloudy_allow_additional_users = ?', [value]);
        const err = await refused(insert(conn));
        expect(isSignal(err), `${String(value)}: ${err.message}`).toBe(true);
        expect(err.message).toMatch(/needs an invite/);
      } finally {
        await conn.close();
      }
    }
    const allowed = await databaseInfoOf(dbs.owner).openDedicated();
    try {
      await allowed.run("SET @cloudy_allow_additional_users = 'on'");
      await insert(allowed);
    } finally {
      await allowed.close();
    }
    expect(await dbs.owner.selectFrom('install_owner').select('slot').execute()).toHaveLength(1);
  });
});
