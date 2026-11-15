/**
 * The driver contract: what a value looks like after a round trip through the app's own pool
 * (src/db/pool.ts) on a real MariaDB 11.8. Everything above the pool relies on these, and they
 * are the places where mysql2 and MariaDB differ quietly from node-postgres and Postgres.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { CompiledQuery, sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { constraintOf, dbErrno, ERRNO, isCheckViolation, isDuplicateKey } from '../../src/db/errors';
import { dbNow, JSON_MAX_NESTING, jsonNesting, JsonNotStorableError, toJson } from '../../src/db/index';
import { databaseInfoOf, parseDatabaseUrl, scrubDriverError, SESSION_LOCK_WAIT_SECONDS, SESSION_SETUP, SESSION_SQL_MODE, UnsupportedSqlError } from '../../src/db/pool';
import { useTestDatabase } from '../helpers/db';
import { createWorkspace } from '../helpers/rows';

const tdb = useTestDatabase({ max: 6 });

async function thrown(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (err) {
    return err;
  }
  throw new Error('expected the statement to be refused');
}

describe('values through the pool', () => {
  it('writes and reads one value of each kind', async () => {
    const { dbs } = tdb();
    const db = dbs.app;
    const ws = await createWorkspace(dbs.owner);

    // Date with milliseconds, in UTC; boolean
    const channel = await db
      .insertInto('channel')
      .values({ workspace_id: ws, connector_id: 'sandbox', external_id: 'ext-1', display_name: 'Chan', settings: toJson({ nested: { list: [1, 'two', null], on: true } }) })
      .returning(['id', 'settings', 'capabilities', 'live_external_id', 'created_at'])
      .executeTakeFirstOrThrow();
    const piece = await db.insertInto('piece').values({ workspace_id: ws, base_text: 'hello' }).returning('id').executeTakeFirstOrThrow();
    const due = new Date('2027-03-04T05:06:07.891Z');
    const delivery = await db
      .insertInto('delivery')
      .values({ workspace_id: ws, piece_id: piece.id, channel_id: channel.id, occurrence_at: due, prepare_at: new Date(due.getTime() - 60_000), due_at: due, platform_scheduled: true })
      .returning(['id', 'due_at', 'prepare_at', 'platform_scheduled', 'retry_at', 'version'])
      .executeTakeFirstOrThrow();
    expect(delivery.due_at).toBeInstanceOf(Date);
    expect(delivery.due_at.toISOString()).toBe('2027-03-04T05:06:07.891Z');
    expect(delivery.prepare_at.toISOString()).toBe('2027-03-04T05:05:07.891Z');
    expect(delivery.platform_scheduled).toBe(true);
    expect(delivery.retry_at).toBeNull();
    expect(delivery.version).toBe(1);
    // What the server stored is the UTC wall time, not this PC's.
    const stored = await sql<{ t: string; f: boolean }>`select cast(due_at as char) as t, platform_scheduled as f from delivery where workspace_id = ${ws} and id = ${delivery.id}`.execute(db);
    expect(stored.rows[0]).toEqual({ t: '2027-03-04 05:06:07.891', f: true });
    const other = await db
      .insertInto('delivery')
      .values({ workspace_id: ws, piece_id: piece.id, channel_id: channel.id, occurrence_at: new Date(due.getTime() + 1), prepare_at: due, due_at: due })
      .returning('platform_scheduled')
      .executeTakeFirstOrThrow();
    expect(other.platform_scheduled).toBe(false);
    // A date in a condition is compared in UTC too.
    const byDate = await db.selectFrom('delivery').select('id').where('workspace_id', '=', ws).where('due_at', '=', due).where('platform_scheduled', '=', true).execute();
    expect(byDate.map((r) => r.id)).toEqual([delivery.id]);

    // The server's clock: millisecond precision, UTC
    const now = await dbNow(db);
    expect(now).toBeInstanceOf(Date);
    expect(Math.abs(now.getTime() - Date.now())).toBeLessThan(5_000);
    expect(channel.created_at).toBeInstanceOf(Date);
    expect(Math.abs(channel.created_at.getTime() - Date.now())).toBeLessThan(5_000);

    // JSON object and array, written with toJson(), read back parsed (also through RETURNING)
    expect(channel.settings).toEqual({ nested: { list: [1, 'two', null], on: true } });
    expect(channel.capabilities).toEqual({});
    expect(channel.live_external_id).toBe('ext-1');
    const variant = await db
      .insertInto('variant')
      .values({ workspace_id: ws, piece_id: piece.id, channel_id: channel.id, validation: toJson([{ code: 'too_long', max: 280 }, 'plain', 3]) })
      .returning(['id', 'validation', 'overrides'])
      .executeTakeFirstOrThrow();
    expect(variant.validation).toEqual([{ code: 'too_long', max: 280 }, 'plain', 3]);
    expect(variant.overrides).toEqual({});
    const reread = await db.selectFrom('variant').select(['validation']).where('workspace_id', '=', ws).where('id', '=', variant.id).executeTakeFirstOrThrow();
    expect(reread.validation).toEqual([{ code: 'too_long', max: 280 }, 'plain', 3]);
    // A text column whose content happens to look like JSON stays text.
    await db.updateTable('piece').set({ base_text: '[1,2]' }).where('workspace_id', '=', ws).where('id', '=', piece.id).execute();
    expect((await db.selectFrom('piece').select('base_text').where('workspace_id', '=', ws).where('id', '=', piece.id).executeTakeFirstOrThrow()).base_text).toBe('[1,2]');
    // JSON built by an expression: parsed too, except through COALESCE (a plain string).
    const expr = await sql<{ picked: unknown; made: unknown; merged: unknown }>`
      select json_extract(settings, '$.nested') as picked, json_object('a', 1) as made, coalesce(settings, '{}') as merged
      from channel where workspace_id = ${ws} and id = ${channel.id}`.execute(db);
    expect(expr.rows[0]?.picked).toEqual({ list: [1, 'two', null], on: true });
    expect(expr.rows[0]?.made).toEqual({ a: 1 });
    expect(typeof expr.rows[0]?.merged).toBe('string');

    // BIGINT column and COUNT(*) as numbers
    const asset = await db
      .insertInto('asset')
      .values({ workspace_id: ws, storage_key: 'ab/x', mime: 'video/mp4', bytes: 5_368_709_120, kind: 'video', probe: toJson({ width: 1080 }) })
      .returning(['id', 'bytes', 'probe', 'sha256'])
      .executeTakeFirstOrThrow();
    expect(asset.bytes).toBe(5_368_709_120);
    expect(asset.probe).toEqual({ width: 1080 });
    expect(asset.sha256).toBeNull();
    const count = await db
      .selectFrom('delivery')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('workspace_id', '=', ws)
      .executeTakeFirstOrThrow();
    expect(count.n).toBe(2);
    const rawCount = await sql<{ n: number; s: number }>`select count(*) as n, sum(version) as s from delivery where workspace_id = ${ws}`.execute(db);
    expect(rawCount.rows[0]).toEqual({ n: 2, s: 2 });

    // DECIMAL as a number
    const bucket = await db
      .insertInto('rate_bucket')
      .values({ scope_key: `k-${randomUUID()}`, capacity: 10, tokens: 7.25, refill_per_second: 0.000011574, window_kind: 'bucket' })
      .returning(['id', 'tokens', 'refill_per_second', 'used', 'window_start'])
      .executeTakeFirstOrThrow();
    expect(bucket.tokens).toBe(7.25);
    expect(bucket.refill_per_second).toBeCloseTo(0.000011574, 9);
    expect(bucket.used).toBe(0);
    expect(bucket.window_start).toBeNull();

    // Buffer (and a plain Uint8Array)
    const nonce = randomBytes(12);
    const cipher = randomBytes(300);
    const cred = await db
      .insertInto('credential')
      .values({ workspace_id: ws, owner_kind: 'channel', owner_id: null, kind: 'token', ciphertext: cipher, nonce, wrapped_dek: Buffer.from(new Uint8Array([1, 2, 3, 250])), dek_nonce: randomBytes(12), key_id: 'k1' })
      .returning(['id', 'ciphertext', 'nonce', 'wrapped_dek'])
      .executeTakeFirstOrThrow();
    expect(Buffer.isBuffer(cred.ciphertext)).toBe(true);
    expect(cred.ciphertext.equals(cipher)).toBe(true);
    expect(cred.nonce.equals(nonce)).toBe(true);
    expect([...cred.wrapped_dek]).toEqual([1, 2, 3, 250]);
    const plainBytes = await sql<{ b: Buffer }>`select ${new Uint8Array([0, 255, 39, 92])} as b`.execute(db);
    expect([...(plainBytes.rows[0]?.b ?? [])]).toEqual([0, 255, 39, 92]);

    // A boolean computed in SQL is a number, not a boolean.
    const exists = await sql<{ yes: unknown; no: unknown }>`select exists (select 1 from workspace where id = ${ws}) as yes, exists (select 1 from workspace where id = ${randomUUID()}) as no`.execute(db);
    expect(exists.rows[0]).toEqual({ yes: 1, no: 0 });
  });

  it('counts rows matched, not rows changed, as "affected"', async () => {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner, { name: 'Same' });
    const res = await dbs.app.updateTable('workspace').set({ name: 'Same' }).where('id', '=', ws).executeTakeFirst();
    expect(res.numUpdatedRows).toBe(1n);
    expect(res.numChangedRows).toBe(0n);
    const none = await dbs.app.updateTable('workspace').set({ name: 'Other' }).where('id', '=', randomUUID()).executeTakeFirst();
    expect(none.numUpdatedRows).toBe(0n);
  });

  it('rolls a transaction back as a whole', async () => {
    const { dbs } = tdb();
    const ws = await createWorkspace(dbs.owner);
    await expect(
      dbs.app.transaction().execute(async (trx) => {
        await trx.insertInto('piece').values({ workspace_id: ws, base_text: 'gone' }).execute();
        throw new Error('stop');
      }),
    ).rejects.toThrow('stop');
    expect(await dbs.app.selectFrom('piece').select('id').where('workspace_id', '=', ws).execute()).toEqual([]);
  });
});

describe('RETURNING and upserts', () => {
  it('INSERT … RETURNING and DELETE … RETURNING return rows', async () => {
    const { dbs } = tdb();
    const db = dbs.app;
    const ws = await createWorkspace(dbs.owner);
    const inserted = await db
      .insertInto('campaign')
      .values([
        { workspace_id: ws, name: 'One', name_key: 'one' },
        { workspace_id: ws, name: 'Two', name_key: 'two' },
      ])
      .returning(['id', 'name', 'archived_at'])
      .execute();
    expect(inserted.map((r) => r.name).sort()).toEqual(['One', 'Two']);
    expect(inserted.every((r) => /^[0-9a-f-]{36}$/.test(r.id) && r.archived_at === null)).toBe(true);
    const all = await db.insertInto('campaign').values({ workspace_id: ws, name: 'Three', name_key: 'three' }).returningAll().executeTakeFirstOrThrow();
    expect(all.workspace_id).toBe(ws);
    expect(all.created_at).toBeInstanceOf(Date);

    const deleted = await db.deleteFrom('campaign').where('workspace_id', '=', ws).where('name_key', 'in', ['one', 'two']).returning(['id', 'name_key']).execute();
    expect(deleted.map((r) => r.name_key).sort()).toEqual(['one', 'two']);
    const nothing = await db.deleteFrom('campaign').where('workspace_id', '=', ws).where('name_key', '=', 'nope').returning('id').execute();
    expect(nothing).toEqual([]);
    // Without RETURNING the result is a count.
    const counted = await db.deleteFrom('campaign').where('workspace_id', '=', ws).executeTakeFirst();
    expect(counted.numDeletedRows).toBe(1n);
  });

  it('an upsert with RETURNING returns the row whether it inserted, updated or changed nothing', async () => {
    const db = tdb().dbs.app;
    const name = `cursor-${randomUUID()}`;
    const upsert = (lastSeq: number) =>
      db
        .insertInto('outbox_cursor')
        .values({ name, last_seq: lastSeq })
        .onDuplicateKeyUpdate({ last_seq: lastSeq })
        .returning(['name', 'last_seq'])
        .execute();
    expect(await upsert(1)).toEqual([{ name, last_seq: 1 }]);
    expect(await upsert(5)).toEqual([{ name, last_seq: 5 }]);
    expect(await upsert(5)).toEqual([{ name, last_seq: 5 }]);
    const rows = await db.selectFrom('outbox_cursor').select('last_seq').where('name', '=', name).execute();
    expect(rows).toEqual([{ last_seq: 5 }]);
  });

  it('refuses UPDATE … RETURNING, ON CONFLICT and DELETE … RETURNING with LIMIT before anything is sent', async () => {
    const { dbs } = tdb();
    const db = dbs.app;
    const ws = await createWorkspace(dbs.owner, { name: 'Kept' });

    const update = await thrown(() => db.updateTable('workspace').set({ name: 'Changed' }).where('id', '=', ws).returning('id').execute());
    expect(update).toBeInstanceOf(UnsupportedSqlError);
    expect((update as Error).message).toMatch(/UPDATE … RETURNING does not exist on MariaDB.*read the row again/);
    expect((await db.selectFrom('workspace').select('name').where('id', '=', ws).executeTakeFirstOrThrow()).name).toBe('Kept');

    const conflict = await thrown(() =>
      db
        .insertInto('outbox_cursor')
        .values({ name: 'x', last_seq: 1 })
        .onConflict((oc) => oc.column('name').doNothing())
        .execute(),
    );
    expect(conflict).toBeInstanceOf(UnsupportedSqlError);
    expect((conflict as Error).message).toMatch(/ON CONFLICT does not exist on MariaDB.*onDuplicateKeyUpdate/);
    expect(await db.selectFrom('outbox_cursor').select('name').where('name', '=', 'x').execute()).toEqual([]);

    const limited = await thrown(() => db.deleteFrom('campaign').where('workspace_id', '=', ws).orderBy('created_at').limit(1).returning('id').execute());
    expect(limited).toBeInstanceOf(UnsupportedSqlError);
  });
});

describe('bound parameters', () => {
  it('refuses an object, an array and an invalid Date, with a message that says what to do', async () => {
    const { dbs } = tdb();
    const db = dbs.app;
    const ws = await createWorkspace(dbs.owner);

    // Through the query builder (a JSON column typed as string, reached with a cast).
    const object = await thrown(() =>
      db
        .insertInto('channel')
        .values({ workspace_id: ws, connector_id: 'sandbox', external_id: 'o', display_name: 'o', settings: { a: 1 } as unknown as string })
        .execute(),
    );
    expect(object).toBeInstanceOf(UnsupportedSqlError);
    expect((object as Error).message).toMatch(/an object cannot be bound.*toJson/);
    // Through a raw template.
    const array = await thrown(() => sql`select ${[1, 2] as unknown as string} as x`.execute(db));
    expect(array).toBeInstanceOf(UnsupportedSqlError);
    expect((array as Error).message).toMatch(/an array cannot be bound.*toJson/);
    const emptyArray = await thrown(() => sql`select ${[] as unknown as string} as x`.execute(db));
    expect(emptyArray).toBeInstanceOf(UnsupportedSqlError);
    // An invalid Date would be written as NULL without a word.
    const badDate = await thrown(() => db.updateTable('channel').set({ deleted_at: new Date('not a date') }).where('workspace_id', '=', ws).execute());
    expect(badDate).toBeInstanceOf(UnsupportedSqlError);
    expect((badDate as Error).message).toMatch(/invalid Date/);
    // A Date as a literal would become an ISO string.
    const literal = await thrown(() => sql`select ${sql.lit(new Date())} as x`.execute(db));
    expect(literal).toBeInstanceOf(UnsupportedSqlError);
    // The message never repeats the value.
    const secret = await thrown(() => sql`select ${{ token: 'super-secret-value' } as unknown as string} as x`.execute(db));
    expect((secret as Error).message).not.toContain('super-secret-value');
    // Nothing was written.
    expect(await db.selectFrom('channel').select('id').where('workspace_id', '=', ws).execute()).toEqual([]);

    // A list for IN is separate values, and works.
    const a = await createWorkspace(dbs.owner);
    const b = await createWorkspace(dbs.owner);
    const found = await db.selectFrom('workspace').select('id').where('id', 'in', [a, b]).execute();
    expect(found.map((r) => r.id).sort()).toEqual([a, b].sort());
  });

  it('runs in strict mode: an ISO date string, an over-long text and a missing value are errors, not silent changes', async () => {
    const { dbs } = tdb();
    const db = dbs.app;
    const ws = await createWorkspace(dbs.owner);
    const iso = await thrown(() => sql`update workspace set updated_at = ${'2027-01-01T00:00:00.000Z'} where id = ${ws}`.execute(db));
    expect(dbErrno(iso)).toBe(ERRNO.badDatetime);
    const long = await thrown(() => db.updateTable('workspace').set({ timezone: 'x'.repeat(65) }).where('id', '=', ws).execute());
    expect(dbErrno(long)).toBe(ERRNO.tooLong);
    const missing = await thrown(() => sql`insert into campaign (workspace_id, name) values (${ws}, 'no key')`.execute(db));
    expect(dbErrno(missing)).toBe(ERRNO.noDefault);
  });
});

describe('errors', () => {
  it('carry the MariaDB error number and the constraint name, and never the statement', async () => {
    const { dbs } = tdb();
    const db = dbs.app;
    const ws = await createWorkspace(dbs.owner);
    const secret = `secret-${randomUUID()}`;
    await db.insertInto('campaign').values({ workspace_id: ws, name: secret, name_key: 'dup' }).execute();

    const duplicate = await thrown(() => db.insertInto('campaign').values({ workspace_id: ws, name: secret, name_key: 'dup' }).execute());
    expect(isDuplicateKey(duplicate)).toBe(true);
    expect(constraintOf(duplicate)).toBe('campaign_ws_name_uq');
    expect(duplicate).not.toHaveProperty('sql');
    expect(JSON.stringify(Object.entries(duplicate as object))).not.toContain(secret);
    expect(String((duplicate as Error).stack)).not.toContain(secret);

    const check = await thrown(() => db.insertInto('campaign').values({ workspace_id: ws, name: '', name_key: secret }).execute());
    expect(isCheckViolation(check)).toBe(true);
    expect(constraintOf(check)).toBe('campaign_name_ck');
    expect(check).not.toHaveProperty('sql');

    const raw = await thrown(() => sql`select ${secret} as s from no_such_table`.execute(db));
    expect(dbErrno(raw)).toBe(1146);
    expect(raw).not.toHaveProperty('sql');

    // Inside a transaction too (the error passes through the same connection wrapper).
    const inTrx = await thrown(() => db.transaction().execute((trx) => trx.insertInto('campaign').values({ workspace_id: ws, name: secret, name_key: 'dup' }).execute()));
    expect(isDuplicateKey(inTrx)).toBe(true);
    expect(inTrx).not.toHaveProperty('sql');

    // A stream reports its error as an event: scrubbed as well.
    const streamed = await thrown(async () => {
      for await (const _row of db.selectFrom('workspace').select(sql<number>`(select 1 from no_such_table where ${secret} = ${secret})`.as('x')).where('id', '=', ws).stream()) {
        // no rows expected
      }
    });
    expect(dbErrno(streamed)).toBe(1146);
    expect(streamed).not.toHaveProperty('sql');
  });
});

describe('session', () => {
  it('every pooled connection is in UTC, READ COMMITTED and strict mode before its first query', async () => {
    const db = tdb().dbs.app;
    // Hold six connections at once, so six different sessions answer.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ready = 0;
    const sessions = Array.from({ length: 6 }, () =>
      db.connection().execute(async (conn) => {
        // The very first statement on the connection: nothing ran before it but the setup.
        const r = await sql<{ id: number; tz: string; iso: string; mode: string; lock_wait: number; coll: string; cs: string }>`
          select connection_id() as id, @@session.time_zone as tz, @@session.transaction_isolation as iso, @@session.sql_mode as mode,
                 @@session.innodb_lock_wait_timeout as lock_wait, @@collation_connection as coll, @@character_set_client as cs`.execute(conn);
        ready++;
        if (ready === 6) release();
        await gate;
        return r.rows[0];
      }),
    );
    const rows = await Promise.all(sessions);
    expect(new Set(rows.map((r) => r?.id)).size).toBe(6);
    for (const row of rows) {
      expect(row?.tz).toBe('+00:00');
      expect(row?.iso).toBe('READ-COMMITTED');
      expect(new Set(String(row?.mode).split(','))).toEqual(new Set(SESSION_SQL_MODE.split(',')));
      expect(row?.lock_wait).toBe(SESSION_LOCK_WAIT_SECONDS);
      expect(row?.coll).toBe('utf8mb4_bin');
      expect(row?.cs).toBe('utf8mb4');
    }
    // Literals compare like the columns: exact in case and in accents.
    const cmp = await sql<{ same: number; accent: number }>`select 'a' = 'A' as same, ${'é'} = ${'e'} as accent`.execute(db);
    expect(cmp.rows[0]).toEqual({ same: 0, accent: 0 });
  });

  it('ends on utf8mb4_bin even when the server ignores the collation the handshake asked for (Hostinger)', async () => {
    // Hostinger starts every connection on utf8mb4_unicode_ci whatever the driver asks for. A
    // connection that came up that way must still end up exact after the session setup.
    const conn = await mysql.createConnection({ ...parseDatabaseUrl(tdb().url), charset: 'UTF8MB4_UNICODE_CI' });
    try {
      const [before] = await conn.query('select @@collation_connection as coll');
      expect((before as { coll: string }[])[0]?.coll).toBe('utf8mb4_unicode_ci');
      for (const statement of SESSION_SETUP) await conn.query(statement);
      const [after] = await conn.query("select @@collation_connection as coll, @@character_set_client as cs, 'a' = 'A' as same");
      expect((after as { coll: string; cs: string; same: number }[])[0]).toEqual({ coll: 'utf8mb4_bin', cs: 'utf8mb4', same: 0 });
    } finally {
      await conn.end();
    }
  });

  it('text compares exactly in case and accents, but trailing spaces are ignored (finding CONN-6)', async () => {
    const { dbs } = tdb();
    const db = dbs.app;
    // utf8mb4_bin is a PAD SPACE collation: 'a' equals 'a ' in comparisons, for literals, bound
    // values and columns alike, and therefore in WHERE lookups and in unique keys. Postgres
    // compared text exactly. Nothing in Cloudy may rely on a trailing space telling two keys apart.
    const cmp = await sql<{ pad: number; pad_bound: number; lead: number; len: number }>`
      select 'a' = 'a ' as pad, ${'a'} = ${'a   '} as pad_bound, ${'a'} = ${' a'} as lead, char_length(${'a '}) as len`.execute(db);
    expect(cmp.rows[0]).toEqual({ pad: 1, pad_bound: 1, lead: 0, len: 2 });
    // In a column of the schema: the value is stored with its space, and found without it.
    const ws = await createWorkspace(dbs.owner);
    await db.insertInto('campaign').values({ workspace_id: ws, name: 'Spaced', name_key: 'spaced ' }).execute();
    const found = await db.selectFrom('campaign').select('name_key').where('workspace_id', '=', ws).where('name_key', '=', 'spaced').execute();
    expect(found).toEqual([{ name_key: 'spaced ' }]);
    // And a unique key takes the two for one.
    const twin = await thrown(() => db.insertInto('campaign').values({ workspace_id: ws, name: 'Spaced 2', name_key: 'spaced' }).execute());
    expect(isDuplicateKey(twin)).toBe(true);
    expect(constraintOf(twin)).toBe('campaign_ws_name_uq');
    // Case still tells two keys apart.
    await db.insertInto('campaign').values({ workspace_id: ws, name: 'Spaced 3', name_key: 'SPACED' }).execute();
  });
});

describe('JSON columns', () => {
  const nested = (depth: number, innermost: unknown = 1): unknown => {
    let value = innermost;
    for (let i = 0; i < depth; i++) value = i % 2 === 0 ? [value] : { a: value };
    return value;
  };

  it('take at most 31 nested objects and arrays; toJson() refuses more with a clear error (finding CONN-3)', async () => {
    const { dbs } = tdb();
    const db = dbs.app;
    const ws = await createWorkspace(dbs.owner);
    expect(JSON_MAX_NESTING).toBe(31);
    expect(jsonNesting(1)).toBe(0);
    expect(jsonNesting('[[[[ not nesting, a string ]]]]')).toBe(0);
    expect(jsonNesting([1])).toBe(1);
    expect(jsonNesting([{ a: [] }])).toBe(3);
    expect(jsonNesting({ a: '}}}', b: ['\\"]', { c: 1 }] })).toBe(3);
    expect(jsonNesting(nested(31))).toBe(31);
    expect(jsonNesting(nested(32))).toBe(32);

    // 31 deep is stored and comes back as it went in.
    const deepest = nested(JSON_MAX_NESTING);
    const piece = await db.insertInto('piece').values({ workspace_id: ws, base_doc: toJson(deepest) }).returning(['id', 'base_doc']).executeTakeFirstOrThrow();
    expect(piece.base_doc).toEqual(deepest);
    // 32 deep: toJson() says why, before anything is sent, and the message does not carry the value.
    for (const depth of [32, 33, 64, 1000]) {
      const tooDeep = nested(depth, 'S3CRET-INNERMOST');
      expect(() => toJson(tooDeep), String(depth)).toThrow(JsonNotStorableError);
      expect(() => toJson(tooDeep), String(depth)).toThrow(new RegExp(`${depth} deep; a JSON column on MariaDB takes at most 31`));
      try {
        toJson(tooDeep);
      } catch (err) {
        expect((err as Error).message).not.toContain('S3CRET');
      }
    }
    // What the server itself does with such a value (why toJson() must refuse it): an
    // unexplained CHECK failure. An editor document shaped like nested bullet lists reaches it.
    const raw = JSON.stringify(nested(32));
    const refusedByServer = await thrown(() => db.insertInto('piece').values({ workspace_id: ws, base_doc: raw }).execute());
    expect(isCheckViolation(refusedByServer)).toBe(true);
    expect(constraintOf(refusedByServer)).toBe('piece.base_doc');
    const list = (levels: number): unknown => ({ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }, ...(levels > 1 ? [list(levels - 1)] : [])] }] });
    const doc = (levels: number): unknown => ({ type: 'doc', content: [list(levels)] });
    expect(jsonNesting(doc(6))).toBe(29);
    expect(jsonNesting(doc(7))).toBe(33);
    await db.insertInto('piece').values({ workspace_id: ws, base_doc: toJson(doc(6)) }).execute();
    expect(() => toJson(doc(7))).toThrow(JsonNotStorableError);

    // Values that are not JSON at all are refused by name too.
    expect(() => toJson(() => 1)).toThrow(/cannot be written as JSON/);
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    expect(() => toJson(cycle)).toThrow(JsonNotStorableError);
    expect(jsonNesting(cycle)).toBe(Number.POSITIVE_INFINITY);
    // undefined and null are JSON null, as before.
    expect(toJson(undefined)).toBe('null');
    expect(toJson(null)).toBe('null');
  });
});

describe('errors never carry a bound value (finding CONN-1)', () => {
  const SECRET = 'S3CRET-VALUE-9f2';
  /** Everything about an error that a logger would write: its own properties, its stack, and its causes. */
  function everything(err: unknown): string {
    const parts: string[] = [];
    for (let e: unknown = err, depth = 0; e !== null && typeof e === 'object' && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
      for (const key of Object.getOwnPropertyNames(e)) parts.push(`${key}=${String((e as Record<string, unknown>)[key])}`);
      parts.push(String(e));
    }
    return parts.join('\n');
  }
  const clean = (err: unknown, label: string): void => {
    expect(err, label).not.toHaveProperty('sql');
    expect(everything(err), label).not.toContain(SECRET);
    expect(everything(err), label).not.toContain('S3CRET');
  };

  it('a syntax error, a duplicate key, a bad date and a bad number: message, sqlMessage and stack are free of the value', async () => {
    const { dbs } = tdb();
    const db = dbs.app;
    await sql`create table scrub_probe (id int not null primary key, token varchar(64) null unique, d datetime(3) null, n int null) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_bin`.execute(dbs.owner);
    const probe = db.withTables<{ scrub_probe: { id: number; token: string | null; d: Date | null; n: number | null } }>();

    // 1064: mysql2 writes the values into the statement before sending it, so the server's
    // "near '…'" quotes them. An empty list at run time is the everyday way to get there.
    const emptyList = await thrown(() => probe.selectFrom('scrub_probe').selectAll().where('id', 'in', []).where('token', '=', SECRET).execute());
    expect(dbErrno(emptyList)).toBe(1064);
    clean(emptyList, 'empty IN list');
    expect((emptyList as Error).message).toMatch(/^You have an error in your SQL syntax; .* near '…' at line 1$/);
    expect((emptyList as { sqlMessage?: string }).sqlMessage).toBe((emptyList as Error).message);
    expect(String((emptyList as Error).stack).split('\n')[0]).toContain("near '…' at line 1");
    const typo = await thrown(() => sql`selec * from scrub_probe where token = ${SECRET}`.execute(db));
    expect(dbErrno(typo)).toBe(1064);
    clean(typo, 'typo');

    // 1062: "Duplicate entry '<value>' for key '<name>'". The key name stays readable.
    await probe.insertInto('scrub_probe').values({ id: 1, token: SECRET }).execute();
    const viaBuilder = await thrown(() => probe.insertInto('scrub_probe').values({ id: 2, token: SECRET }).execute());
    const viaTemplate = await thrown(() => sql`insert into scrub_probe (id, token) values (3, ${SECRET})`.execute(db));
    const viaCompiled = await thrown(() => db.executeQuery(CompiledQuery.raw('insert into scrub_probe (id, token) values (4, ?)', [SECRET])));
    const inTransaction = await thrown(() => db.transaction().execute((trx) => sql`insert into scrub_probe (id, token) values (5, ${SECRET})`.execute(trx)));
    const pinned = await thrown(() => db.connection().execute((conn) => sql`insert into scrub_probe (id, token) values (6, ${SECRET})`.execute(conn)));
    const dedicated = await databaseInfoOf(db).openDedicated();
    const onDedicated = await thrown(() => dedicated.run('insert into scrub_probe (id, token) values (7, ?)', [SECRET])).finally(() => dedicated.close());
    for (const [label, err] of Object.entries({ viaBuilder, viaTemplate, viaCompiled, inTransaction, pinned, onDedicated })) {
      expect(isDuplicateKey(err), label).toBe(true);
      clean(err, label);
      expect((err as Error).message, label).toBe("Duplicate entry '…' for key 'token'");
      expect(constraintOf(err), label).toBe('token');
    }
    // A value that itself holds quotes and the words "for key" does not confuse it.
    const tricky = `${SECRET}' for key 'fake`;
    await probe.insertInto('scrub_probe').values({ id: 8, token: tricky }).execute();
    const trickyDup = await thrown(() => probe.insertInto('scrub_probe').values({ id: 9, token: tricky }).execute());
    clean(trickyDup, 'tricky');
    expect(constraintOf(trickyDup)).toBe('token');

    // 1292 and 1366: "Incorrect datetime value: '<value>' for column …". The column stays.
    const badDate = await thrown(() => sql`update scrub_probe set d = ${SECRET} where id = 1`.execute(db));
    expect(dbErrno(badDate)).toBe(ERRNO.badDatetime);
    clean(badDate, 'bad date');
    expect((badDate as Error).message).toMatch(/^Incorrect datetime value: '…' for column .*`d` at row 1$/);
    const badNumber = await thrown(() => sql`update scrub_probe set n = ${SECRET} where id = 1`.execute(db));
    expect(dbErrno(badNumber)).toBe(1366);
    clean(badNumber, 'bad number');
    expect((badNumber as Error).message).toMatch(/^Incorrect integer value: '…' for column .*`n` at row 1$/);
    // A stream, too.
    const streamed = await thrown(async () => {
      for await (const _row of probe.selectFrom('scrub_probe').selectAll().where('id', 'in', []).where('token', '=', SECRET).stream()) {
        // no rows expected
      }
    });
    expect(dbErrno(streamed)).toBe(1064);
    clean(streamed, 'stream');
    // Errors that quote nothing are left as the server wrote them.
    const tooLong = await thrown(() => sql`update scrub_probe set token = ${'x'.repeat(65)} where id = 1`.execute(db));
    expect((tooLong as Error).message).toBe("Data too long for column 'token' at row 1");
    await sql`drop table scrub_probe`.execute(dbs.owner);
  });

  it('scrubDriverError: what it rewrites and what it leaves alone', () => {
    const scrubbed = (errno: number, message: string): string => {
      const err = Object.assign(new Error(message), { errno, sqlMessage: message, sql: `select '${SECRET}'` });
      const out = scrubDriverError(err);
      expect(out).toBe(err);
      expect(out).not.toHaveProperty('sql');
      expect(String(out.stack)).not.toContain(SECRET);
      expect((out as { sqlMessage?: string }).sqlMessage).toBe(out.message);
      return out.message;
    };
    expect(scrubbed(1064, `You have an error in your SQL syntax; check the manual that corresponds to your MariaDB server version for the right syntax to use near ') and \`token\` = '${SECRET}'' at line 1`)).toBe(
      "You have an error in your SQL syntax; check the manual that corresponds to your MariaDB server version for the right syntax to use near '…' at line 1",
    );
    expect(scrubbed(1062, `Duplicate entry '${SECRET}' for key 'session_token_uq'`)).toBe("Duplicate entry '…' for key 'session_token_uq'");
    expect(scrubbed(1062, `Duplicate entry 'a-${SECRET}' for key 'x' for key 'PRIMARY'`)).toBe("Duplicate entry '…' for key 'PRIMARY'");
    expect(scrubbed(1292, `Incorrect datetime value: '${SECRET}' for column \`db\`.\`t\`.\`d\` at row 1`)).toBe("Incorrect datetime value: '…' for column `db`.`t`.`d` at row 1");
    expect(scrubbed(1292, `Truncated incorrect DOUBLE value: '${SECRET}'`)).toBe("Truncated incorrect DOUBLE value: '…'");
    expect(scrubbed(1366, `Incorrect integer value: '${SECRET}' for column \`db\`.\`t\`.\`n\` at row 1`)).toBe("Incorrect integer value: '…' for column `db`.`t`.`n` at row 1");
    // Messages that name only tables, columns and constraints stay as they are.
    for (const [errno, message] of [
      [1406, "Data too long for column 'token' at row 1"],
      [4025, 'CONSTRAINT `campaign_name_ck` failed for `db`.`campaign`'],
      [1452, 'Cannot add or update a child row: a foreign key constraint fails (`db`.`piece`, CONSTRAINT `piece_campaign_fk` FOREIGN KEY (`workspace_id`, `campaign_id`) REFERENCES `campaign` (`workspace_id`, `id`))'],
      [1644, 'attempt ledger: attempts are never deleted'],
      [1146, "Table 'db.no_such_table' doesn't exist"],
      [1213, 'Deadlock found when trying to get lock; try restarting transaction'],
    ] as const) {
      expect(scrubbed(errno, message)).toBe(message);
    }
    // Not an error, or not ours to touch.
    expect(scrubDriverError(null)).toBeNull();
    expect(scrubDriverError('text')).toBe('text');
    const frozen = Object.freeze(Object.assign(new Error('x'), { errno: 1064 }));
    expect(scrubDriverError(frozen)).toBe(frozen);
  });
});
