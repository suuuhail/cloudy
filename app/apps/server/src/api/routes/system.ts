/**
 * Health, deep health, doctor and install status (first-run.md §8, §12; engine.md §13.6).
 *
 * GET /api/health   liveness (public)
 * GET /api/healthz  deep health (public): fails (503) if the dispatcher has not ticked for 30 s (on
 *                   Hostinger: if the cron publisher's heartbeat is older than 90 s), any
 *                   delivery has been due and unclaimed for more than 60 s, or the database is down
 * GET /api/doctor   the `npm run doctor` checks (signed in)
 * GET /api/install  { hasOwner } so the auth screen shows sign-up only on a fresh install (public)
 */
import { Hono } from 'hono';
import { sql } from 'kysely';
import { doctorResponseSchema, healthResponseSchema, healthzResponseSchema, installStatusResponseSchema, type HealthzResponse } from '@cloudclipp/shared';
import { hasAnyUser } from '../../auth/workspace';
import { withWorkspaceOn } from '../../db/index';
import { runDoctor } from '../../cli/doctor';
import { getEngineHealth, unclaimedDueCount } from '../../engine/index';
import { PUBLISHER_HEARTBEAT, readHeartbeat } from '../../runtime/heartbeat';
import { respond } from '../validate';
import type { AppDeps, AppEnv } from '../types';

const DISPATCHER_STALE_MS = 30_000;
/** Cron starts the publisher every minute; it beats every 10 s while it runs (PLAN §3.3). */
const PUBLISHER_STALE_MS = 90_000;
const UNCLAIMED_GRACE_SECONDS = 60;

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => (t = setTimeout(() => rej(new Error('timeout')), ms)))]);
  } finally {
    if (t) clearTimeout(t);
  }
}

export function systemRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();

  r.get('/api/health', (c) => respond(c, healthResponseSchema, { status: 'ok', time: deps.now().toISOString() }));

  r.get('/api/healthz', async (c) => {
    const checks: HealthzResponse['checks'] = {
      database: { ok: false },
      dispatcher: { ok: false },
      unclaimed: { ok: false },
      media: { ok: false },
    };
    try {
      await withTimeout(sql`select 1`.execute(deps.dbs.app), 3000);
      checks.database = { ok: true };
    } catch (err) {
      // This answer is public: the driver's own words (host, port, role) go to the log only.
      c.var.log.warn({ err }, 'healthz: database check failed');
      checks.database = { ok: false, detail: 'unreachable' };
    }

    // On Hostinger the engine runs in the cron publisher, not in this process: its heartbeat
    // file stands in for the dispatcher's last tick.
    const hosted = deps.config.hosted;
    const engine = getEngineHealth();
    const lastTick = hosted ? ((await readHeartbeat(deps.config.dataDir, PUBLISHER_HEARTBEAT))?.at ?? null) : engine.dispatcherLastTickAt;
    const fresh = lastTick !== null && deps.now().getTime() - lastTick.getTime() <= (hosted ? PUBLISHER_STALE_MS : DISPATCHER_STALE_MS);
    checks.dispatcher = fresh
      ? { ok: true }
      : { ok: false, detail: lastTick ? `last tick ${lastTick.toISOString()}` : hosted ? 'the publisher has not run yet (is the cron job set?)' : (engine.detail ?? 'dispatcher has not ticked') };

    if (checks.database.ok) {
      try {
        // One count over the whole install (this endpoint is public and has no workspace). It
        // lives next to the dispatcher's claims, whose predicates it matches: natively scheduled
        // `ready` deliveries wait for their verify read on purpose, and `scheduled` ones in a
        // prepare backoff are not due yet.
        const n = await withTimeout(unclaimedDueCount(deps.dbs.app, UNCLAIMED_GRACE_SECONDS), 3000);
        checks.unclaimed = n === 0 ? { ok: true } : { ok: false, detail: `${n} deliveries due and unclaimed for more than 60 s` };
      } catch (err) {
        c.var.log.warn({ err }, 'healthz: unclaimed count failed');
        checks.unclaimed = { ok: false, detail: 'query failed' };
      }
    } else {
      checks.unclaimed = { ok: false, detail: 'database unreachable' };
    }

    const m = deps.media.status();
    // Public answer: whether the media tools work, not which version or what is missing (the
    // doctor, behind sign-in, has that).
    checks.media = { ok: m.ok };

    const ok = checks.database.ok && checks.dispatcher.ok && checks.unclaimed.ok;
    return respond(
      c,
      healthzResponseSchema,
      { status: ok ? 'ok' : 'fail', checks, dispatcherLastTickAt: lastTick ? lastTick.toISOString() : null },
      ok ? 200 : 503,
    );
  });

  r.get('/api/install', async (c) => {
      const hasOwner = await hasAnyUser(deps.dbs.app);
      return respond(c, installStatusResponseSchema, { hasOwner, sandboxEnabled: deps.config.ENABLE_SANDBOX, setupKeyRequired: !hasOwner && deps.config.SETUP_KEY !== undefined });
  });

  r.get('/api/doctor', async (c) => {
    // Runs on the app's own pool like every request handler; the app-credential count is read
    // inside the owner's workspace. When a second, restricted login is configured
    // (APP_DATABASE_URL) the doctor opens the owning login itself for its schema checks.
    const workspaceId = c.var.workspaceId;
    const res = await runDoctor({
      config: deps.config,
      db: deps.dbs.app,
      countYoutubeApps: () =>
        withWorkspaceOn(deps.dbs.app, workspaceId, async (trx) => {
          const r = await trx.selectFrom('app_credential').select((eb) => eb.fn.countAll<number>().as('n')).where('workspace_id', '=', workspaceId).where('platform', '=', 'youtube').executeTakeFirst();
          return Number(r?.n ?? 0);
        }),
    });
    return respond(c, doctorResponseSchema, res);
  });

  return r;
}
