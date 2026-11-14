/**
 * Engine aliases for its own tables (migrations-mariadb 0003 and 0004). The table interfaces live
 * in db/types.ts and are part of `DB`; `edb(db)` is kept as a no-op for existing call sites.
 */
import type { Kysely, Selectable, Transaction } from 'kysely';
import { retryOnDeadlock, type RetryOnDeadlockOptions } from '../db/index';
import type { DB, EngineJobPhase, EngineJobTable, EngineTimerKind, EngineTimerTable, RateUsageTable } from '../db/types';

export type { EngineJobTable, EngineTimerTable, RateUsageTable };
export type TimerKind = EngineTimerKind;
export type JobPhase = EngineJobPhase;

export type EngineTables = {
  engine_timer: EngineTimerTable;
  engine_job: EngineJobTable;
  rate_usage: RateUsageTable;
};

export type EngineDB = DB & EngineTables;
export type EngineTimerRow = Selectable<EngineTimerTable>;
export type EngineJobRow = Selectable<EngineJobTable>;

export type EKysely = Kysely<EngineDB>;
export type ETrx = Transaction<EngineDB>;
export type EQueryable = Kysely<EngineDB> | Transaction<EngineDB>;

/** Widens a Kysely instance or transaction to the engine tables (no runtime cost). */
export function edb(db: Transaction<DB>): Transaction<EngineDB>;
export function edb(db: Kysely<DB>): Kysely<EngineDB>;
export function edb(db: Kysely<DB> | Transaction<DB>): Kysely<EngineDB> | Transaction<EngineDB> {
  return db.withTables<EngineTables>() as Kysely<EngineDB> | Transaction<EngineDB>;
}

/**
 * One engine transaction that is run again when it loses a deadlock or a lock wait (errno 1213 /
 * 1205: on MariaDB a lost lock race can end that way where Postgres simply waited).
 *
 * Only for closures that do nothing but database work and that re-read what they decide on inside
 * the closure (the whole closure runs again). Never put a platform call in one, and never use it
 * to open an attempt (a lost race there means "someone else holds it; do not send").
 */
export function engineTx<T>(db: Kysely<EngineDB>, fn: (trx: ETrx) => Promise<T>, opts?: RetryOnDeadlockOptions): Promise<T> {
  return retryOnDeadlock(db as unknown as Kysely<DB>, (trx) => fn(edb(trx)), opts);
}
