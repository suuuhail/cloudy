/**
 * The engine's shared context: dependencies, the engine database handle, the engine clock, options
 * and in-process counters.
 *
 * The database does not separate workspaces for us (MariaDB has no row-level security): every
 * engine query on a tenant table carries `workspace_id = <the delivery's workspace>` itself.
 */
import type { Kysely } from 'kysely';
import type { ConnectorId } from '@cloudclipp/shared';
import type { Config } from '../config/index';
import type { HttpClient } from '../connectors/http';
import type { Connector } from '../connectors/sdk';
import type { Databases } from '../db/index';
import type { Logger } from '../log';
import type { MediaService } from '../media/index';
import type { Vault } from '../vault/index';
import type { EngineOptions } from './config';
import type { EngineDB } from './db';
import type { JobSink } from './jobs';

export interface EngineDeps {
  config: Config;
  dbs: Databases;
  log: Logger;
  vault: Vault;
  media: MediaService;
  http: HttpClient;
  connectors: Readonly<Record<ConnectorId, Connector>>;
  now?: () => Date;
}

/** In-process counters (exposed through health detail and to tests). */
export interface EngineStats {
  ticks: number;
  sweeps: number;
  claimedPrepare: number;
  claimedCommit: number;
  attempts: number;
  /** engine.md §10: a read found a post after reconcile had concluded absent. Should stay 0. */
  foundAfterAbsent: number;
  possibleDuplicates: number;
  missed: number;
  /** Consecutive platform_down failures per connector (engine.md §9: alert after 3). */
  platformDownStreak: Map<string, number>;
}

export interface EngineCore {
  deps: EngineDeps;
  /** The engine's database handle (typed with the engine tables). */
  db: Kysely<EngineDB>;
  opts: EngineOptions;
  log: Logger;
  now(): Date;
  jobs: JobSink;
  stats: EngineStats;
}

export function newStats(): EngineStats {
  return {
    ticks: 0,
    sweeps: 0,
    claimedPrepare: 0,
    claimedCommit: 0,
    attempts: 0,
    foundAfterAbsent: 0,
    possibleDuplicates: 0,
    missed: 0,
    platformDownStreak: new Map(),
  };
}

export class UnknownConnectorForChannel extends Error {
  constructor(id: string) {
    super(`no connector registered for ${id}`);
    this.name = 'UnknownConnectorForChannel';
  }
}

export function connectorFor(core: Pick<EngineCore, 'deps'>, id: string): Connector {
  const c = (core.deps.connectors as Readonly<Record<string, Connector | undefined>>)[id];
  if (!c) throw new UnknownConnectorForChannel(id);
  return c;
}
