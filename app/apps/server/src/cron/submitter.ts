/**
 * The submit job (ADR 0013, docs/spec/clip-submissions.md): the program Hostinger's cron starts
 * every minute, next to the publisher. Built as dist/submit-tick.js.
 *
 *   node --env-file=<hbuilds/config/.env> dist/submit-tick.js
 *
 * One run is ../submissions/run.ts: bookkeeping first (no Chrome), then, only when a submission
 * is due and no post is being published, one Chrome for at most 4 minutes. The website process
 * never runs any of it (ADR 0002).
 *
 * Which Chrome (browser/chrome.ts): BROWSER_CDP_URL (a Chrome elsewhere), BROWSER_EXECUTABLE_PATH
 * (an installed one), else the one `@sparticuz/chromium` brings, unpacked once into the data
 * folder's `browser/` (the same folder the hosting test used). When the server lacks a library it
 * needs, the libraries packed with it are used instead. After closing, anything it left running
 * is stopped.
 *
 * Nothing here decides what is published or when, and the engine never reads a submission.
 */
import { join } from 'node:path';
import { chromeSourceFrom, connectChrome, isMissingLibrary, launchChrome, unpackBundledChrome, useBundledLibraries } from '../browser/chrome';
import { CHROME_FOLDER, stopLeftovers } from '../cli/browser-check';
import { isMainModule } from '../cli/is-main';
import { loadConfigOrExit, type Config } from '../config/index';
import { createDatabases, setDatabases } from '../db/index';
import { assertMigrationsCurrent, PendingMigrationsError } from '../db/migrate';
import { createLogger, setLogger, type Logger } from '../log';
import { RUN_BUDGET_MS } from '../submissions/rules';
import { runSubmitter } from '../submissions/run';
import type { Browser } from '../submissions/content-rewards/steps';
import { setVault, Vault } from '../vault/index';

const START_LIMIT_MS = 60_000;

function message(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '';
}

export interface ChromeStarter {
  launch: () => Promise<Browser>;
  afterClose: () => void;
}

/** How this run starts Chrome, from the environment. */
export function chromeStarter(config: Pick<Config, 'dataDir'>, log: Logger, env: Readonly<Record<string, string | undefined>> = process.env): ChromeStarter {
  const source = chromeSourceFrom(env);
  if (source.kind === 'remote') return { launch: () => connectChrome(source.url, START_LIMIT_MS), afterClose: () => undefined };
  if (source.kind === 'local') return { launch: () => launchChrome('local', source.path, START_LIMIT_MS), afterClose: () => undefined };
  if (source.kind === 'none') return { launch: () => Promise.reject(new Error(source.reason)), afterClose: () => undefined };
  const folder = join(config.dataDir, CHROME_FOLDER);
  let exe: string | null = null;
  return {
    launch: async () => {
      exe = await unpackBundledChrome(folder);
      try {
        return await launchChrome('bundled', exe, START_LIMIT_MS);
      } catch (err) {
        if (!isMissingLibrary(message(err))) throw err;
        log.info('Chrome needs libraries this server lacks; using the ones packed with it');
        await useBundledLibraries(folder);
        return launchChrome('bundled', exe, START_LIMIT_MS);
      }
    },
    afterClose: () => {
      const stopped = stopLeftovers(exe);
      if (stopped > 0) log.info({ stopped }, 'stopped Chrome processes left running after it closed');
    },
  };
}

async function main(): Promise<void> {
  // Files this run creates (screenshots) are readable by this account only (plan item H14).
  process.umask(0o077);
  const config = loadConfigOrExit();
  const log = createLogger({ level: config.LOG_LEVEL }).child({ component: 'submitter' });
  setLogger(log);
  const dbs = createDatabases(config.runtimeDatabaseUrl, { onError: (err) => log.warn({ err }, 'idle database connection error') });
  setDatabases(dbs);
  // The last line of defence against a run that hangs: cron must be able to start a new one.
  const force = setTimeout(() => process.exit(1), RUN_BUDGET_MS + 3 * 60_000);
  force.unref();
  const stop = new AbortController();
  process.on('SIGTERM', () => stop.abort());
  process.on('SIGINT', () => stop.abort());

  let exitCode = 0;
  try {
    await assertMigrationsCurrent(dbs.app);
    const vault = Vault.fromBase64(config.CLOUDCLIPP_KEK);
    setVault(vault);
    const chrome = chromeStarter(config, log);
    const result = await runSubmitter(
      { dbs, vault, log, authSecret: config.AUTH_SECRET, dataDir: config.dataDir, launch: chrome.launch, afterClose: chrome.afterClose },
      { signal: stop.signal },
    );
    if (!result.ran) log.info('an earlier run is still working; nothing to do');
    else if (result.lockLost || result.summary.chrome || result.summary.waited || result.summary.made > 0 || result.summary.missed > 0 || result.summary.alerted > 0) log.info({ ...result.summary, lockLost: result.lockLost }, 'submit run finished');
  } catch (err) {
    exitCode = 1;
    if (err instanceof PendingMigrationsError) log.fatal(err.message);
    else log.fatal({ err: message(err) }, 'submit run failed');
  } finally {
    await dbs.destroy().catch(() => undefined);
    log.flush();
  }
  process.exit(exitCode);
}

if (isMainModule(import.meta.url, 'submit-tick')) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : 'submit run failed');
    process.exit(1);
  });
}
