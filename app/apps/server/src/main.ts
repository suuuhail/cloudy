/**
 * CloudClipp server entry point (first-run.md §3, §7):
 *   config -> db -> migrations check -> queues -> engine loops -> media workers ->
 *   HTTP on PORT (app + API, private) and the media listener on MEDIA_PORT (signed media only).
 *
 *   npm run dev      tsx watch (API on PORT; the web app runs on Vite at 5173 with /api proxied)
 *   npm start        also serves apps/web/dist at / (`--serve-web`)
 *
 * Both listeners bind to the loopback interfaces only (127.0.0.1 and, when available, ::1).
 * Graceful shutdown on SIGINT/SIGTERM (and SIGBREAK on Windows).
 */
import { createAdaptorServer } from '@hono/node-server';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { createApp } from './api/app';
import { createAuth } from './auth/index';
import { loadConfigOrExit } from './config/index';
import { HttpClient } from './connectors/http';
import { CONNECTORS } from './connectors/registry';
import { sandboxBaseUrl, setSandboxAccessKey } from './connectors/sandbox/api';
import { createSandboxPlatform } from './connectors/sandbox/platform';
import { createDatabases, setDatabases } from './db/index';
import { assertMigrationsCurrent, PendingMigrationsError } from './db/migrate';
import { startEngine, stopEngine } from './engine/index';
import { startQueues } from './engine/queues';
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
  const serveWeb = process.argv.includes('--serve-web');
  const config = loadConfigOrExit();
  const log = createLogger({ level: config.LOG_LEVEL });
  setLogger(log);

  const dbs = createDatabases(
    { ownerUrl: config.DATABASE_URL, appUrl: config.APP_DATABASE_URL, workerUrl: config.WORKER_DATABASE_URL },
    { onError: (err) => log.warn({ err }, 'idle database connection error') },
  );
  setDatabases(dbs);

  try {
    await assertMigrationsCurrent(config.APP_DATABASE_URL);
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
  const http = new HttpClient({ log: log.child({ component: 'http' }) });

  const boss = await startQueues({ workerUrl: config.WORKER_DATABASE_URL, onError: (err) => log.error({ err }, 'job queue error') });
  const media = createMediaService({ config, dbs, log, vault, boss });
  const sandbox = config.ENABLE_SANDBOX ? createSandboxPlatform({ persistPath: join(config.dataDir, 'sandbox.json') }) : undefined;
  // The Sandbox connector proves itself to the mounted fake platform with this per-boot key.
  setSandboxAccessKey(sandbox?.accessKey);
  const auth = createAuth({ config, dbs, log });

  await startEngine({ config, dbs, boss, log, vault, media, http, connectors: CONNECTORS });
  await media.startWorkers(boss);

  const app = createApp({ config, dbs, log, auth, vault, media, http, boss, connectors: CONNECTORS, sandbox, now: () => new Date(), serveWeb });
  const mediaApp = createMediaListenerApp({ media, log: log.child({ component: 'media-listener' }) });

  const servers = [...(await listenLoopback(app.fetch, config.PORT)), ...(await listenLoopback(mediaApp.fetch, config.MEDIA_PORT))];
  log.info(
    {
      port: config.PORT,
      mediaPort: config.MEDIA_PORT,
      serveWeb,
      sandbox: config.ENABLE_SANDBOX ? sandboxBaseUrl(config.PORT) : false,
    },
    `CloudClipp API on http://localhost:${config.PORT}, media listener on http://localhost:${config.MEDIA_PORT}`,
  );

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, 'shutting down');
    const force = setTimeout(() => process.exit(1), 20_000);
    force.unref();
    try {
      await Promise.all(servers.map(closeServer));
      await stopEngine();
      await media.stopWorkers();
      await boss.stop({ graceful: true, timeout: 10_000 });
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
