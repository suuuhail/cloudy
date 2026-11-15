/**
 * Hono environment and dependencies shared by every route file.
 *
 * Route files export `xxxRoutes(deps: AppDeps): Hono<AppEnv>` and use full paths (`/api/...`).
 * Authenticated routes (everything under /api except /api/auth/*, /api/health, /api/healthz,
 * /api/install, /api/password-reset) run after `requireSession`, which sets `user`, `workspaceId`,
 * `role` and `isOwner`.
 */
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
    /**
     * The signed-in user is the install's owner (ADR 0009): the first account. Only the owner
     * reaches the Users page and Settings → Platform apps; for anyone else those routes do not exist.
     */
    isOwner: boolean;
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
  /** The in-process fake platform when ENABLE_SANDBOX (mounted at /sandbox-platform). */
  sandbox?: SandboxPlatform;
  now: () => Date;
  /** Serve apps/web/dist at / (npm start). */
  serveWeb?: boolean;
}
