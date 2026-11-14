/**
 * The pool against the server's 20 s idle limit (docs/hosting-facts.md, surprise 2), and the
 * other ways a connection can be unusable when it is asked for. The dev MariaDB enforces the same
 * 20 s as Hostinger, so the first test waits for it: about 25 s.
 *
 * Also: what a borrower leaves on a session never reaches the next borrower (a connection whose
 * session was changed is closed, not handed on), and the pool closes its idle connections with
 * the protocol's goodbye, so the server does not count an aborted client for each.
 */
import { sql, type Kysely } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { createKysely, PoolError, SERVER_IDLE_LIMIT_MS, SESSION_SQL_MODE, type PoolOptions } from '../../src/db/pool';
import type { DB } from '../../src/db/types';
import { createEmptyTestDatabase, type EmptyTestDatabase } from '../helpers/db';
import { openPlainConnection, sleep } from './helpers';

let database: EmptyTestDatabase | undefined;
const pools: Kysely<DB>[] = [];

async function pool(opts: PoolOptions = {}): Promise<Kysely<DB>> {
  database ??= await createEmptyTestDatabase();
  const db = createKysely(database.url, opts);
  pools.push(db);
  return db;
}

afterAll(async () => {
  await Promise.allSettled(pools.map((p) => p.destroy()));
  await database?.drop();
});

const connectionId = async (db: Kysely<DB>): Promise<number> => Number((await sql<{ id: number }>`select connection_id() as id`.execute(db)).rows[0]?.id);

async function serverHas(url: string, id: number): Promise<boolean> {
  const admin = await openPlainConnection(url);
  try {
    const [rows] = await admin.query('SELECT id FROM information_schema.processlist WHERE id = ?', [id]);
    return (rows as unknown[]).length === 1;
  } finally {
    await admin.end();
  }
}

describe('idle connections', () => {
  it('a connection left idle past the server limit is never handed out dead', async () => {
    const errors: Error[] = [];
    // The pool as the app runs it: idle connections are closed after 8 s.
    const evicting = await pool({ max: 3, onError: (e) => errors.push(e) });
    // A pool that keeps its idle connections, so the server gets to close one first.
    const keeping = await pool({ max: 1, idleTimeoutMs: 60_000, onError: (e) => errors.push(e) });
    const url = (database as EmptyTestDatabase).url;

    const [a, b] = await Promise.all([connectionId(evicting), connectionId(keeping)]);
    expect(await serverHas(url, a)).toBe(true);

    // Well before the server's limit the app's pool has let its idle connection go by itself.
    await sleep(11_000);
    expect(await serverHas(url, a)).toBe(false);
    expect(await serverHas(url, b)).toBe(true);

    // Past the limit the server has closed the other one.
    await sleep(SERVER_IDLE_LIMIT_MS - 11_000 + 4_000);
    expect(await serverHas(url, b)).toBe(false);

    // Both pools still answer, on new connections, at the first try.
    const [a2, b2] = await Promise.all([connectionId(evicting), connectionId(keeping)]);
    expect(a2).not.toBe(a);
    expect(b2).not.toBe(b);
    expect(await sql<{ one: number }>`select 1 as one`.execute(keeping)).toMatchObject({ rows: [{ one: 1 }] });
    // And the new connections are set up like the first ones.
    const tz = await sql<{ tz: string }>`select @@session.time_zone as tz`.execute(keeping);
    expect(tz.rows[0]?.tz).toBe('+00:00');
    // Losing an idle connection never reaches a caller as an error with the statement on it.
    for (const e of errors) expect(e).not.toHaveProperty('sql');
  }, 60_000);

  it('a connection that died while it sat in the pool is replaced when it is borrowed', async () => {
    // Every borrow is checked (idleCheckMs 0), and the pool holds exactly one connection.
    const db = await pool({ max: 1, idleTimeoutMs: 60_000, idleCheckMs: 0 });
    const url = (database as EmptyTestDatabase).url;
    const first = await connectionId(db);
    const admin = await openPlainConnection(url);
    try {
      for (let round = 0; round < 5; round++) {
        const before = await connectionId(db);
        await admin.query(`KILL ${before}`);
        // No pause: the client may not have noticed the closed socket yet.
        const after = await connectionId(db);
        expect(after).not.toBe(before);
      }
    } finally {
      await admin.end();
    }
    expect(await connectionId(db)).not.toBe(first);
  });

  it('a transaction on a connection the server killed fails with an error that has no statement on it', async () => {
    const db = await pool({ max: 1 });
    const url = (database as EmptyTestDatabase).url;
    const admin = await openPlainConnection(url);
    try {
      const failure = await db
        .transaction()
        .execute(async (trx) => {
          const id = Number((await sql<{ id: number }>`select connection_id() as id`.execute(trx)).rows[0]?.id);
          await admin.query(`KILL ${id}`);
          await sql`select ${'a-bound-secret'} as s`.execute(trx);
        })
        .then(
          () => null,
          (err: unknown) => err,
        );
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toHaveProperty('sql');
      expect(JSON.stringify(Object.entries(failure as object))).not.toContain('a-bound-secret');
    } finally {
      await admin.end();
    }
    // The pool recovers by itself.
    expect(await connectionId(db)).toBeGreaterThan(0);
  });
});

describe('what a borrower leaves behind (finding CONN-4)', () => {
  interface Session {
    id: number;
    tz: string;
    iso: string;
    mode: string;
    lock_wait: number;
    intrx: number;
    leftover: string | null;
  }
  const session = async (db: Kysely<DB>): Promise<Session> => {
    const r = await sql<Session>`
      select connection_id() as id, @@session.time_zone as tz, @@session.transaction_isolation as iso, @@session.sql_mode as mode,
             @@session.innodb_lock_wait_timeout as lock_wait, @@in_transaction as intrx, @leftover as leftover`.execute(db);
    return r.rows[0] as Session;
  };
  const asSetUp = (s: Session): void => {
    expect(s.tz).toBe('+00:00');
    expect(s.iso).toBe('READ-COMMITTED');
    expect(new Set(s.mode.split(','))).toEqual(new Set(SESSION_SQL_MODE.split(',')));
    expect(s.lock_wait).toBe(10);
    expect(s.intrx).toBe(0);
    expect(s.leftover).toBeNull();
  };

  it('a session a borrower changed is closed, not handed to the next borrower', async () => {
    // A pool of one: whatever the next query gets is what the pool handed on.
    const db = await pool({ max: 1 });
    const first = await db.connection().execute(async (conn) => {
      await sql`set @leftover = 'on'`.execute(conn);
      await sql`set session sql_mode = ''`.execute(conn);
      await sql`set session time_zone = '+05:00'`.execute(conn);
      await sql`begin`.execute(conn);
      await sql`create table if not exists left_open (id int primary key) engine=InnoDB`.execute(conn);
      return connectionId(conn);
    });
    const next = await session(db);
    expect(next.id).not.toBe(first);
    asSetUp(next);
    // The changed connection is gone from the server, with its transaction and its variables.
    await sleep(300);
    expect(await serverHas(database!.url, first)).toBe(false);
  });

  it('each kind of leftover alone is enough: a variable, a setting, an open transaction, a named lock', async () => {
    const db = await pool({ max: 1 });
    const leftovers: [string, (conn: Kysely<DB>) => Promise<unknown>][] = [
      ['a user variable', (conn) => sql`set @leftover = 'on'`.execute(conn)],
      ['a user variable, upper case and after a comment', (conn) => sql`/* why */ SET @leftover := 'on'`.execute(conn)],
      ['a user variable assigned in a SELECT', (conn) => sql`select @leftover := 'on'`.execute(conn)],
      ['a user variable filled by SELECT … INTO', (conn) => sql`select 'on' into @leftover`.execute(conn)],
      ['a session setting', (conn) => sql`set session innodb_lock_wait_timeout = 50`.execute(conn)],
      ['a session setting without the word session', (conn) => sql`set time_zone = '+05:00'`.execute(conn)],
      ['the isolation level for the session', (conn) => sql`set session transaction isolation level serializable`.execute(conn)],
      ['an open transaction', (conn) => sql`start transaction`.execute(conn)],
      ['an open transaction with work in it', async (conn) => {
        await sql`begin`.execute(conn);
        await sql`select 1`.execute(conn);
      }],
      ['a named lock', (conn) => sql`select get_lock('cloudy-test:left-behind', 0)`.execute(conn)],
      ['another default database', (conn) => sql`use information_schema`.execute(conn)],
    ];
    for (const [label, leave] of leftovers) {
      const before = await db.connection().execute(async (conn) => {
        await leave(conn);
        return connectionId(conn);
      });
      const next = await session(db);
      expect(next.id, label).not.toBe(before);
      asSetUp(next);
    }
    // The lock went with its connection.
    expect(Number((await sql<{ free: number }>`select is_free_lock('cloudy-test:left-behind') as free`.execute(db)).rows[0]?.free)).toBe(1);
    // An override left on a pooled connection is the case this is for: it is gone with the connection.
    const overridden = await db.connection().execute(async (conn) => {
      await sql`set @cloudy_maintenance = 'on'`.execute(conn);
      return connectionId(conn);
    });
    const after = await sql<{ id: number; maintenance: string | null }>`select connection_id() as id, @cloudy_maintenance as maintenance`.execute(db);
    expect(after.rows[0]?.maintenance).toBeNull();
    expect(after.rows[0]?.id).not.toBe(overridden);
  });

  it('ordinary work keeps its connection: transactions that ended, savepoints, one-statement settings', async () => {
    const db = await pool({ max: 1 });
    const id = await connectionId(db);
    await db.transaction().execute((trx) => sql`select 1`.execute(trx));
    await db
      .transaction()
      .execute(async (trx) => {
        await sql`select 1`.execute(trx);
        throw new Error('rolled back');
      })
      .catch(() => undefined);
    // An isolation level for one transaction applies to that transaction only.
    await db.transaction().setIsolationLevel('serializable').execute((trx) => sql`select 1`.execute(trx));
    // A transaction with savepoints, driven by hand, that ends with a commit.
    await db.connection().execute(async (conn) => {
      await sql`begin`.execute(conn);
      await sql`savepoint a`.execute(conn);
      await sql`rollback to savepoint a`.execute(conn);
      await sql`release savepoint a`.execute(conn);
      await sql`commit`.execute(conn);
    });
    // SET STATEMENT … FOR lasts for its statement.
    await sql`set statement max_statement_time = 5 for select 1`.execute(db);
    // A statement that fails leaves nothing behind either.
    await sql`select * from no_such_table`.execute(db).catch(() => undefined);
    const after = await session(db);
    expect(after.id).toBe(id);
    asSetUp(after);
  });
});

describe('closing idle connections (finding CONN-5)', () => {
  it('says goodbye to the server: an evicted connection is not counted as an aborted client', async () => {
    const admin = await openPlainConnection(database?.url ?? (await createEmptyTestDatabase().then((d) => (database = d))).url);
    const aborted = async (): Promise<number> => {
      const [rows] = await admin.query("SHOW GLOBAL STATUS LIKE 'Aborted_clients'");
      return Number((rows as { Value: string }[])[0]?.Value);
    };
    const db = await pool({ max: 5, idleTimeoutMs: 400 });
    const growth: number[] = [];
    try {
      for (let round = 0; round < 3; round++) {
        const before = await aborted();
        // Five connections at once, then silence: the pool closes all five.
        const ids = await Promise.all(
          Array.from({ length: 5 }, () =>
            db.connection().execute(async (conn) => {
              const id = await connectionId(conn);
              await sql`select sleep(0.2)`.execute(conn);
              return id;
            }),
          ),
        );
        expect(new Set(ids).size).toBe(5);
        let open = ids.length;
        for (let waited = 0; open > 0 && waited < 6_000; waited += 250) {
          await sleep(250);
          const [rows] = await admin.query('SELECT COUNT(*) AS n FROM information_schema.processlist WHERE id IN (?)', [ids]);
          open = Number((rows as { n: number }[])[0]?.n);
        }
        expect(open, 'the pool closed its idle connections').toBe(0);
        growth.push((await aborted()) - before);
      }
    } finally {
      await admin.end();
    }
    // Dropping the socket (what the first version did) makes the server count every one of them:
    // 5 or more per round, every round. Other test files share this server and abort connections
    // on purpose now and then, so the proof is the quietest round.
    expect(Math.min(...growth), `Aborted_clients grew by ${growth.join(', ')} over three rounds of 5 evictions`).toBeLessThanOrEqual(2);
  }, 60_000);
});

describe('acquiring a connection', () => {
  it('gives up with a clear error when every connection stays busy', async () => {
    const db = await pool({ max: 1, acquireTimeoutMs: 400 });
    let free!: () => void;
    const held = db.connection().execute(async (conn) => {
      await sql`select 1`.execute(conn);
      await new Promise<void>((resolve) => {
        free = resolve;
      });
    });
    await sleep(50);
    const started = Date.now();
    const failure = await connectionId(db).then(
      () => null,
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(PoolError);
    expect((failure as PoolError).kind).toBe('acquire_timeout');
    expect((failure as Error).message).toMatch(/no working database connection within 400 ms/);
    expect(Date.now() - started).toBeLessThan(2_000);
    free();
    await held;
    // The connection that arrived too late for the caller went back to the pool: it works again.
    expect(await connectionId(db)).toBeGreaterThan(0);
    expect(await connectionId(db)).toBeGreaterThan(0);
  });

  it('never hands out a connection whose session setup failed', async () => {
    const db = await pool({ max: 2, extraSessionSetup: ['SET SESSION cloudy_no_such_variable = 1'] });
    const url = (database as EmptyTestDatabase).url;
    const admin = await openPlainConnection(url);
    try {
      const count = async (): Promise<number> => {
        const [rows] = await admin.query('SELECT COUNT(*) AS n FROM information_schema.processlist WHERE db = DATABASE() AND id <> CONNECTION_ID()');
        return Number((rows as { n: number }[])[0]?.n);
      };
      const before = await count();
      const attempt = (): Promise<unknown> =>
        sql`select 1 as must_not_run`.execute(db).then(
          () => null,
          (err: unknown) => err,
        );
      const failure = await attempt();
      // Not once and then a half-set-up connection from the pool: every time.
      expect(await attempt()).toBeInstanceOf(PoolError);
      expect(await attempt()).toBeInstanceOf(PoolError);
      expect(failure).toBeInstanceOf(PoolError);
      expect((failure as PoolError).kind).toBe('session_setup');
      expect((failure as Error).message).toMatch(/could not set up a new database connection/);
      expect(failure).not.toHaveProperty('sql');
      expect((failure as Error).cause).not.toHaveProperty('sql');
      // The half-set-up connection was closed, not kept.
      await sleep(300);
      expect(await count()).toBeLessThanOrEqual(before);
    } finally {
      await admin.end();
    }
  });

  it('reports a server that does not answer instead of waiting for ever', async () => {
    const closed = createKysely('mysql://root:x@127.0.0.1:9/nothing', { max: 1, acquireTimeoutMs: 3_000 });
    pools.push(closed);
    const started = Date.now();
    await expect(sql`select 1`.execute(closed)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(12_000);
  });

  it('a handle that never ran a query holds nothing open', async () => {
    const db = createKysely((database ?? (database = await createEmptyTestDatabase())).url, { max: 1 });
    // No pool exists yet, so destroy has nothing to wait for and no timer keeps the process alive.
    await db.destroy();
  });
});
