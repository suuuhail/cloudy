/**
 * What a database error means, read from MariaDB's error number.
 *
 * Always test `errno`. mysql2's `err.code` names come from MySQL's table and are wrong or missing
 * for MariaDB-only numbers (a failed CHECK is 4025, which mysql2 labels with an unrelated MySQL
 * name; 1969 has no name at all). The SQLSTATE is in `err.sqlState`, never in `err.code`.
 *
 * Messages are internal: a duplicate-key message quotes the duplicate value. Never send
 * `err.message` to a client, an event payload or a notification.
 */

/** MariaDB error numbers the app reacts to (verified on 11.8.9). */
export const ERRNO = {
  /** A unique key already holds this value. */
  duplicateKey: 1062,
  /** This transaction was chosen as the deadlock victim and rolled back. */
  deadlock: 1213,
  /** Waited too long for a row lock; also `FOR UPDATE NOWAIT` on a locked row. */
  lockTimeout: 1205,
  /** `SIGNAL` from a trigger (sqlState 45000): one of the guard triggers refused the change. */
  signal: 1644,
  /** A CHECK constraint failed. */
  checkViolation: 4025,
  /** Foreign key: the row this one points at does not exist (insert or update of a child). */
  foreignKeyChild: 1452,
  /** Foreign key: other rows still point at this one (delete or update of a parent). */
  foreignKeyParent: 1451,
  /** NULL written to a NOT NULL column. */
  notNull: 1048,
  /** A NOT NULL column without a default was left out. */
  noDefault: 1364,
  /** Text longer than its column (strict mode). */
  tooLong: 1406,
  /** Text that is not a date/time written to a DATETIME column (an ISO string with T and Z). */
  badDatetime: 1292,
  /** The statement ran longer than max_statement_time. */
  statementTimeout: 1969,
} as const;

/**
 * The MariaDB error number of `err`, or undefined when the server did not answer with an error.
 *
 * "The server answered" is what callers conclude from a number (the statement was refused, so
 * nothing was applied). Node's own socket errors also carry an `errno` (ECONNRESET is -104 on
 * Linux, -4077 on Windows), and after one of those the outcome is unknown: they are not
 * returned here. A server error number is positive; a connection that broke has no number
 * (`isConnectionLost()` tells).
 */
export function dbErrno(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const e = err as { errno?: unknown; fatal?: unknown; syscall?: unknown };
  if (typeof e.errno !== 'number' || !Number.isInteger(e.errno) || e.errno <= 0) return undefined;
  // A system call failed (connect, read, write): Node's error, whatever its number.
  if (typeof e.syscall === 'string') return undefined;
  return e.errno;
}

export const isDuplicateKey = (err: unknown): boolean => dbErrno(err) === ERRNO.duplicateKey;

/**
 * The transaction was rolled back as a deadlock victim. Note: a lost unique-key race can be
 * reported this way instead of as a duplicate key (docs/hosting-facts.md, surprise 8).
 */
export const isDeadlock = (err: unknown): boolean => dbErrno(err) === ERRNO.deadlock;

/** Waited too long for a row lock, or `NOWAIT` met a locked row. Only the statement was undone. */
export const isLockTimeout = (err: unknown): boolean => dbErrno(err) === ERRNO.lockTimeout;

/** A guard trigger refused the change (attempt ledger, append-only logs, single owner). */
export const isSignal = (err: unknown): boolean => dbErrno(err) === ERRNO.signal;

export const isCheckViolation = (err: unknown): boolean => dbErrno(err) === ERRNO.checkViolation;

export const isForeignKeyViolation = (err: unknown): boolean => {
  const errno = dbErrno(err);
  return errno === ERRNO.foreignKeyChild || errno === ERRNO.foreignKeyParent;
};

export const isNotNullViolation = (err: unknown): boolean => {
  const errno = dbErrno(err);
  return errno === ERRNO.notNull || errno === ERRNO.noDefault;
};

export const isStatementTimeout = (err: unknown): boolean => dbErrno(err) === ERRNO.statementTimeout;

function messageOf(err: unknown): string {
  if (typeof err !== 'object' || err === null) return '';
  const e = err as { sqlMessage?: unknown; message?: unknown };
  if (typeof e.sqlMessage === 'string') return e.sqlMessage;
  return typeof e.message === 'string' ? e.message : '';
}

/**
 * The key or constraint a refusal names, read from MariaDB's message (mysql2 has no field for it):
 *
 * - duplicate key:  `Duplicate entry '…' for key 'attempt_one_open_per_part_uq'`
 * - CHECK:          ``CONSTRAINT `attempt_accepted_has_id_ck` failed for `db`.`attempt` ``
 * - foreign key:    ``… a foreign key constraint fails (`db`.`piece`, CONSTRAINT `piece_campaign_fk` FOREIGN KEY …``
 *
 * Returns undefined for any other error. A primary key is reported as `PRIMARY`.
 */
export function constraintOf(err: unknown): string | undefined {
  const errno = dbErrno(err);
  const message = messageOf(err);
  if (errno === ERRNO.duplicateKey) {
    // The duplicate value comes first and may itself contain "for key": the name is the last one.
    const m = /for key '([^']+)'\s*$/.exec(message);
    if (!m?.[1]) return undefined;
    // Older servers write `table.key`.
    return m[1].includes('.') ? m[1].slice(m[1].lastIndexOf('.') + 1) : m[1];
  }
  if (errno === ERRNO.checkViolation) return /CONSTRAINT `([^`]+)` failed/.exec(message)?.[1];
  if (errno === ERRNO.foreignKeyChild || errno === ERRNO.foreignKeyParent) return /CONSTRAINT `([^`]+)` FOREIGN KEY/.exec(message)?.[1];
  return undefined;
}

const LOST_CODES = new Set(['PROTOCOL_CONNECTION_LOST', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'PROTOCOL_SEQUENCE_TIMEOUT']);
/** Server-side numbers that mean "this connection is gone": server shutdown, killed, lost during query. */
const LOST_ERRNOS = new Set([1053, 1927, 2006, 2013, 4031]);

/**
 * The connection to the database was lost (closed by the server after 20 s of silence, killed,
 * network gone). Whatever the connection was doing has an unknown outcome unless it was a read
 * or sat inside a transaction (which the server rolled back).
 */
export function isConnectionLost(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { fatal?: unknown; code?: unknown; errno?: unknown; name?: unknown; kind?: unknown };
  if (e.fatal === true) return true;
  if (typeof e.code === 'string' && LOST_CODES.has(e.code)) return true;
  return typeof e.errno === 'number' && LOST_ERRNOS.has(e.errno);
}
