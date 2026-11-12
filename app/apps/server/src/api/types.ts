/**
 * Hono environment and dependencies shared by every route file.
 *
 * Route files export `xxxRoutes(deps: AppDeps): Hono<AppEnv>` and use full paths (`/api/...`).
 * Authenticated routes (everything under /api except /api/auth/*, /api/health, /api/healthz,
 * /api/install) run after `requireSession`, which sets `user`, `workspaceId` and `role`.
 */
import type { PgBoss } from 'pg-boss';
import type { ConnectorId, MemberRole } from '@cloudclipp/shared';
import type { Auth } from '../auth/index';
import type { Config } from '../config/index';
import type { Connector } from '../connectors/sdk';
import type { HttpClient } from '../connectors/http';
import type { SandboxPlatform } from '../connectors/sandbox/platform';
import type { Databases } from '../db/index';
import type { Logger } from '../log';
import type { MediaService } from '../media/index';
import type { Vault } from '../vault/index';

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  image: string | null;
}

export type AppEnv = {
  Variables: {
    requestId: string;
    /** Request-scoped logger (has request_id). */
    log: Logger;
    /** Set by requireSession. */
    user: SessionUser;
    sessionId: string;
    workspaceId: string;
    role: MemberRole;
  };
};

export interface AppDeps {
  config: Config;
  dbs: Databases;
  log: Logger;
  auth: Auth;
  vault: Vault;
  media: MediaService;
  /** Outbound HTTP for connectors (connect flows, checks). */
  http: HttpClient;
  connectors: Readonly<Record<ConnectorId, Connector>>;
  /** pg-boss (absent in some tests). */
  boss?: PgBoss;
  /** The in-process fake platform when ENABLE_SANDBOX (mounted at /sandbox-platform). */
  sandbox?: SandboxPlatform;
  now: () => Date;
  /** Serve apps/web/dist at / (npm start). */
  serveWeb?: boolean;
}
