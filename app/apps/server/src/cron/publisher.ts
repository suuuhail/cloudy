/**
 * The cron publisher (docs/PLAN.md §3.1, ADR 0002): the program Hostinger's cron starts every
 * minute. Built as dist/engine-tick.js.
 *
 *   node --env-file=<hbuilds/config/.env> dist/engine-tick.js
 *
 * One run:
 * 1. takes the publisher lock (a named database lock on its own connection, kept alive). If an
 *    earlier run still holds it, this run ends at once: two publishers never run side by side;
 * 2. runs the engine exactly as the long-lived process does (startup sweep, dispatcher, the job
 *    worker) and the media worker, for about 55 seconds;
 * 3. then claims nothing new and waits for what is still running (an upload, a video
 *    conversion), at most 20 minutes, well inside Hostinger's 30-minute limit for a cron job. The
 *    runs that cron starts meanwhile end at step 1;
 * 4. lets go of the lock and deletes a few guests whose demo has ended (auth/guest-cleanup.ts, ADR
 *    0023 §6). After the lock, so that the next run, a few seconds later, never waits for it;
 * 5. fetches the dead-man address, if one is set.
 *
 * Before the engine starts, a run also looks at each campaign's clips left to post and writes the
 * next-batch reminders (campaign-stock.ts, ADR 0012). That only reads pieces and deliveries; the
 * engine projects the reminders into notifications in the same run.
 *
 * After the engine's minute, still inside the lock, a run frees the files a campaign clean-up
 * marked, and once a day does the file retention and the old-records housekeeping
 * (maintenance/daily.ts, ADR 0019 §5). That never moves a delivery, and a failure there never
 * stops publishing.
 *
 * Nothing here decides what is published or when: that is the engine (docs/spec/engine.md). A
 * run that is killed at any point is the "kill -9" case the engine is built and tested for: the
 * next run's startup sweep puts the dead run's jobs back, and an attempt whose outcome is
 * unknown is reconciled, never sent again.
 *
 * Its lock name is derived from AUTH_SECRET (plan item H11): named locks are shared by every
 * account on the database server, and a guessable name would let a stranger hold it.
 */
import { createHash } from 'node:crypto';
import { cleanUpGuests } from '../auth/guest-cleanup';
import { remindNextBatch } from '../campaign-stock';
import { isMainModule } from '../cli/is-main';
import { loadConfigOrExit, type Config } from '../config/index';
import type { HttpClient } from '../connectors/http';
import { createOutbound } from '../connectors/outbound';
import { CONNECTORS } from '../connectors/registry';
import { createDatabases, setDatabases, withNamedLock, type Databases } from '../db/index';
import { assertMigrationsCurrent, PendingMigrationsError } from '../db/migrate';
import { createEngine, type EngineRunSummary } from '../engine/index';
import { serviceCore } from '../engine/service';
import { createLogger, setLogger, type Logger } from '../log';
import { runMaintenance } from '../maintenance/daily';
import { createMediaService, type MediaService } from '../media/index';
import { PUBLISHER_HEARTBEAT, writeHeartbeat } from '../runtime/heartbeat';
import { setVault, Vault } from '../vault/index';

/** How long one run claims new work. Cron starts the next run at the next full minute. */
export const PUBLISHER_RUN_MS = 55_000;
/** How long a run waits for an upload or conversion that is still going when its time is up. */
export const PUBLISHER_GRACE_MS = 20 * 60_000;
const HEARTBEAT_EVERY_MS = 10_000;

export interface PublisherDeps {
  config: Config;
  dbs: Databases;
  log: Logger;
  vault: Vault;
  media: MediaService;
  http: HttpClient;
}

export interface PublisherRunOptions {
  runMs?: number;
  graceMs?: number;
  /** Ends the run early (SIGTERM). */
  signal?: AbortSignal;
}

export type PublisherResult =
  | { ran: false; reason: 'another_run_is_working' }
  | { ran: true; lockLost: boolean; summary: EngineRunSummary };

/** The lock's purpose: fixed for one install, unguessable without its AUTH_SECRET. */
export function publisherLockPurpose(authSecret: string): string {
  return `publisher-${createHash('sha256').update(`publisher-lock:${authSecret}`).digest('hex').slice(0, 24)}`;
}

export async function runPublisher(deps: PublisherDeps, opts: PublisherRunOptions = {}): Promise<PublisherResult> {
  const { config, dbs, log, media } = deps;
  const runMs = opts.runMs ?? PUBLISHER_RUN_MS;
  const graceMs = opts.graceMs ?? PUBLISHER_GRACE_MS;

  const held = await withNamedLock(dbs.worker, publisherLockPurpose(config.AUTH_SECRET), async (lock) => {
    // The heartbeat also says whether this run sends through the outbound proxy, which is what the
    // website's doctor compares with its own setting (docs/adr/0008-outbound-proxy.md), and whether
    // it has the Sandbox on: a guest demo needs that here too (ADR 0023 §7).
    const egress = config.OUTBOUND_PROXY_URL === undefined ? 'direct' : 'proxy';
    const beat = () => void writeHeartbeat(config.dataDir, PUBLISHER_HEARTBEAT, new Date(), { egress, sandbox: config.ENABLE_SANDBOX }).catch((err: unknown) => log.warn({ err }, 'could not write the publisher heartbeat'));
    beat();
    const beating = setInterval(beat, HEARTBEAT_EVERY_MS);
    try {
      // A failure here never stops publishing.
      await remindNextBatch(dbs.worker, new Date())
        .then((r) => {
          if (r.reminded > 0) log.info(r, 'next-batch reminders written');
        })
        .catch((err: unknown) => log.warn({ err }, 'the next-batch reminders failed; publishing goes on'));
      const engine = createEngine({ config, dbs, log, vault: deps.vault, media, http: deps.http, connectors: CONNECTORS });
      await media.startWorkers();
      const signal = opts.signal ? AbortSignal.any([lock.signal, opts.signal]) : lock.signal;
      let summary: EngineRunSummary;
      try {
        summary = await engine.runUntil(Date.now() + runMs, { signal, graceMs });
      } finally {
        // A SIGTERM or a lost lock interrupts the conversion (it is put back in the queue); the
        // ordinary end of a run lets it finish.
        await media.stopWorkers({ finishRunning: !signal.aborted });
      }
      if (!signal.aborted) {
        await runMaintenance({ db: dbs.worker, media, log: log.child({ component: 'maintenance' }) }).catch((err: unknown) =>
          log.warn({ err }, 'maintenance failed; publishing goes on'),
        );
      }
      return summary;
    } finally {
      clearInterval(beating);
    }
  });

  if (!held.acquired) return { ran: false, reason: 'another_run_is_working' };
  if (held.lost) log.warn('the publisher lock was lost during the run (database connection); the run was ended early');
  else if (!opts.signal?.aborted) {
    const core = serviceCore({ ...deps, connectors: CONNECTORS, now: () => new Date() });
    await cleanUpGuests({ db: dbs.worker, core, media, log }).catch((err: unknown) => log.warn({ err }, 'deleting ended guest demos failed; publishing goes on'));
  }
  return { ran: true, lockLost: held.lost, summary: held.value };
}

/** Tells the dead-man switch that a run finished. Never throws; the address is never logged. */
export async function pingDeadMan(url: string | undefined, log: Logger): Promise<void> {
  if (!url) return;
  try {
    const res = await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(5_000) });
    if (!res.ok) log.warn({ status: res.status }, 'the dead-man address did not answer ok');
  } catch {
    log.warn('the dead-man address could not be reached');
  }
}

async function main(): Promise<void> {
  // Files this run creates are readable by this account only (plan item H14).
  process.umask(0o077);
  const config = loadConfigOrExit();
  const log = createLogger({ level: config.LOG_LEVEL }).child({ component: 'publisher' });
  setLogger(log);

  const dbs = createDatabases(config.runtimeDatabaseUrl, { onError: (err) => log.warn({ err }, 'idle database connection error') });
  setDatabases(dbs);
  const { http, sandbox } = createOutbound({ config, db: dbs.worker, log });
  log.info({ outboundProxy: http.proxyLabel !== null, sandbox: sandbox !== undefined }, 'publisher started');
  // The last line of defence against a run that hangs: cron must be able to start a new one.
  const force = setTimeout(() => process.exit(1), PUBLISHER_RUN_MS + PUBLISHER_GRACE_MS + 120_000);
  force.unref();
  const stop = new AbortController();
  process.on('SIGTERM', () => stop.abort());
  process.on('SIGINT', () => stop.abort());

  let exitCode = 0;
  try {
    await assertMigrationsCurrent(dbs.app);
    const vault = Vault.fromBase64(config.CLOUDCLIPP_KEK);
    setVault(vault);
    const media = createMediaService({ config, dbs, log, vault });
    const result = await runPublisher({ config, dbs, log, vault, media, http }, { signal: stop.signal });
    if (!result.ran) log.info('an earlier run is still working; nothing to do');
    else {
      log.info({ ...result.summary, lockLost: result.lockLost }, 'publisher run finished');
      if (!result.lockLost) await pingDeadMan(config.HEARTBEAT_PING_URL, log);
    }
  } catch (err) {
    exitCode = 1;
    if (err instanceof PendingMigrationsError) log.fatal(err.message);
    else log.fatal({ err }, 'publisher run failed');
  } finally {
    await http.close().catch(() => undefined);
    await dbs.destroy().catch(() => undefined);
    log.flush();
  }
  process.exit(exitCode);
}

if (isMainModule(import.meta.url, 'engine-tick')) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : 'publisher failed');
    process.exit(1);
  });
}
