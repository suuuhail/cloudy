/**
 * Hono environment and dependencies shared by every route file.
 *
 * Route files export `xxxRoutes(deps: AppDeps): Hono<AppEnv>` and use full paths (`/api/...`).
 * Authenticated routes (everything under /api except /api/auth/*, /api/health, /api/healthz,
 * /api/install, /api/password-reset) run after `requireSessionOrKey`, which sets `user`,
 * `workspaceId`, `role`, `isOwner`, `apiKey` and `guest`.
 */
import type { ApiKeyScope, ConnectorId, MemberRole } from '@cloudclipp/shared';
import type { Auth } from '../auth/index';
import type { Config } from '../config/index';
import type { Connector } from '../connectors/sdk';
import type { HttpClient } from '../connectors/http';
import type { Sandbox } from '../connectors/sandbox/platform';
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
    /**
     * Set when a program called with an API key (ADR 0011), null for the signed-in browser. A key
     * request runs as the key's user, in their workspace, with `isOwner` false.
     */
    apiKey: { id: string; scopes: readonly ApiKeyScope[] } | null;
    /** Set for a guest of the demo (ADR 0023), who may use only what the endpoint table marks `guest`. */
    guest: { endsAt: Date } | null;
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
  /**
   * This program's copy of the fake platform when ENABLE_SANDBOX: the Sandbox feed reads it. The
   * connector reaches it through `http`, never over the network (ADR 0023 §7).
   */
  sandbox?: Sandbox;
  now: () => Date;
  /** Serve apps/web/dist at / (npm start). */
  serveWeb?: boolean;
}
