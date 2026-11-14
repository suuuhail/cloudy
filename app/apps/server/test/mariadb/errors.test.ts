/**
 * src/db/errors.ts against the real server: each refusal the app reacts to is recognised by its
 * MariaDB error number, and the key or constraint name is read out of the message.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import {
  constraintOf,
  dbErrno,
  ERRNO,
  isCheckViolation,
  isConnectionLost,
  isDeadlock,
  isDuplicateKey,
  isForeignKeyViolation,
  isLockTimeout,
  isNotNullViolation,
  isSignal,
  isStatementTimeout,
} from '../../src/db/errors';
import { createKysely } from '../../src/db/pool';
import { useTestDatabase } from '../helpers/db';
import { createWorkspace } from '../helpers/rows';

const tdb = useTestDatabase();

async function refused(run: Promise<unknown>): Promise<unknown> {
  const err = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err, 'expected the database to refuse this').not.toBeNull();
  return err;
}

describe('database errors, by number', () => {
  it('recognises each kind of refusal and names the key or constraint', async () => {
    const { dbs } = tdb();
    const db = dbs.app;
    const ws = await createWorkspace(dbs.owner);
    const campaign = await db.insertInto('campaign').values({ workspace_id: ws, name: 'One', name_key: 'one' }).returning('id').executeTakeFirstOrThrow();
    const piece = await db.insertInto('piece').values({ workspace_id: ws, campaign_id: campaign.id }).returning('id').executeTakeFirstOrThrow();

    // Duplicate key: a named unique key, and the primary key. A value that itself says "for key".
    const dup = await refused(db.insertInto('campaign').values({ workspace_id: ws, name: 'One again', name_key: 'one' }).execute());
    expect(isDuplicateKey(dup)).toBe(true);
    expect(constraintOf(dup)).toBe('campaign_ws_name_uq');
    const primary = await refused(db.insertInto('campaign').values({ id: campaign.id, workspace_id: ws, name: 'x', name_key: 'x' }).execute());
    expect(constraintOf(primary)).toBe('PRIMARY');
    await db.insertInto('campaign').values({ workspace_id: ws, name: 'Tricky', name_key: "x' for key 'fake" }).execute();
    const tricky = await refused(db.insertInto('campaign').values({ workspace_id: ws, name: 'Tricky 2', name_key: "x' for key 'fake" }).execute());
    expect(constraintOf(tricky)).toBe('campaign_ws_name_uq');

    // CHECK
    const check = await refused(db.updateTable('campaign').set({ name: '' }).where('workspace_id', '=', ws).where('id', '=', campaign.id).execute());
    expect(isCheckViolation(check)).toBe(true);
    expect(dbErrno(check)).toBe(ERRNO.checkViolation);
    expect(constraintOf(check)).toBe('campaign_name_ck');

    // Foreign key, from the child's side and from the parent's side
    const child = await refused(db.updateTable('piece').set({ campaign_id: randomUUID() }).where('workspace_id', '=', ws).where('id', '=', piece.id).execute());
    expect(isForeignKeyViolation(child)).toBe(true);
    expect(dbErrno(child)).toBe(ERRNO.foreignKeyChild);
    expect(constraintOf(child)).toBe('piece_campaign_fk');
    const parent = await refused(db.deleteFrom('campaign').where('workspace_id', '=', ws).where('id', '=', campaign.id).execute());
    expect(isForeignKeyViolation(parent)).toBe(true);
    expect(dbErrno(parent)).toBe(ERRNO.foreignKeyParent);
    expect(constraintOf(parent)).toBe('piece_campaign_fk');

    // A trigger's SIGNAL
    const event = await db.insertInto('event').values({ workspace_id: ws, type: 'delivery.failed', subject_kind: 'delivery' }).returning('id').executeTakeFirstOrThrow();
    const signal = await refused(db.deleteFrom('event').where('workspace_id', '=', ws).where('id', '=', event.id).execute());
    expect(isSignal(signal)).toBe(true);
    expect((signal as { sqlState?: string }).sqlState).toBe('45000');
    expect(constraintOf(signal)).toBeUndefined();

    // NOT NULL, given as NULL and left out
    const nullGiven = await refused(sql`update campaign set name = null where workspace_id = ${ws}`.execute(db));
    expect(dbErrno(nullGiven)).toBe(ERRNO.notNull);
    expect(isNotNullViolation(nullGiven)).toBe(true);
    const leftOut = await refused(sql`insert into campaign (workspace_id, name) values (${ws}, 'no key')`.execute(db));
    expect(isNotNullViolation(leftOut)).toBe(true);

    // A statement over its time limit
    const slow = await refused(sql`set statement max_statement_time = 0.2 for select count(*) from information_schema.columns a, information_schema.columns b, information_schema.columns c`.execute(db));
    expect(dbErrno(slow)).toBe(ERRNO.statementTimeout);
    expect(isStatementTimeout(slow)).toBe(true);

    // None of these is a lost connection, a deadlock or a lock timeout, and none carries its statement.
    for (const err of [dup, primary, tricky, check, child, parent, signal, nullGiven, leftOut, slow]) {
      expect(isConnectionLost(err)).toBe(false);
      expect(isDeadlock(err) || isLockTimeout(err)).toBe(false);
      expect(err).not.toHaveProperty('sql');
    }
  });

  it('knows a lost connection when it sees one', async () => {
    const { dbs } = tdb();
    const lost = await refused(
      dbs.app.connection().execute(async (conn) => {
        const id = Number((await sql<{ id: number }>`select connection_id() as id`.execute(conn)).rows[0]?.id);
        await sql`kill ${sql.raw(String(id))}`.execute(dbs.owner);
        await new Promise((r) => setTimeout(r, 200));
        await sql`select 1`.execute(conn);
      }),
    );
    expect(isConnectionLost(lost)).toBe(true);
    expect(isConnectionLost(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isConnectionLost(Object.assign(new Error('Connection lost: The server closed the connection.'), { code: 'PROTOCOL_CONNECTION_LOST', fatal: true }))).toBe(true);
    // The pool is fine afterwards.
    expect((await sql<{ one: number }>`select 1 as one`.execute(dbs.app)).rows).toEqual([{ one: 1 }]);
  });

  it('answers "no" for anything that is not a database error', () => {
    for (const notAnError of [undefined, null, 'ER_DUP_ENTRY', 1062, new Error('plain'), { errno: '1062' }, { code: 'ER_DUP_ENTRY' }]) {
      expect(dbErrno(notAnError)).toBeUndefined();
      expect(isDuplicateKey(notAnError)).toBe(false);
      expect(isDeadlock(notAnError)).toBe(false);
      expect(isLockTimeout(notAnError)).toBe(false);
      expect(isSignal(notAnError)).toBe(false);
      expect(isCheckViolation(notAnError)).toBe(false);
      expect(isForeignKeyViolation(notAnError)).toBe(false);
      expect(constraintOf(notAnError)).toBeUndefined();
      expect(isConnectionLost(notAnError)).toBe(false);
    }
    // The number decides, whatever name the driver gave it (mysql2 mislabels MariaDB's 4025).
    expect(isCheckViolation({ errno: 4025, code: 'ER_INNODB_AUTOEXTEND_SIZE_OUT_OF_RANGE', message: 'CONSTRAINT `x_ck` failed for `db`.`t`' })).toBe(true);
    expect(constraintOf({ errno: 4025, message: 'CONSTRAINT `x_ck` failed for `db`.`t`' })).toBe('x_ck');
    expect(constraintOf({ errno: 1062, sqlMessage: "Duplicate entry 'a' for key 't.old_style_uq'" })).toBe('old_style_uq');
    expect(isDeadlock({ errno: 1213 })).toBe(true);
    expect(isLockTimeout({ errno: 1205 })).toBe(true);
  });

  it('a socket error is not an answer from the server, whatever number Node gave it (finding CONN-2)', async () => {
    // Node's system errors carry a negative errno (ECONNRESET: -104 on Linux, -4077 on Windows).
    // "The server answered" (so the statement was refused and nothing was applied) must never be
    // read from one of those: after a broken connection the outcome is unknown.
    const socketErrors = [
      Object.assign(new Error('read ECONNRESET'), { errno: -104, code: 'ECONNRESET', syscall: 'read', fatal: true }),
      Object.assign(new Error('read ECONNRESET'), { errno: -4077, code: 'ECONNRESET', syscall: 'read', fatal: true }),
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { errno: -111, code: 'ECONNREFUSED', syscall: 'connect', fatal: true }),
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { errno: -4078, code: 'ECONNREFUSED', syscall: 'connect', fatal: true }),
      Object.assign(new Error('connect ETIMEDOUT'), { errno: -110, code: 'ETIMEDOUT', syscall: 'connect', fatal: true }),
      Object.assign(new Error('write EPIPE'), { errno: -32, code: 'EPIPE', syscall: 'write', fatal: true }),
      // A system call that failed, even with a number that looks like a server's.
      Object.assign(new Error('read failed'), { errno: 1062, code: 'EWHATEVER', syscall: 'read' }),
      { errno: 0 },
      { errno: 1062.5 },
      { errno: Number.NaN },
    ];
    for (const err of socketErrors) {
      expect(dbErrno(err), String((err as { code?: string }).code)).toBeUndefined();
      expect(isDuplicateKey(err) || isDeadlock(err) || isLockTimeout(err) || isSignal(err) || isCheckViolation(err) || isForeignKeyViolation(err)).toBe(false);
      expect(constraintOf(err)).toBeUndefined();
    }
    for (const err of socketErrors.slice(0, 6)) expect(isConnectionLost(err)).toBe(true);

    // The real thing: nothing listens on this port.
    const nowhere = createKysely('mysql://root:x@127.0.0.1:9/x', { acquireTimeoutMs: 3_000 });
    try {
      const err = await refused(sql`select 1`.execute(nowhere));
      const chain: unknown[] = [];
      for (let e: unknown = err; e !== null && typeof e === 'object' && chain.length < 5; e = (e as { cause?: unknown }).cause) chain.push(e);
      expect(chain.length).toBeGreaterThan(0);
      // Somewhere in it is Node's own error with its negative number: it is not handed on as a server error.
      expect(chain.some((e) => typeof (e as { errno?: unknown }).errno === 'number' && ((e as { errno: number }).errno < 0))).toBe(true);
      for (const e of chain) expect(dbErrno(e)).toBeUndefined();
      expect(chain.some((e) => isConnectionLost(e))).toBe(true);
    } finally {
      await nowhere.destroy();
    }
    // A real server error still has its number.
    const dup = { errno: 1062, code: 'ER_DUP_ENTRY', sqlState: '23000', sqlMessage: "Duplicate entry '…' for key 'x_uq'" };
    expect(dbErrno(dup)).toBe(1062);
    expect(constraintOf(dup)).toBe('x_uq');
  });
});
