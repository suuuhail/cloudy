/**
 * The MariaDB schema (src/db/migrations-mariadb) on a real MariaDB 11.8: the real migration
 * runner builds it from nothing, and the rules the publishing engine relies on are enforced by
 * the database itself (engine.md §8, ADR 0003, ADR 0004). These tests speak to the server over
 * plain connections, below the app's pool.
 */
import { randomUUID } from 'node:crypto';
import type { Connection } from 'mysql2/promise';
import { beforeAll, describe, expect, it } from 'vitest';
import { ER_CONSTRAINT_FAILED, ER_DEADLOCK, ER_DUP_ENTRY, ER_NO_REFERENCED_ROW, ER_ROW_IS_REFERENCED, ER_SIGNAL, refusal, useMariaDb } from './helpers';

const tdb = useMariaDb();

type Row = Record<string, unknown>;
async function rows(conn: Connection, sql: string, params: unknown[] = []): Promise<Row[]> {
  const [result] = await conn.query(sql, params);
  return result as Row[];
}

const EXPECTED_TABLES = [
  'account', 'api_key', 'asset', 'attempt', 'campaign', 'channel', 'clip_submission', 'credential', 'delivery', 'delivery_state_change',
  'engine_job', 'engine_timer', 'engine_wake', 'event', 'guest', 'install_owner', 'invite', 'maintenance_run', 'marketplace_session', 'member', 'notification', 'oauth_state', 'outbox_cursor', 'part',
  'part_asset', 'password_reset_link', 'piece', 'piece_asset', 'piece_client_ref', 'platform_app', 'queue_job', 'rate_bucket', 'rate_usage', 'rendition', 'sandbox_part', 'sandbox_post', 'schema_migrations', 'session', 'take_back', 'user',
  'user_status', 'variant', 'verification', 'workspace',
];

/** A workspace with one channel, one piece, one delivery and one part: the smallest ledger fixture. */
async function fixture(conn: Connection): Promise<{ ws: string; channel: string; piece: string; delivery: string; part: string }> {
  const ids = { ws: randomUUID(), channel: randomUUID(), piece: randomUUID(), delivery: randomUUID(), part: randomUUID() };
  await conn.query('INSERT INTO workspace (id, name) VALUES (?, ?)', [ids.ws, 'Test']);
  await conn.query("INSERT INTO channel (id, workspace_id, connector_id, external_id, display_name) VALUES (?, ?, 'sandbox', ?, 'Chan')", [ids.channel, ids.ws, `ext-${ids.channel}`]);
  await conn.query('INSERT INTO piece (id, workspace_id) VALUES (?, ?)', [ids.piece, ids.ws]);
  await conn.query(
    "INSERT INTO delivery (id, workspace_id, piece_id, channel_id, occurrence_at, prepare_at, due_at) VALUES (?, ?, ?, ?, '2026-12-01 10:00:00.000', '2026-12-01 09:50:00.000', '2026-12-01 10:00:00.000')",
    [ids.delivery, ids.ws, ids.piece, ids.channel],
  );
  await conn.query('INSERT INTO part (id, workspace_id, delivery_id, seq) VALUES (?, ?, ?, 1)', [ids.part, ids.ws, ids.delivery]);
  return ids;
}

const insertAttempt = "INSERT INTO attempt (id, workspace_id, part_id, attempt_no, idem_key, deadline_at) VALUES (?, ?, ?, ?, ?, DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 60 SECOND))";

describe('MariaDB schema', () => {
  let a: Connection;
  let b: Connection;

  beforeAll(async () => {
    a = await tdb().connect();
    b = await tdb().connect();
  });

  it('builds every table from nothing, in exact-compare collation, on InnoDB', async () => {
    const found = await rows(a, 'SELECT table_name AS name, engine, table_collation AS collation FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name', [tdb().name]);
    expect(found.map((r) => r.name)).toEqual(EXPECTED_TABLES);
    expect(new Set(found.map((r) => r.engine))).toEqual(new Set(['InnoDB']));
    expect(new Set(found.map((r) => r.collation))).toEqual(new Set(['utf8mb4_bin']));
    // No id column is CHAR: a stored generated column cannot be built from one (error 1901).
    const chars = await rows(a, "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = ? AND data_type = 'char'", [tdb().name]);
    expect(chars).toEqual([]);
  });

  it('stores instants in UTC with milliseconds, maintains updated_at, and compares text exactly', async () => {
    const id = randomUUID();
    await a.query('INSERT INTO workspace (id, name) VALUES (?, ?)', [id, 'Zone']);
    const [before] = await rows(a, 'SELECT created_at, updated_at, UTC_TIMESTAMP(3) AS now FROM workspace WHERE id = ?', [id]);
    expect(String(before?.created_at)).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/);
    expect(Math.abs(Date.parse(`${String(before?.created_at).replace(' ', 'T')}Z`) - Date.parse(`${String(before?.now).replace(' ', 'T')}Z`))).toBeLessThan(5000);
    await new Promise((r) => setTimeout(r, 20));
    await a.query('UPDATE workspace SET name = ? WHERE id = ?', ['Zone 2', id]);
    const [after] = await rows(a, 'SELECT created_at, updated_at FROM workspace WHERE id = ?', [id]);
    expect(after?.created_at).toBe(before?.created_at);
    expect(String(after?.updated_at) > String(before?.updated_at)).toBe(true);
    // Two platform account ids that differ only in case are two different accounts.
    const ws = randomUUID();
    await a.query('INSERT INTO workspace (id, name) VALUES (?, ?)', [ws, 'Case']);
    await a.query("INSERT INTO channel (workspace_id, connector_id, external_id, display_name) VALUES (?, 'youtube', 'UCabc', 'One')", [ws]);
    expect(await refusal(() => a.query("INSERT INTO channel (workspace_id, connector_id, external_id, display_name) VALUES (?, 'youtube', 'UCABC', 'Two')", [ws]))).toBeNull();
  });

  it('allows one live channel per platform account, and the same account again once removed', async () => {
    const ws = randomUUID();
    await a.query('INSERT INTO workspace (id, name) VALUES (?, ?)', [ws, 'Channels']);
    const first = randomUUID();
    await a.query("INSERT INTO channel (id, workspace_id, connector_id, external_id, display_name) VALUES (?, ?, 'instagram', 'acct-1', 'A')", [first, ws]);
    expect((await refusal(() => a.query("INSERT INTO channel (workspace_id, connector_id, external_id, display_name) VALUES (?, 'instagram', 'acct-1', 'B')", [ws])))?.errno).toBe(ER_DUP_ENTRY);
    // Many accounts on one platform are fine (ADR 0004: many channels per platform).
    expect(await refusal(() => a.query("INSERT INTO channel (workspace_id, connector_id, external_id, display_name) VALUES (?, 'instagram', 'acct-2', 'C')", [ws]))).toBeNull();
    await a.query('UPDATE channel SET deleted_at = UTC_TIMESTAMP(3) WHERE id = ?', [first]);
    expect(await refusal(() => a.query("INSERT INTO channel (workspace_id, connector_id, external_id, display_name) VALUES (?, 'instagram', 'acct-1', 'D')", [ws]))).toBeNull();
  });

  it('ledger I1, I2, I3, I4: one open attempt, one success, and no attempt after a success', async () => {
    const f = await fixture(a);
    // I1: a new attempt must start as dispatching.
    expect((await refusal(() => a.query("INSERT INTO attempt (workspace_id, part_id, attempt_no, idem_key, outcome, deadline_at) VALUES (?, ?, 1, 'k', 'accepted', DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 60 SECOND))", [f.ws, f.part])))?.errno).toBe(ER_SIGNAL);
    const first = randomUUID();
    await a.query(insertAttempt, [first, f.ws, f.part, 1, 'k1']);
    // I2: a second open attempt is refused, also while the first is unknown.
    expect((await refusal(() => a.query(insertAttempt, [randomUUID(), f.ws, f.part, 2, 'k2'])))?.errno).toBe(ER_DUP_ENTRY);
    await a.query("UPDATE attempt SET outcome = 'unknown' WHERE id = ?", [first]);
    expect((await refusal(() => a.query(insertAttempt, [randomUUID(), f.ws, f.part, 2, 'k2'])))?.errno).toBe(ER_DUP_ENTRY);
    // unknown -> reconciled_absent closes it; a new attempt may then open.
    await a.query("UPDATE attempt SET outcome = 'reconciled_absent' WHERE id = ?", [first]);
    const second = randomUUID();
    await a.query(insertAttempt, [second, f.ws, f.part, 2, 'k2']);
    // I6: accepted needs a platform id.
    expect((await refusal(() => a.query("UPDATE attempt SET outcome = 'accepted' WHERE id = ?", [second])))?.errno).toBe(ER_CONSTRAINT_FAILED);
    await a.query("UPDATE attempt SET outcome = 'accepted', platform_id = 'post-1' WHERE id = ?", [second]);
    // I4: no new attempt on a part that already succeeded.
    expect((await refusal(() => a.query(insertAttempt, [randomUUID(), f.ws, f.part, 3, 'k3'])))?.errno).toBe(ER_SIGNAL);
    const [count] = await rows(a, "SELECT COUNT(*) AS n FROM attempt WHERE part_id = ? AND outcome IN ('accepted', 'reconciled_found')", [f.part]);
    expect(Number(count?.n)).toBe(1);
  });

  it('ledger under a race: of many simultaneous attempts on one part, exactly one opens', async () => {
    const f = await fixture(a);
    const conns = [a, b, await tdb().connect(), await tdb().connect(), await tdb().connect(), await tdb().connect()];
    for (let round = 0; round < 10; round++) {
      const results = await Promise.allSettled(conns.map((c, i) => c.query(insertAttempt, [randomUUID(), f.ws, f.part, 100 + round * 10 + i, `race-${round}-${i}`])));
      const winners = results.filter((r) => r.status === 'fulfilled').length;
      expect(winners, `round ${round}`).toBe(1);
      // A loser is refused either as a duplicate or, when two of them wait on each other's lock,
      // as a deadlock victim. Both mean "you lost; nothing was written". The engine must treat a
      // deadlock on this insert exactly like the duplicate: someone else holds the attempt.
      for (const r of results) if (r.status === 'rejected') expect([ER_DUP_ENTRY, ER_DEADLOCK]).toContain((r.reason as { errno?: number }).errno);
      // Close the winner so the next round starts with no open attempt.
      await a.query("UPDATE attempt SET outcome = 'not_sent' WHERE part_id = ? AND outcome = 'dispatching'", [f.part]);
    }
    const [open] = await rows(a, "SELECT COUNT(*) AS n FROM attempt WHERE part_id = ? AND outcome IN ('dispatching', 'unknown')", [f.part]);
    expect(Number(open?.n)).toBe(0);
  });

  it('ledger I3 under a race: two reconciles of two parts cannot both record the same success twice', async () => {
    const f = await fixture(a);
    const one = randomUUID();
    await a.query(insertAttempt, [one, f.ws, f.part, 1, 'k1']);
    await a.query("UPDATE attempt SET outcome = 'unknown' WHERE id = ?", [one]);
    // The same attempt resolved from two connections at once: one change wins, the other sees it done.
    const results = await Promise.allSettled([
      a.query("UPDATE attempt SET outcome = 'reconciled_found', platform_id = 'p-1' WHERE id = ? AND outcome = 'unknown'", [one]),
      b.query("UPDATE attempt SET outcome = 'reconciled_found', platform_id = 'p-2' WHERE id = ? AND outcome = 'unknown'", [one]),
    ]);
    const changed = results.map((r) => (r.status === 'fulfilled' ? (r.value[0] as { affectedRows: number }).affectedRows : 0));
    expect(changed.reduce((x, y) => x + y, 0)).toBe(1);
    const [row] = await rows(a, 'SELECT outcome, platform_id FROM attempt WHERE id = ?', [one]);
    expect(row?.outcome).toBe('reconciled_found');
    // I10: the recorded platform id never changes afterwards.
    expect((await refusal(() => a.query("UPDATE attempt SET platform_id = 'other' WHERE id = ?", [one])))?.errno).toBe(ER_SIGNAL);
  });

  it('ledger: outcomes only move forward, identity is fixed, and attempts are never deleted', async () => {
    const f = await fixture(a);
    const id = randomUUID();
    await a.query(insertAttempt, [id, f.ws, f.part, 1, 'k1']);
    expect((await refusal(() => a.query("UPDATE attempt SET outcome = 'reconciled_found', platform_id = 'x' WHERE id = ?", [id])))?.errno).toBe(ER_SIGNAL);
    expect((await refusal(() => a.query("UPDATE attempt SET idem_key = 'changed' WHERE id = ?", [id])))?.errno).toBe(ER_SIGNAL);
    await a.query("UPDATE attempt SET outcome = 'rejected' WHERE id = ?", [id]);
    expect((await refusal(() => a.query("UPDATE attempt SET outcome = 'dispatching' WHERE id = ?", [id])))?.errno).toBe(ER_SIGNAL);
    // A missing permalink may still be filled in later.
    expect(await refusal(() => a.query("UPDATE attempt SET permalink = 'https://example.com/p' WHERE id = ?", [id]))).toBeNull();
    expect((await refusal(() => a.query('DELETE FROM attempt WHERE id = ?', [id])))?.errno).toBe(ER_SIGNAL);
    // The part cannot be deleted from under its ledger either.
    expect((await refusal(() => a.query('DELETE FROM part WHERE id = ?', [f.part])))?.errno).toBe(ER_ROW_IS_REFERENCED);
  });

  it('part guard: live stays live, replaced stays replaced, and a platform id never changes', async () => {
    const f = await fixture(a);
    await a.query("UPDATE part SET state = 'live', platform_id = 'post-9' WHERE id = ?", [f.part]);
    expect((await refusal(() => a.query("UPDATE part SET state = 'pending' WHERE id = ?", [f.part])))?.errno).toBe(ER_SIGNAL);
    expect((await refusal(() => a.query("UPDATE part SET platform_id = 'post-10' WHERE id = ?", [f.part])))?.errno).toBe(ER_SIGNAL);
    await a.query("UPDATE part SET state = 'replaced' WHERE id = ?", [f.part]);
    expect((await refusal(() => a.query("UPDATE part SET state = 'live' WHERE id = ?", [f.part])))?.errno).toBe(ER_SIGNAL);
  });

  it('tenancy without row-level security: a row cannot point into another workspace', async () => {
    const one = await fixture(a);
    const two = await fixture(a);
    // A delivery in workspace two pointing at workspace one's piece or channel.
    expect((await refusal(() =>
      a.query("INSERT INTO delivery (workspace_id, piece_id, channel_id, occurrence_at, prepare_at, due_at) VALUES (?, ?, ?, '2026-12-02 10:00:00', '2026-12-02 09:00:00', '2026-12-02 10:00:00')", [two.ws, one.piece, two.channel]),
    ))?.errno).toBe(ER_NO_REFERENCED_ROW);
    expect((await refusal(() => a.query('INSERT INTO part (workspace_id, delivery_id, seq) VALUES (?, ?, 2)', [two.ws, one.delivery])))?.errno).toBe(ER_NO_REFERENCED_ROW);
    expect((await refusal(() => a.query(insertAttempt, [randomUUID(), two.ws, one.part, 1, 'cross'])))?.errno).toBe(ER_NO_REFERENCED_ROW);
    const campaign = randomUUID();
    await a.query("INSERT INTO campaign (id, workspace_id, name, name_key) VALUES (?, ?, 'Launch', 'launch')", [campaign, one.ws]);
    expect((await refusal(() => a.query('UPDATE piece SET campaign_id = ? WHERE id = ?', [campaign, two.piece])))?.errno).toBe(ER_NO_REFERENCED_ROW);
    expect(await refusal(() => a.query('UPDATE piece SET campaign_id = ? WHERE id = ?', [campaign, one.piece]))).toBeNull();
  });

  it('closed sets and append-only logs are enforced', async () => {
    const f = await fixture(a);
    expect((await refusal(() => a.query("UPDATE delivery SET state = 'bogus' WHERE id = ?", [f.delivery])))?.errno).toBe(ER_CONSTRAINT_FAILED);
    expect((await refusal(() => a.query("UPDATE delivery SET prepare_at = '2027-01-01 00:00:00' WHERE id = ?", [f.delivery])))?.errno).toBe(ER_CONSTRAINT_FAILED);
    const change = randomUUID();
    await a.query("INSERT INTO delivery_state_change (id, workspace_id, delivery_id, from_state, to_state, actor) VALUES (?, ?, ?, 'draft', 'scheduled', 'user')", [change, f.ws, f.delivery]);
    expect((await refusal(() => a.query("UPDATE delivery_state_change SET reason = 'edited' WHERE id = ?", [change])))?.errno).toBe(ER_SIGNAL);
    expect((await refusal(() => a.query('DELETE FROM delivery_state_change WHERE id = ?', [change])))?.errno).toBe(ER_SIGNAL);
    const event = randomUUID();
    await a.query("INSERT INTO event (id, workspace_id, type, subject_kind) VALUES (?, ?, 'delivery.failed', 'delivery')", [event, f.ws]);
    expect((await refusal(() => a.query("UPDATE event SET type = 'delivery.published' WHERE id = ?", [event])))?.errno).toBe(ER_SIGNAL);
    expect((await refusal(() => a.query('DELETE FROM event WHERE id = ?', [event])))?.errno).toBe(ER_SIGNAL);
    expect((await refusal(() => a.query("INSERT INTO event (workspace_id, type, subject_kind) VALUES (?, 'NotAType', 'delivery')", [f.ws])))?.errno).toBe(ER_CONSTRAINT_FAILED);
    // The event order number only grows.
    await a.query("INSERT INTO event (workspace_id, type, subject_kind) VALUES (?, 'delivery.failed', 'delivery')", [f.ws]);
    const seqs = (await rows(a, 'SELECT seq FROM event WHERE workspace_id = ? ORDER BY created_at, seq', [f.ws])).map((r) => Number(r.seq));
    expect(seqs[1]).toBeGreaterThan(seqs[0] ?? Infinity);
    // The maintenance job alone may prune the logs.
    const m = await tdb().connect();
    await m.query("SET @cloudy_maintenance = 'on'");
    expect(await refusal(() => m.query('DELETE FROM event WHERE id = ?', [event]))).toBeNull();
  });

  it('the first user is the owner; a second one without an invite is refused, also when two sign-ups race (ADR 0009)', async () => {
    const user = (id: string, email: string): [string, unknown[]] => ['INSERT INTO `user` (id, name, email, emailVerified) VALUES (?, ?, ?, 0)', [id, 'Owner', email]];
    const [x, y] = [await tdb().connect(), await tdb().connect()];
    const results = await Promise.allSettled([x.query(...user(randomUUID(), 'one@example.com')), y.query(...user(randomUUID(), 'two@example.com'))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const [n] = await rows(a, 'SELECT COUNT(*) AS n FROM `user`');
    expect(Number(n?.n)).toBe(1);
    const again = await refusal(() => a.query(...user(randomUUID(), 'three@example.com')));
    expect(again?.errno).toBe(ER_SIGNAL);
    expect(again?.message).toContain('a new account needs an invite');
    // Tests that need more users say so on their own connection.
    const t = await tdb().connect();
    await t.query("SET @cloudy_allow_additional_users = 'on'");
    expect(await refusal(() => t.query(...user(randomUUID(), 'four@example.com')))).toBeNull();
  });

  it('the job queue: two workers each claim a different job without waiting', async () => {
    const f1 = await fixture(a);
    const f2 = await fixture(a);
    for (const f of [f1, f2]) {
      await a.query("INSERT INTO engine_job (delivery_id, workspace_id, channel_id, phase, token, enqueued_at, stale_at) VALUES (?, ?, ?, 'commit', ?, UTC_TIMESTAMP(3), DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 5 MINUTE))", [f.delivery, f.ws, f.channel, randomUUID()]);
    }
    // The claim must walk an index in the order it sorts by. Then LIMIT 1 stops at the first free
    // row and locks only that one. Sorting by a column with no such index makes MariaDB read, and
    // lock, every candidate row first, and the second worker finds nothing left to claim.
    const claim = 'SELECT delivery_id FROM engine_job FORCE INDEX (engine_job_claim_idx) WHERE claimed_at IS NULL AND run_at <= UTC_TIMESTAMP(3) ORDER BY run_at LIMIT 1 FOR UPDATE SKIP LOCKED';
    await a.query('START TRANSACTION');
    await b.query('START TRANSACTION');
    try {
      const [first] = await rows(a, claim);
      const started = Date.now();
      const [second] = await rows(b, claim);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(first?.delivery_id).toBeDefined();
      expect(second?.delivery_id).toBeDefined();
      expect(second?.delivery_id).not.toBe(first?.delivery_id);
      expect([f1.delivery, f2.delivery].sort()).toEqual([first?.delivery_id, second?.delivery_id].sort());
      // A third worker finds nothing free, at once, instead of waiting.
      const c = await tdb().connect();
      await c.query('START TRANSACTION');
      expect(await rows(c, claim)).toEqual([]);
      await c.query('ROLLBACK');
    } finally {
      await a.query('ROLLBACK');
      await b.query('ROLLBACK');
    }
  });
});
