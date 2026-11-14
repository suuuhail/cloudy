/**
 * Glue for the API services (pieces, delivery actions): an EngineCore built from the API
 * dependencies, and a typed error the routes turn into problem+json.
 */
import type { ConnectorId } from '@cloudclipp/shared';
import type { Config } from '../config/index';
import type { HttpClient } from '../connectors/http';
import type { Connector } from '../connectors/sdk';
import type { Databases } from '../db/index';
import type { Logger } from '../log';
import type { MediaService } from '../media/index';
import type { Vault } from '../vault/index';
import { defaultEngineOptions } from './config';
import { newStats, type EngineCore } from './core';
import { edb } from './db';
import type { JobSink } from './jobs';

export interface ServiceDeps {
  config: Config;
  dbs: Databases;
  log: Logger;
  vault: Vault;
  media: MediaService;
  http: HttpClient;
  connectors: Readonly<Record<ConnectorId, Connector>>;
  now: () => Date;
}

const noJobs: JobSink = {
  async send() {
    return null;
  },
};

/**
 * An EngineCore for API-side services. They never send jobs: they change rows and ask for a
 * wake-up, and the dispatcher claims the work, so the job sink here does nothing. The services
 * run inside the request's withWorkspace() transaction and pass it explicitly; every query they
 * make names the request's workspace itself (there is no row-level security on MariaDB).
 */
export function serviceCore(deps: ServiceDeps): EngineCore {
  return {
    deps,
    db: edb(deps.dbs.app),
    opts: defaultEngineOptions(),
    log: deps.log.child({ component: 'engine-service' }),
    now: deps.now,
    jobs: noJobs,
    stats: newStats(),
  };
}

export interface FieldError {
  path: string;
  message: string;
  code?: string;
}

export class ServiceError extends Error {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly fieldErrors: FieldError[] | undefined;
  readonly extra: Record<string, unknown> | undefined;
  constructor(status: number, code: string, title: string, detail: string, opts: { fieldErrors?: FieldError[]; extra?: Record<string, unknown> } = {}) {
    super(detail);
    this.name = 'ServiceError';
    this.status = status;
    this.code = code;
    this.title = title;
    this.fieldErrors = opts.fieldErrors;
    this.extra = opts.extra;
  }
}

/** I7: edits are refused while a part is being committed or has an unknown attempt. */
export function publishingInProgress(): ServiceError {
  return new ServiceError(409, 'publishing_in_progress', 'Publishing in progress', 'publishing in progress');
}
