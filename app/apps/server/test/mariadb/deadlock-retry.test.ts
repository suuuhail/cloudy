/**
 * `retryOnDeadlock(db, fn)`: runs `fn` in a transaction of its own and runs the whole transaction
 * again when MariaDB picks it as a deadlock victim (1213) or it waits too long for a lock (1205);
 * the error is handed on unchanged once the limit is reached. It cannot be used inside another
 * transaction, and no option value makes it retry for ever.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { dbErrno, ERRNO, isDeadlock, isLockTimeout } from '../../src/db/errors';
import { retryOnDeadlock } from '../../src/db/index';
import { useTestDatabase } from '../helpers/db';

const tdb = useTestDatabase({ max: 6 });

/** Two rows that two transactions can lock in opposite order (a table with no workspace). */
async function twoCursors(): Promise<[string, string]> {
  const names: [string, string] = [`a-${randomUUID()}`, `b-${randomUUID()}`];
  await tdb().dbs.app.insertInto('outbox_cursor').values(names.map((name) => ({ name, last_seq: 0 }))).execute();
  return names;
}

const deadlock = (): Error => Object.assign(new Error('Deadlock found when trying to get lock'), { errno: ERRNO.deadlock, sqlState: '40001' });

describe('retryOnDeadlock', () => {
  it('runs the victim of a real deadlock again, and both transactions end up committed', async () => {
    const db = tdb().dbs.app;
    const [a, b] = await twoCursors();
    const errors: unknown[] = [];
    const runs = { first: 0, second: 0 };
    // Both take their first lock, then each asks for the other's: MariaDB must kill one.
    let arrived = 0;
    let open!: () => void;
    const bothHoldOne = new Promise<void>((resolve) => {
      open = resolve;
    });
    const bump = (who: 'first' | 'second', mine: string, theirs: string): Promise<void> =>
      retryOnDeadlock(db, async (trx) => {
        runs[who]++;
        try {
          await trx.updateTable('outbox_cursor').set((eb) => ({ last_seq: eb('last_seq', '+', 1) })).where('name', '=', mine).execute();
          if (++arrived >= 2) open();
          await bothHoldOne;
          await trx.updateTable('outbox_cursor').set((eb) => ({ last_seq: eb('last_seq', '+', 1) })).where('name', '=', theirs).execute();
        } catch (err) {
          errors.push(err);
          throw err;
        }
      });
    await Promise.all([bump('first', a, b), bump('second', b, a)]);

    // Exactly one of them was the victim, once, and it was a deadlock by number.
    expect(errors).toHaveLength(1);
    expect(isDeadlock(errors[0])).toBe(true);
    expect(dbErrno(errors[0])).toBe(ERRNO.deadlock);
    expect(errors[0]).not.toHaveProperty('sql');
    expect(runs.first + runs.second).toBe(3);
    // Nothing was lost and nothing counted twice: each row was bumped by both transactions.
    const rows = await db.selectFrom('outbox_cursor').select(['name', 'last_seq']).where('name', 'in', [a, b]).execute();
    expect(rows.map((r) => r.last_seq)).toEqual([2, 2]);
  });

  it('gives up after the limit and throws the last error unchanged', async () => {
    const db = tdb().dbs.app;
    const [a] = await twoCursors();
    let release!: () => void;
    const holding = db.transaction().execute(async (trx) => {
      await trx.selectFrom('outbox_cursor').select('name').where('name', '=', a).forUpdate().execute();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    try {
      // Give the holder time to take its lock.
      await new Promise((r) => setTimeout(r, 200));
      let calls = 0;
      const failure = await retryOnDeadlock(
        db,
        (trx) => {
          calls++;
          // NOWAIT on a locked row is error 1205 at once (a lock wait timeout would take 10 s).
          return trx.selectFrom('outbox_cursor').select('name').where('name', '=', a).forUpdate().noWait().execute();
        },
        { tries: 3, baseDelayMs: 5 },
      ).then(
        () => null,
        (err: unknown) => err,
      );
      expect(calls).toBe(3);
      expect(isLockTimeout(failure)).toBe(true);
      expect(dbErrno(failure)).toBe(ERRNO.lockTimeout);
    } finally {
      release();
      await holding;
    }
    // Once the lock is free the same call goes through at the first try.
    let calls = 0;
    const rows = await retryOnDeadlock(db, (trx) => {
      calls++;
      return trx.selectFrom('outbox_cursor').select('name').where('name', '=', a).forUpdate().noWait().execute();
    });
    expect(rows).toEqual([{ name: a }]);
    expect(calls).toBe(1);
  });

  it('retries the default three times, and never retries any other error', async () => {
    const db = tdb().dbs.app;
    const victim = deadlock();
    let calls = 0;
    await expect(
      retryOnDeadlock(
        db,
        async () => {
          calls++;
          throw victim;
        },
        { baseDelayMs: 1 },
      ),
    ).rejects.toBe(victim);
    expect(calls).toBe(3);

    // A duplicate key is an answer, not a collision to try again.
    const [a] = await twoCursors();
    calls = 0;
    const duplicate = await retryOnDeadlock(db, (trx) => {
      calls++;
      return trx.insertInto('outbox_cursor').values({ name: a, last_seq: 0 }).execute();
    }).then(
      () => null,
      (err: unknown) => err,
    );
    expect(dbErrno(duplicate)).toBe(ERRNO.duplicateKey);
    expect(calls).toBe(1);

    calls = 0;
    await expect(
      retryOnDeadlock(db, async () => {
        calls++;
        throw new Error('not a database error');
      }),
    ).rejects.toThrow('not a database error');
    expect(calls).toBe(1);

    // A connection that broke is not a deadlock, whatever number Node gave it.
    calls = 0;
    const reset = Object.assign(new Error('read ECONNRESET'), { errno: -1213, code: 'ECONNRESET', syscall: 'read', fatal: true });
    await expect(
      retryOnDeadlock(db, async () => {
        calls++;
        throw reset;
      }),
    ).rejects.toBe(reset);
    expect(calls).toBe(1);

    // It recovers as soon as a try succeeds.
    calls = 0;
    expect(
      await retryOnDeadlock(
        db,
        async () => {
          if (++calls < 3) throw victim;
          return 'third time';
        },
        { baseDelayMs: 1 },
      ),
    ).toBe('third time');
  });

  it('no value of `tries` means "for ever" (finding RETRY-1)', async () => {
    const db = tdb().dbs.app;
    const callsWith = async (tries: number | undefined): Promise<number> => {
      let calls = 0;
      await retryOnDeadlock(
        db,
        async () => {
          // The limit of the test itself: without the fix NaN went on past any number.
          if (++calls > 40) throw new Error('STOPPED BY THE TEST');
          throw deadlock();
        },
        { ...(tries === undefined ? {} : { tries }), baseDelayMs: 0 },
      ).catch((err: unknown) => {
        expect((err as Error).message).not.toBe('STOPPED BY THE TEST');
      });
      return calls;
    };
    // `Number(process.env.SOMETHING_UNSET)` is NaN: the default applies.
    expect(await callsWith(Number.NaN)).toBe(3);
    expect(await callsWith(Number(undefined))).toBe(3);
    expect(await callsWith(undefined)).toBe(3);
    expect(await callsWith(Number.POSITIVE_INFINITY)).toBe(3);
    expect(await callsWith(0)).toBe(1);
    expect(await callsWith(-5)).toBe(1);
    expect(await callsWith(2.9)).toBe(2);
    // And there is a ceiling.
    expect(await callsWith(1_000_000)).toBe(10);
  });

  it('retries a whole transaction only: it refuses to run inside another one (finding RETRY-1)', async () => {
    const db = tdb().dbs.app;
    const [a, b] = await twoCursors();
    const marker = `before-${randomUUID()}`;
    let ran = 0;
    // The shape of the finding: a retry inside an outer transaction. After a real deadlock the
    // server has rolled the outer transaction back, and the retried statements would be committed
    // one by one. It is refused before `fn` runs, so nothing can be half done.
    const outcome = await db
      .transaction()
      .execute(async (trx) => {
        await trx.insertInto('outbox_cursor').values({ name: marker, last_seq: 0 }).execute();
        await retryOnDeadlock(trx, async (inner) => {
          ran++;
          await inner.updateTable('outbox_cursor').set({ last_seq: 99 }).where('name', 'in', [a, b]).execute();
        });
      })
      .then(
        () => null,
        (err: unknown) => err,
      );
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/pass the database handle, not a transaction/);
    expect(ran).toBe(0);
    // The outer transaction was rolled back as a whole: nothing of it stayed.
    const rows = await db.selectFrom('outbox_cursor').select(['name', 'last_seq']).where('name', 'in', [a, b, marker]).execute();
    expect(rows.map((r) => r.last_seq).sort()).toEqual([0, 0]);

    // The unit it retries is one transaction: when a later step throws, the earlier ones are undone.
    const undone = `undone-${randomUUID()}`;
    await expect(
      retryOnDeadlock(db, async (trx) => {
        await trx.insertInto('outbox_cursor').values({ name: undone, last_seq: 0 }).execute();
        throw new Error('a later step fails');
      }),
    ).rejects.toThrow('a later step fails');
    expect(await db.selectFrom('outbox_cursor').select('name').where('name', '=', undone).execute()).toEqual([]);
  });
});
