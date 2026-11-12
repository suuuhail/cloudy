/**
 * Engine aliases for its own tables (migration 0100_engine.sql). The table interfaces live in
 * db/types.ts and are part of `DB`; `edb(db)` is kept as a no-op for existing call sites.
 */
import type { Kysely, Selectable, Transaction } from 'kysely';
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
