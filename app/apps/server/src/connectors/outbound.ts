/**
 * How a program reaches the platforms: the shared HTTP client (through the outbound proxy when one
 * is set) and, with ENABLE_SANDBOX, its own copy of the Sandbox, which that client answers inside
 * the program (ADR 0023 §7). The website and the cron publisher both start here, so what one
 * sends to the Sandbox the other shows.
 */
import type { Kysely } from 'kysely';
import type { Config } from '../config/index';
import type { DB } from '../db/index';
import type { Logger } from '../log';
import { HttpClient } from './http';
import { createDatabaseSandbox } from './sandbox/db-store';
import { sandboxAddress, type Sandbox } from './sandbox/platform';

export interface Outbound {
  http: HttpClient;
  /** Set when ENABLE_SANDBOX is on: the website's Sandbox feed reads it. */
  sandbox?: Sandbox;
}

export function createOutbound(deps: { config: Pick<Config, 'ENABLE_SANDBOX' | 'OUTBOUND_PROXY_URL'>; db: Kysely<DB>; log: Logger }): Outbound {
  const { config, db, log } = deps;
  const sandbox = config.ENABLE_SANDBOX ? createDatabaseSandbox({ db, log: log.child({ component: 'sandbox' }) }) : undefined;
  const http = new HttpClient({
    log: log.child({ component: 'http' }),
    ...(config.OUTBOUND_PROXY_URL ? { proxyUrl: config.OUTBOUND_PROXY_URL } : {}),
    ...(sandbox ? { local: sandboxAddress(sandbox) } : {}),
  });
  return { http, ...(sandbox ? { sandbox } : {}) };
}
