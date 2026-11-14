/**
 * `withNamedLock`: one holder at a time for a database, on a connection of its own that is kept
 * alive past the server's 20 s idle limit, and a holder that is told when the lock is lost.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabases, namedLockName, NamedLockLostError, withNamedLock, type Databases, type NamedLock } from '../../src/db/index';
import { createEmptyTestDatabase, type EmptyTestDatabase } from '../helpers/db';
import { openPlainConnection, sleep } from './helpers';
import type { Connection } from 'mysql2/promise';

let one: EmptyTestDatabase;
let two: EmptyTestDatabase;
let a: Databases;
let b: Databases;
let other: Databases;

beforeAll(async () => {
  [one, two] = await Promise.all([createEmptyTestDatabase(), createEmptyTestDatabase()]);
  // Two pools on the same database stand for two processes (the web app and a cron job).
  a = createDatabases(one.url, { max: 2 });
  b = createDatabases(one.url, { max: 2 });
  other = createDatabases(two.url, { max: 2 });
});

afterAll(async () => {
  await Promise.allSettled([a?.destroy(), b?.destroy(), other?.destroy()]);
  await Promise.allSettled([one?.drop(), two?.drop()]);
});

/** Runs `fn` on a new plain connection (one kept for the whole file would be closed after 20 s of silence). */
async function asAdmin<T>(fn: (admin: Connection) => Promise<T>): Promise<T> {
  const admin = await openPlainConnection(one.url);
  try {
    return await fn(admin);
  } finally {
    await admin.end().catch(() => undefined);
  }
}

/** Connections open to the first test database, not counting the one that asks. */
async function connectionsOpen(): Promise<number> {
  return asAdmin(async (admin) => {
    const [rows] = await admin.query('SELECT COUNT(*) AS n FROM information_schema.processlist WHERE db = DATABASE() AND id <> CONNECTION_ID()');
    return Number((rows as { n: number }[])[0]?.n);
  });
}

/** The connection id holding a lock name on the server, or null when it is free. */
async function holderOf(name: string): Promise<number | null> {
  return asAdmin(async (admin) => {
    const [rows] = await admin.query('SELECT IS_USED_LOCK(?) AS id', [name]);
    const id = (rows as { id: number | null }[])[0]?.id;
    return id === null || id === undefined ? null : Number(id);
  });
}

describe('withNamedLock', () => {
  it('lets one holder in at a time across two pools, and releases on success', async () => {
    const name = namedLockName(one.name, 'tick');
    expect(name).toBe(`cloudy:${one.name}:tick`);
    let inside = 0;
    const first = await withNamedLock(a.app, 'tick', async (lock) => {
      inside++;
      expect(lock.name).toBe(name);
      expect(lock.lost).toBe(false);
      expect(await holderOf(name)).not.toBeNull();
      // The second process does not get in, and is told so at once.
      const started = Date.now();
      const second = await withNamedLock(b.app, 'tick', async () => {
        inside++;
        return 'must not run';
      });
      expect(second).toEqual({ acquired: false });
      expect(Date.now() - started).toBeLessThan(2_000);
      // Not even the same process on another connection.
      expect(await withNamedLock(a.app, 'tick', async () => 'no')).toEqual({ acquired: false });
      // An attempt that did not get the lock leaves no connection behind.
      const before = await connectionsOpen();
      for (let i = 0; i < 5; i++) expect(await withNamedLock(b.app, 'tick', async () => 'no')).toEqual({ acquired: false });
      await sleep(100);
      expect(await connectionsOpen()).toBeLessThanOrEqual(before);
      // Another purpose is another lock.
      expect(await withNamedLock(b.app, 'media-lane', async () => 'yes')).toEqual({ acquired: true, value: 'yes', lost: false });
      return 'done';
    });
    expect(first).toEqual({ acquired: true, value: 'done', lost: false });
    expect(inside).toBe(1);
    expect(await holderOf(name)).toBeNull();
    // Free again for the other process.
    expect(await withNamedLock(b.app, 'tick', async () => 'now')).toEqual({ acquired: true, value: 'now', lost: false });
  });

  it('waits for the holder when asked to', async () => {
    let release!: () => void;
    const holding = withNamedLock(a.app, 'wait', () => new Promise<string>((resolve) => (release = () => resolve('first'))));
    await sleep(200);
    const waiting = withNamedLock(b.app, 'wait', async () => 'second', { waitMs: 5_000 });
    await sleep(300);
    release();
    expect(await holding).toMatchObject({ acquired: true, value: 'first' });
    expect(await waiting).toMatchObject({ acquired: true, value: 'second' });
  });

  it('releases the lock when the work throws', async () => {
    const name = namedLockName(one.name, 'throws');
    await expect(
      withNamedLock(a.app, 'throws', async () => {
        expect(await holderOf(name)).not.toBeNull();
        throw new Error('the work failed');
      }),
    ).rejects.toThrow('the work failed');
    expect(await holderOf(name)).toBeNull();
    expect(await withNamedLock(b.app, 'throws', async () => 1)).toMatchObject({ acquired: true });
  });

  it('does not collide with the same purpose on another database', async () => {
    const result = await withNamedLock(a.app, 'engine', async (lock) => {
      const elsewhere = await withNamedLock(other.app, 'engine', async (otherLock) => otherLock.name);
      return { here: lock.name, elsewhere };
    });
    expect(result).toEqual({
      acquired: true,
      lost: false,
      value: { here: `cloudy:${one.name}:engine`, elsewhere: { acquired: true, lost: false, value: `cloudy:${two.name}:engine` } },
    });
  });

  it('also takes a connection URL, and works from a transaction handle', async () => {
    expect(await withNamedLock(one.url, 'by-url', async (lock) => lock.name)).toEqual({ acquired: true, lost: false, value: `cloudy:${one.name}:by-url` });
    const inTrx = await a.app.transaction().execute((trx) => withNamedLock(trx, 'in-trx', async (lock) => lock.name));
    expect(inTrx).toMatchObject({ acquired: true, value: `cloudy:${one.name}:in-trx` });
  });

  it('refuses a purpose that could not be a lock name, before connecting', async () => {
    await expect(withNamedLock(a.app, 'Has Spaces', async () => 1)).rejects.toThrow(/purpose/);
    await expect(withNamedLock(a.app, '', async () => 1)).rejects.toThrow(/purpose/);
    await expect(withNamedLock(a.app, 'x'.repeat(65), async () => 1)).rejects.toThrow(/purpose/);
  });

  it('keeps the lock through 25 s of holding (the server closes a silent connection after 20 s)', async () => {
    const name = namedLockName(one.name, 'long');
    let lostCalls = 0;
    const result = await withNamedLock(
      a.app,
      'long',
      async (lock) => {
        const holder = await holderOf(name);
        await sleep(25_000);
        // Still the same session, still ours.
        expect(await holderOf(name)).toBe(holder);
        expect(lock.lost).toBe(false);
        expect(lock.signal.aborted).toBe(false);
        lock.throwIfLost();
        await lock.verify();
        expect(await withNamedLock(b.app, 'long', async () => 'no')).toEqual({ acquired: false });
        return 'held';
      },
      { onLost: () => lostCalls++ },
    );
    expect(result).toEqual({ acquired: true, value: 'held', lost: false });
    expect(lostCalls).toBe(0);
    expect(await holderOf(name)).toBeNull();
  }, 60_000);

  it('tells the holder when its connection is killed', async () => {
    const name = namedLockName(one.name, 'killed');
    const lostErrors: NamedLockLostError[] = [];
    let seen: NamedLock | undefined;
    const result = await withNamedLock(
      a.app,
      'killed',
      async (lock) => {
        seen = lock;
        const holder = await holderOf(name);
        expect(holder).not.toBeNull();
        const aborted = new Promise<unknown>((resolve) => lock.signal.addEventListener('abort', () => resolve(lock.signal.reason), { once: true }));
        const started = Date.now();
        await asAdmin((admin) => admin.query(`KILL ${holder}`));
        const reason = await Promise.race([aborted, sleep(10_000).then(() => 'never told')]);
        expect(reason).toBeInstanceOf(NamedLockLostError);
        // Told within the heartbeat interval at the latest (in practice at once: the socket closes).
        expect(Date.now() - started).toBeLessThan(6_000);
        expect(lock.lost).toBe(true);
        expect(() => lock.throwIfLost()).toThrow(NamedLockLostError);
        await expect(lock.verify()).rejects.toBeInstanceOf(NamedLockLostError);
        return 'stopped';
      },
      { onLost: (err) => lostErrors.push(err) },
    );
    expect(result).toEqual({ acquired: true, value: 'stopped', lost: true });
    expect(lostErrors).toHaveLength(1);
    expect(lostErrors[0]?.lockName).toBe(name);
    expect(lostErrors[0]?.message).toContain(name);
    expect(seen?.signal.reason).toBe(lostErrors[0]);
    // The server freed the lock with the connection: someone else can take over.
    expect(await withNamedLock(b.app, 'killed', async () => 'next')).toEqual({ acquired: true, value: 'next', lost: false });
  }, 30_000);

  it('heartbeats do not disturb a healthy lock', async () => {
    const result = await withNamedLock(
      a.app,
      'beat',
      async (lock) => {
        await sleep(1_200);
        await lock.verify();
        return lock.lost;
      },
      { heartbeatMs: 250 },
    );
    expect(result).toEqual({ acquired: true, value: false, lost: false });
  });
});
