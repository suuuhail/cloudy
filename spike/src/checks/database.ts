/**
 * Database check: can this MariaDB do what the publishing engine needs?
 *
 * Each probe is independent and reports ok or the database's own error, so one unsupported
 * feature never hides the others. Probes marked `required` are the ones the engine's
 * at-most-once guarantee and the cron-driven dispatcher depend on (docs/PLAN.md §3.2).
 *
 * Everything is created under a random `spike_probe_<id>_` prefix and dropped at the end.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { sleep, type Json } from '../lib/data';
import {
  closeConnection,
  dbConfigFromEnv,
  dbError,
  execute,
  loadMysql,
  openConnection,
  query,
  type Connection,
  type DbError,
} from '../lib/db';

interface Probe {
  name: string;
  required: boolean;
  ok: boolean;
  why: string;
  ms: number;
  detail?: unknown;
  error?: DbError;
}

/** Runs `action`, which the database must refuse. Returns the error number it refused with. */
async function expectRefused(action: () => Promise<unknown>, allowedErrnos: number[] | null): Promise<number> {
  try {
    await action();
  } catch (err) {
    const errno = dbError(err).errno ?? -1;
    if (allowedErrnos === null || allowedErrnos.includes(errno)) return errno;
    throw err;
  }
  throw new Error('the database accepted a statement it should have refused');
}

const ER_DUP_ENTRY = 1062;
const ER_NO_REFERENCED_ROW = 1452;
const ER_LOCK_WAIT_TIMEOUT = 1205;
const ER_LOCK_NOWAIT = 3572; // MySQL 8
const ER_CONSTRAINT_FAILED = 4025; // MariaDB
const ER_CHECK_CONSTRAINT_VIOLATED = 3819; // MySQL 8

export async function databaseCheck(): Promise<Json> {
  const cfg = dbConfigFromEnv();
  if ('missing' in cfg) {
    return {
      configured: false,
      missing: cfg.missing,
      hint: 'Create a MySQL database in hPanel, then set DB_NAME, DB_USER and DB_PASSWORD in the environment variables.',
    };
  }
  const mysql = await loadMysql();
  if ('loadError' in mysql) return { configured: true, ok: false, driverLoadError: mysql.loadError };

  const connectStarted = Date.now();
  let a: Connection;
  try {
    a = await openConnection(mysql, cfg);
  } catch (err) {
    return { configured: true, ok: false, host: cfg.host, port: cfg.port, connectError: dbError(err) };
  }
  const connectMs = Date.now() - connectStarted;

  const probes: Probe[] = [];
  const probe = async (name: string, required: boolean, why: string, run: () => Promise<unknown>): Promise<boolean> => {
    const started = Date.now();
    try {
      const detail = await run();
      probes.push({ name, required, ok: true, why, ms: Date.now() - started, ...(detail === undefined ? {} : { detail }) });
      return true;
    } catch (err) {
      probes.push({ name, required, ok: false, why, ms: Date.now() - started, error: dbError(err) });
      return false;
    }
  };

  const prefix = `spike_probe_${randomBytes(3).toString('hex')}_`;
  const T = {
    attempt: `\`${prefix}attempt\``,
    job: `\`${prefix}job\``,
    parent: `\`${prefix}parent\``,
    child: `\`${prefix}child\``,
    uuid: `\`${prefix}uuid\``,
  };
  const workspace = randomUUID();
  const insertAttempt = `INSERT INTO ${T.attempt} (workspace_id, part_id, outcome, dispatched_at) VALUES (?, ?, ?, UTC_TIMESTAMP(3))`;
  let b: Connection | null = null;
  let server: Json = {};

  try {
    b = await openConnection(mysql, cfg);
    const second = b;

    await probe('version', true, 'MariaDB 10.6 or newer (or MySQL 8) is needed for SKIP LOCKED', async () => {
      const [row] = await query(a, 'SELECT VERSION() AS version, @@version_comment AS comment');
      const version = String(row?.version ?? '');
      const comment = String(row?.comment ?? '');
      const match = /^(\d+)\.(\d+)/.exec(version);
      const major = Number(match?.[1] ?? 0);
      const minor = Number(match?.[2] ?? 0);
      const mariadb = /mariadb/i.test(version) || /mariadb/i.test(comment);
      server = { version, comment, mariadb, major, minor };
      const recentEnough = mariadb ? major > 10 || (major === 10 && minor >= 6) : major >= 8;
      if (!recentEnough) throw new Error(`version ${version} is older than MariaDB 10.6 / MySQL 8.0`);
      return server;
    });

    await probe('variables', false, 'Server settings that affect the port (limits, defaults, time zone)', async () => {
      const names = [
        'tx_isolation', 'transaction_isolation', 'time_zone', 'system_time_zone', 'sql_mode', 'max_allowed_packet',
        'wait_timeout', 'interactive_timeout', 'max_connections', 'max_user_connections', 'innodb_lock_wait_timeout',
        'character_set_server', 'collation_server', 'lower_case_table_names', 'innodb_version', 'default_storage_engine',
        'innodb_buffer_pool_size', 'event_scheduler', 'max_statement_time',
      ];
      const rows = await query(a, `SHOW VARIABLES WHERE Variable_name IN (${names.map(() => '?').join(', ')})`, names);
      return Object.fromEntries(rows.map((r) => [String(r.Variable_name), r.Value]));
    });

    await probe('session_settings', true, 'The engine assumes READ COMMITTED and stores every instant in UTC', async () => {
      for (const conn of [a, second]) {
        await conn.query('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED');
        await conn.query("SET time_zone = '+00:00'");
      }
      let lockWaitTimeoutSet = true;
      try {
        // Makes a blocked statement fail in 3 s instead of hanging the check.
        for (const conn of [a, second]) await conn.query('SET SESSION innodb_lock_wait_timeout = 3');
      } catch {
        lockWaitTimeoutSet = false;
      }
      const [row] = await query(a, 'SELECT @@session.time_zone AS tz, UTC_TIMESTAMP(3) AS utc, NOW(3) AS now');
      let isolation: unknown = null;
      for (const variable of ['tx_isolation', 'transaction_isolation']) {
        try {
          const [r] = await query(a, `SELECT @@session.${variable} AS v`);
          isolation = r?.v;
          break;
        } catch {
          // The variable has a different name on MariaDB and MySQL: try the next one.
        }
      }
      if (String(row?.utc) !== String(row?.now)) throw new Error('NOW() still differs from UTC after SET time_zone');
      return { timeZone: row?.tz, isolation, lockWaitTimeoutSet };
    });

    await probe('grants', false, 'What the database user may do (migrations need CREATE, ALTER, INDEX, DROP)', async () => {
      const rows = await query(a, 'SHOW GRANTS FOR CURRENT_USER');
      // Everything from IDENTIFIED on is how the user signs in (a password hash, in one spelling or another): cut it.
      return rows.map((r) => String(Object.values(r)[0]).replace(/\s+IDENTIFIED\b.*$/is, ' IDENTIFIED <hidden>'));
    });

    const ledgerTable = await probe(
      'generated_unique_columns',
      true,
      'Replaces Postgres partial unique indexes: the ledger rules "one open attempt" and "one success" per part',
      async () => {
        // MariaDB refuses a stored generated column built from a CHAR column (error 1901): how a
        // CHAR value reads back depends on a session setting, so it is not allowed to be stored.
        // Try the id column types in order and keep the first the server accepts; the rest of the
        // check then runs on that table. The answer decides the id type for the real schema.
        const tried: Record<string, string> = {};
        for (const idType of ['CHAR(36)', 'VARCHAR(36)', 'UUID']) {
          try {
            await a.query(`DROP TABLE IF EXISTS ${T.attempt}`);
            await a.query(
              `CREATE TABLE ${T.attempt} (
                 id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
                 workspace_id ${idType} NOT NULL,
                 part_id ${idType} NOT NULL,
                 outcome VARCHAR(32) NOT NULL,
                 dispatched_at DATETIME(3) NOT NULL,
                 meta JSON NULL,
                 open_part_id ${idType} AS (CASE WHEN outcome IN ('dispatching', 'unknown') THEN part_id END) STORED,
                 won_part_id ${idType} AS (CASE WHEN outcome IN ('accepted', 'reconciled_found') THEN part_id END) STORED,
                 PRIMARY KEY (id),
                 UNIQUE KEY uq_open_attempt (open_part_id),
                 UNIQUE KEY uq_won_attempt (won_part_id)
               ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
            );
            tried[idType] = 'ok';
            return { idColumnType: idType, tried };
          } catch (err) {
            const e = dbError(err);
            tried[idType] = `refused (${e.errno ?? '?'}): ${e.message.slice(0, 160)}`;
          }
        }
        throw new Error(`no id column type works for the ledger columns: ${JSON.stringify(tried)}`);
      },
    );

    if (ledgerTable) {
      await probe('ledger_one_open_attempt', true, 'Engine rule I2: at most one attempt in flight per part, even when two workers race', async () => {
        const part = randomUUID();
        const first = await execute(a, insertAttempt, [workspace, part, 'dispatching']);
        await expectRefused(() => execute(a, insertAttempt, [workspace, part, 'unknown']), [ER_DUP_ENTRY]);
        await execute(a, insertAttempt, [workspace, part, 'rejected']);
        await execute(a, insertAttempt, [workspace, part, 'not_sent']);
        await execute(a, `UPDATE ${T.attempt} SET outcome = 'rejected' WHERE id = ?`, [first.insertId]);
        await execute(a, insertAttempt, [workspace, part, 'dispatching']);

        const racePart = randomUUID();
        const race = await Promise.allSettled([
          execute(a, insertAttempt, [workspace, racePart, 'dispatching']),
          execute(second, insertAttempt, [workspace, racePart, 'dispatching']),
        ]);
        const winners = race.filter((r) => r.status === 'fulfilled').length;
        if (winners !== 1) throw new Error(`${winners} of 2 racing inserts succeeded; exactly 1 must`);
        return { secondOpenAttemptRefused: true, closedAttemptsUnlimited: true, newAttemptAfterClose: true, raceWinners: winners };
      });

      await probe('ledger_one_success', true, 'Engine rule I3: a part can be recorded as published only once', async () => {
        const part = randomUUID();
        await execute(a, insertAttempt, [workspace, part, 'accepted']);
        await expectRefused(() => execute(a, insertAttempt, [workspace, part, 'reconciled_found']), [ER_DUP_ENTRY]);
        return { secondSuccessRefused: true };
      });

      await probe('insert_returning', false, 'Saves a re-read after INSERT (the code uses RETURNING in 19 places)', async () => {
        const rows = await query(a, `${insertAttempt} RETURNING id, outcome`, [workspace, randomUUID(), 'not_sent']);
        if (rows.length !== 1) throw new Error('INSERT ... RETURNING returned no row');
        return rows[0];
      });

      await probe('update_returning', false, 'Not expected on MariaDB; the port re-reads after UPDATE instead', async () => {
        const { insertId } = await execute(a, insertAttempt, [workspace, randomUUID(), 'not_sent']);
        const rows = await query(a, `UPDATE ${T.attempt} SET outcome = 'rejected' WHERE id = ? RETURNING id, outcome`, [insertId]);
        if (rows.length !== 1) throw new Error('UPDATE ... RETURNING returned no row');
        return rows[0];
      });

      await probe('delete_returning', false, 'Useful for claiming and removing a job in one statement', async () => {
        const { insertId } = await execute(a, insertAttempt, [workspace, randomUUID(), 'not_sent']);
        const rows = await query(a, `DELETE FROM ${T.attempt} WHERE id = ? RETURNING id`, [insertId]);
        if (rows.length !== 1) throw new Error('DELETE ... RETURNING returned no row');
        return rows[0];
      });

      await probe('window_functions', true, 'Fair dispatch ranks each workspace\'s due deliveries with ROW_NUMBER()', async () => {
        const rows = await query(a, `SELECT part_id, ROW_NUMBER() OVER (PARTITION BY part_id ORDER BY id) AS rn FROM ${T.attempt} LIMIT 3`);
        if (rows.length === 0) throw new Error('window query returned no rows');
        return { rows: rows.length };
      });

      await probe('json', true, 'Prepared references, settings and probe data are stored as JSON', async () => {
        const meta = JSON.stringify({ a: { b: 5 }, tags: ['x'] });
        const { insertId } = await execute(
          a,
          `INSERT INTO ${T.attempt} (workspace_id, part_id, outcome, dispatched_at, meta) VALUES (?, ?, 'not_sent', UTC_TIMESTAMP(3), ?)`,
          [workspace, randomUUID(), meta],
        );
        const [row] = await query(a, `SELECT JSON_VALUE(meta, '$.a.b') AS v, JSON_EXTRACT(meta, '$.tags[0]') AS tag, meta FROM ${T.attempt} WHERE id = ?`, [insertId]);
        if (String(row?.v) !== '5') throw new Error(`JSON_VALUE returned ${String(row?.v)}, expected 5`);
        let invalidJsonRefused = true;
        try {
          await expectRefused(
            () => execute(a, `INSERT INTO ${T.attempt} (workspace_id, part_id, outcome, dispatched_at, meta) VALUES (?, ?, 'not_sent', UTC_TIMESTAMP(3), 'not json')`, [workspace, randomUUID()]),
            null,
          );
        } catch {
          invalidJsonRefused = false;
        }
        return { jsonValue: row?.v, jsonExtract: row?.tag, driverReturnsMetaAs: typeof row?.meta, invalidJsonRefused };
      });

      await probe('datetime_milliseconds', true, 'Due times and attempt times need millisecond precision, stored as UTC', async () => {
        const stamp = '2026-03-29 01:30:00.123';
        const { insertId } = await execute(
          a,
          `INSERT INTO ${T.attempt} (workspace_id, part_id, outcome, dispatched_at) VALUES (?, ?, 'not_sent', ?)`,
          [workspace, randomUUID(), stamp],
        );
        const [row] = await query(a, `SELECT dispatched_at FROM ${T.attempt} WHERE id = ?`, [insertId]);
        if (String(row?.dispatched_at) !== stamp) throw new Error(`stored ${stamp}, read back ${String(row?.dispatched_at)}`);
        return { roundTrip: stamp };
      });
    }

    const jobTable = await probe('job_table', true, 'A small queue table replaces pg-boss', async () => {
      await a.query(
        `CREATE TABLE ${T.job} (
           id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
           state VARCHAR(16) NOT NULL,
           KEY ix_state (state, id)
         ) ENGINE=InnoDB`,
      );
      await a.query(`INSERT INTO ${T.job} (state) VALUES ('queued'), ('queued'), ('queued')`);
    });

    if (jobTable) {
      await probe('skip_locked', true, 'Two workers must each claim a different job without waiting for each other', async () => {
        const claim = `SELECT id FROM ${T.job} WHERE state = 'queued' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`;
        await a.query('START TRANSACTION');
        await second.query('START TRANSACTION');
        try {
          const [first] = await query(a, claim);
          const started = Date.now();
          const [other] = await query(second, claim);
          const secondWaitedMs = Date.now() - started;
          if (!first || !other) throw new Error('a claim returned no row');
          if (first.id === other.id) throw new Error('both connections claimed the same row');
          return { firstClaimed: first.id, secondClaimed: other.id, secondWaitedMs };
        } finally {
          await a.query('ROLLBACK');
          await second.query('ROLLBACK');
        }
      });

      await probe('nowait', false, 'Lets a worker give up at once on a locked row', async () => {
        await a.query('START TRANSACTION');
        await second.query('START TRANSACTION');
        try {
          const [row] = await query(a, `SELECT id FROM ${T.job} ORDER BY id LIMIT 1 FOR UPDATE`);
          const started = Date.now();
          const errno = await expectRefused(
            () => query(second, `SELECT id FROM ${T.job} WHERE id = ? FOR UPDATE NOWAIT`, [row?.id]),
            [ER_LOCK_WAIT_TIMEOUT, ER_LOCK_NOWAIT],
          );
          return { refusedWithErrno: errno, afterMs: Date.now() - started };
        } finally {
          await a.query('ROLLBACK');
          await second.query('ROLLBACK');
        }
      });
    }

    await probe('get_lock', true, 'Replaces Postgres advisory locks: one engine tick at a time, single-flight token refresh', async () => {
      const name = `${prefix}lock`;
      const acquire = async (conn: Connection): Promise<number> => Number((await query(conn, 'SELECT GET_LOCK(?, 0) AS v', [name]))[0]?.v);
      const release = async (conn: Connection): Promise<number> => Number((await query(conn, 'SELECT RELEASE_LOCK(?) AS v', [name]))[0]?.v);
      if ((await acquire(a)) !== 1) throw new Error('could not take a free lock');
      if ((await acquire(second)) !== 0) throw new Error('a second connection took a lock that was already held');
      if ((await release(a)) !== 1) throw new Error('could not release the lock');
      if ((await acquire(second)) !== 1) throw new Error('the lock was not free after release');
      await release(second);

      // A cron run killed mid-way must not block the next one: the lock has to die with its connection.
      const doomed = await openConnection(mysql, cfg);
      if ((await acquire(doomed)) !== 1) throw new Error('could not take the lock on a third connection');
      doomed.destroy();
      const started = Date.now();
      let freed = false;
      while (Date.now() - started < 5000) {
        if ((await acquire(a)) === 1) {
          freed = true;
          break;
        }
        await sleep(200);
      }
      if (!freed) throw new Error('the lock was still held 5 s after its connection died');
      await release(a);
      return { exclusive: true, freedAfterConnectionDiedMs: Date.now() - started };
    });

    await probe('common_table_expression', false, 'WITH queries, used by the round-robin claim', async () => {
      const [row] = await query(a, 'WITH x AS (SELECT 1 AS n) SELECT n FROM x');
      if (Number(row?.n) !== 1) throw new Error('WITH query returned the wrong value');
    });

    const tenantTables = await probe('tenant_tables', true, 'Parent and child tables keyed by (workspace_id, id)', async () => {
      await a.query(
        `CREATE TABLE ${T.parent} (
           workspace_id CHAR(36) NOT NULL,
           id CHAR(36) NOT NULL,
           PRIMARY KEY (id),
           UNIQUE KEY uq_workspace_id (workspace_id, id)
         ) ENGINE=InnoDB`,
      );
      await a.query(
        `CREATE TABLE ${T.child} (
           id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
           workspace_id CHAR(36) NOT NULL,
           parent_id CHAR(36) NOT NULL,
           state VARCHAR(16) NOT NULL,
           CONSTRAINT \`${prefix}fk\` FOREIGN KEY (workspace_id, parent_id) REFERENCES ${T.parent} (workspace_id, id),
           CONSTRAINT \`${prefix}ck\` CHECK (state IN ('queued', 'done'))
         ) ENGINE=InnoDB`,
      );
    });

    if (tenantTables) {
      const parentId = randomUUID();
      const insertChild = `INSERT INTO ${T.child} (workspace_id, parent_id, state) VALUES (?, ?, ?)`;
      await probe('composite_foreign_key', true, 'With no row-level security, this stops a row pointing at another workspace\'s data', async () => {
        await execute(a, `INSERT INTO ${T.parent} (workspace_id, id) VALUES (?, ?)`, [workspace, parentId]);
        await execute(a, insertChild, [workspace, parentId, 'queued']);
        await expectRefused(() => execute(a, insertChild, [randomUUID(), parentId, 'queued']), [ER_NO_REFERENCED_ROW]);
        return { crossWorkspaceReferenceRefused: true };
      });

      await probe('check_constraint', false, 'Keeps state columns to their closed set of values', async () => {
        const errno = await expectRefused(() => execute(a, insertChild, [workspace, parentId, 'bogus']), [ER_CONSTRAINT_FAILED, ER_CHECK_CONSTRAINT_VIOLATED]);
        return { refusedWithErrno: errno };
      });
    }

    await probe('uuid_column_type', false, 'MariaDB 10.7+ has a native UUID type (16 bytes instead of 36)', async () => {
      await a.query(`CREATE TABLE ${T.uuid} (id UUID NOT NULL PRIMARY KEY) ENGINE=InnoDB`);
      await a.query(`INSERT INTO ${T.uuid} (id) VALUES (UUID())`);
      const [row] = await query(a, `SELECT id FROM ${T.uuid}`);
      return { sample: row?.id };
    });

    if (ledgerTable) {
      await probe('speed', false, 'Rough cost of small writes and reads on this server', async () => {
        const n = 200;
        const per = (started: number): number => Math.round(((Date.now() - started) / n) * 100) / 100;
        let started = Date.now();
        for (let i = 0; i < n; i++) await execute(a, insertAttempt, [workspace, randomUUID(), 'not_sent']);
        const autocommitInsertMs = per(started);

        started = Date.now();
        await a.query('START TRANSACTION');
        let lastId = 0;
        for (let i = 0; i < n; i++) lastId = (await execute(a, insertAttempt, [workspace, randomUUID(), 'not_sent'])).insertId;
        await a.query('COMMIT');
        const inTransactionInsertMs = per(started);

        started = Date.now();
        for (let i = 0; i < n; i++) await query(a, `SELECT id FROM ${T.attempt} WHERE id = ?`, [lastId - i]);
        return { statements: n, autocommitInsertMs, inTransactionInsertMs, pointSelectMs: per(started) };
      });
    }

    await probe('parallel_connections', false, 'The web app and the cron workers each hold a few connections', async () => {
      const wanted = 12;
      const opened = await Promise.allSettled(Array.from({ length: wanted }, () => openConnection(mysql, cfg)));
      const connections = opened.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
      const firstFailure = opened.find((r) => r.status === 'rejected');
      await Promise.all(connections.map((conn) => closeConnection(conn)));
      return {
        opened: connections.length + 2, // plus the two this check already holds
        attempted: wanted + 2,
        ...(firstFailure && firstFailure.status === 'rejected' ? { firstError: dbError(firstFailure.reason) } : {}),
      };
    });
  } finally {
    for (const conn of [a, b]) {
      try {
        await conn?.query('ROLLBACK');
      } catch {
        // Nothing open to roll back.
      }
    }
    for (const table of [T.child, T.parent, T.attempt, T.job, T.uuid]) {
      try {
        await a.query(`DROP TABLE IF EXISTS ${table}`);
      } catch {
        // Left behind only if the connection died; POST /spike/api/cleanup removes spike_* tables.
      }
    }
    await closeConnection(a);
    await closeConnection(b);
  }

  const failedRequired = probes.filter((p) => p.required && !p.ok).map((p) => p.name);
  return {
    configured: true,
    ok: failedRequired.length === 0,
    failedRequired,
    host: cfg.host,
    port: cfg.port,
    connectMs,
    server,
    probes,
  };
}

/** Drops every table the test app created (spike_run and any leftover spike_probe_* tables). */
export async function dropSpikeTables(): Promise<Json> {
  const cfg = dbConfigFromEnv();
  if ('missing' in cfg) return { configured: false };
  const mysql = await loadMysql();
  if ('loadError' in mysql) return { configured: true, driverLoadError: mysql.loadError };
  let conn: Connection | null = null;
  try {
    conn = await openConnection(mysql, cfg);
    const rows = await query(conn, "SHOW TABLES LIKE 'spike\\_%'");
    const tables = rows.map((r) => String(Object.values(r)[0])).filter((name) => /^spike_[a-z0-9_]+$/.test(name));
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const table of tables) await conn.query(`DROP TABLE IF EXISTS \`${table}\``);
    return { configured: true, dropped: tables };
  } catch (err) {
    return { configured: true, error: dbError(err) };
  } finally {
    await closeConnection(conn);
  }
}
