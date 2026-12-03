/**
 * CloudClipp server entry point (first-run.md §3, §7):
 *   config -> db -> migrations check -> engine loops -> media workers ->
 *   HTTP on PORT (app + API, private) and the media listener on MEDIA_PORT (signed media only).
 *
 * The database login: the app runs on APP_DATABASE_URL when it is set (an optional, restricted
 * second login), else on DATABASE_URL. One login is the default and always enough; the app
 * never refuses to start because there is only one. Migrations always use DATABASE_URL
 * (`npm run migrate`), never this process.
 *
 * The job queue is two tables (migration 0004): there is nothing to install or start, and the
 * engine and the media service each stop their own worker.
 *
 *   npm run dev      tsx watch (API on PORT; the web app runs on Vite at 5173 with /api proxied)
 *   npm start        also serves apps/web/dist at / (`--serve-web`)
 *
 * On Hostinger (HOSTING=hostinger, docs/PLAN.md §3.1): this process only answers requests. It
 * starts no engine and no media worker (the cron publisher dist/engine-tick.js does that), always
 * serves the web app, serves signed media on the same address, and listens the way Hostinger's
 * loader expects (docs/hosting-facts.md, surprise 5).
 *
 * Locally both listeners bind to the loopback interfaces only (127.0.0.1 and, when available, ::1).
 * Graceful shutdown on SIGINT/SIGTERM (and SIGBREAK on Windows).
 */
import { createAdaptorServer } from '@hono/node-server';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { createApp } from './api/app';
import { createAuth } from './auth/index';
import { remindNextBatch } from './campaign-stock';
import { runMaintenance } from './maintenance/daily';
import { loadConfigOrExit } from './config/index';
import { HttpClient } from './connectors/http';
import { CONNECTORS } from './connectors/registry';
import { sandboxBaseUrl, setSandboxAccessKey } from './connectors/sandbox/api';
import { createSandboxPlatform } from './connectors/sandbox/platform';
import { createDatabases, setDatabases } from './db/index';
import { assertMigrationsCurrent, PendingMigrationsError } from './db/migrate';
import { startEngine, stopEngine } from './engine/index';
import { createLogger, setLogger } from './log';
import { createMediaService } from './media/index';
import { createMediaListenerApp } from './media/listener';
import { setVault, Vault } from './vault/index';

type FetchHandler = (req: Request) => Response | Promise<Response>;

/** Listens on 127.0.0.1 and (best effort) ::1, so `localhost` works for every client. */
async function listenLoopback(fetchHandler: FetchHandler, port: number): Promise<Server[]> {
  const servers: Server[] = [];
  for (const host of ['127.0.0.1', '::1']) {
    const server = createAdaptorServer({ fetch: fetchHandler }) as Server;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      servers.push(server);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // ::1 may be unavailable (IPv6 disabled); 127.0.0.1 must work.
      if (host === '::1' && (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT')) continue;
      for (const s of servers) s.close();
      throw err;
    }
  }
  return servers;
}

/**
 * Hostinger: one listener, no host. Its loader connects the app through a socket of its own and
 * no port is reachable from outside (hosting facts S2, S3); the test app listened exactly so.
 */
async function listenHosted(fetchHandler: FetchHandler, port: number): Promise<Server[]> {
  const server = createAdaptorServer({ fetch: fetchHandler }) as Server;
  // The proxy keeps connections open for reuse; outlive its idle time so it never meets a closed one.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return [server];
}

function closeServer(s: Server): Promise<void> {
  return new Promise((resolve) => {
    s.close(() => resolve());
    s.closeAllConnections?.();
  });
}

async function main(): Promise<void> {
  // Media, temporary files and logs are created readable by this account only. On shared hosting
  // other customers' processes run on the same machine.
  process.umask(0o077);
  const config = loadConfigOrExit();
  const serveWeb = config.hosted || process.argv.includes('--serve-web');
  const log = createLogger({ level: config.LOG_LEVEL });
  setLogger(log);

  // One pool for the web app, the engine and the media worker, on the login the running app uses.
  const dbs = createDatabases(config.runtimeDatabaseUrl, { onError: (err) => log.warn({ err }, 'idle database connection error') });
  setDatabases(dbs);

  try {
    // Read through the app's own pool: it proves this login reaches the schema, and reading the
    // migration ledger needs no more than SELECT.
    await assertMigrationsCurrent(dbs.app);
  } catch (err) {
    if (err instanceof PendingMigrationsError) {
      log.fatal(err.message);
    } else {
      log.fatal({ err }, 'cannot reach the database. Is it running? (npm run db:start)');
    }
    await dbs.destroy();
    process.exit(1);
  }

  const vault = Vault.fromBase64(config.CLOUDCLIPP_KEK);
  setVault(vault);
  const http = new HttpClient({ log: log.child({ component: 'http' }), ...(config.OUTBOUND_PROXY_URL ? { proxyUrl: config.OUTBOUND_PROXY_URL } : {}) });

  const media = createMediaService({ config, dbs, log, vault });
  const sandbox = config.ENABLE_SANDBOX ? createSandboxPlatform({ persistPath: join(config.dataDir, 'sandbox.json') }) : undefined;
  // The Sandbox connector proves itself to the mounted fake platform with this per-boot key.
  setSandboxAccessKey(sandbox?.accessKey);
  const auth = createAuth({ config, dbs, log });

  // The web process does no background work on Hostinger (ADR 0002): cron runs the publisher,
  // and with it the next-batch reminders. Locally they run here, once a minute.
  let reminders: ReturnType<typeof setInterval> | undefined;
  if (!config.hosted) {
    await startEngine({ config, dbs, log, vault, media, http, connectors: CONNECTORS });
    await media.startWorkers();
    // Also the maintenance the cron publisher does after its minute (ADR 0019 §5), one at a time.
    let maintaining = false;
    const maintain = () => {
      if (maintaining) return;
      maintaining = true;
      void runMaintenance({ db: dbs.worker, media, log: log.child({ component: 'maintenance' }) })
        .catch((err: unknown) => log.warn({ err }, 'maintenance failed'))
        .finally(() => {
          maintaining = false;
        });
    };
    const remind = () => {
      void remindNextBatch(dbs.worker, new Date()).catch((err: unknown) => log.warn({ err }, 'the next-batch reminders failed'));
      maintain();
    };
    remind();
    reminders = setInterval(remind, 60_000);
    reminders.unref();
  }

  const app = createApp({ config, dbs, log, auth, vault, media, http, connectors: CONNECTORS, sandbox, now: () => new Date(), serveWeb });
  const mediaApp = createMediaListenerApp({ media, log: log.child({ component: 'media-listener' }) });

  const servers = config.hosted
    ? await listenHosted(app.fetch, config.PORT)
    : [...(await listenLoopback(app.fetch, config.PORT)), ...(config.mediaOnMainAddress ? [] : await listenLoopback(mediaApp.fetch, config.MEDIA_PORT))];
  log.info(
    {
      hosting: config.HOSTING,
      port: config.PORT,
      mediaPort: config.mediaOnMainAddress ? 'main address' : config.MEDIA_PORT,
      serveWeb,
      databaseLogin: config.APP_DATABASE_URL ? 'APP_DATABASE_URL (second login)' : 'DATABASE_URL (one login)',
      outboundProxy: http.proxyLabel !== null,
      sandbox: config.ENABLE_SANDBOX ? sandboxBaseUrl(config.PORT) : false,
    },
    config.hosted ? `Cloudy is serving ${config.appOrigin}` : `CloudClipp API on http://localhost:${config.PORT}, media listener on http://localhost:${config.MEDIA_PORT}`,
  );

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, 'shutting down');
    if (reminders) clearInterval(reminders);
    const force = setTimeout(() => process.exit(1), 20_000);
    force.unref();
    try {
      await Promise.all(servers.map(closeServer));
      // Each stops claiming and waits for its running jobs (the 20 s limit above still applies).
      if (!config.hosted) {
        await stopEngine();
        await media.stopWorkers();
      }
      sandbox?.close(); // flushes DATA_DIR/sandbox.json
      await http.close();
      await dbs.destroy();
    } catch (err) {
      log.error({ err }, 'error during shutdown');
    } finally {
      clearTimeout(force);
      log.flush();
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  // Windows consoles send SIGBREAK on Ctrl+Break.
  if (process.platform === 'win32') process.on('SIGBREAK', () => void shutdown('SIGBREAK'));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
