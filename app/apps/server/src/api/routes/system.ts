/**
 * Health, deep health, doctor and install status (first-run.md §8, §12; engine.md §13.6).
 *
 * GET /api/health   liveness (public)
 * GET /api/healthz  deep health (public): fails (503) if the dispatcher has not ticked for 30 s, any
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
import { getEngineHealth } from '../../engine/index';
import { respond } from '../validate';
import type { AppDeps, AppEnv } from '../types';

const DISPATCHER_STALE_MS = 30_000;
const UNCLAIMED_GRACE = '60 seconds';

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

    const engine = getEngineHealth();
    const lastTick = engine.dispatcherLastTickAt;
    const fresh = lastTick !== null && deps.now().getTime() - lastTick.getTime() <= DISPATCHER_STALE_MS;
    checks.dispatcher = fresh
      ? { ok: true }
      : { ok: false, detail: lastTick ? `last tick ${lastTick.toISOString()}` : (engine.detail ?? 'dispatcher has not ticked') };

    if (checks.database.ok) {
      try {
        // A narrow SECURITY DEFINER function (migration 0004) answers this one cross-workspace count
        // for the app role, so this public endpoint never touches the BYPASSRLS worker role. Its
        // predicates match the dispatcher's claims: natively scheduled `ready` deliveries wait for
        // their verify read on purpose, and `scheduled` ones in a prepare backoff are not due yet.
        const res = await withTimeout(sql<{ n: number }>`select cc_unclaimed_due_count(${UNCLAIMED_GRACE}::interval) as n`.execute(deps.dbs.app), 3000);
        const n = res.rows[0]?.n ?? 0;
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

  r.get('/api/install', async (c) =>
    respond(c, installStatusResponseSchema, { hasOwner: await hasAnyUser(deps.dbs.app), sandboxEnabled: deps.config.ENABLE_SANDBOX }),
  );

  r.get('/api/doctor', async (c) => {
    // Runs on the app role (RLS) like every request handler: catalog reads need no privilege, and
    // the app-credential count is read inside the owner's workspace.
    const workspaceId = c.var.workspaceId;
    const res = await runDoctor({
      config: deps.config,
      db: deps.dbs.app,
      appDb: deps.dbs.app,
      migrationsUrl: deps.config.APP_DATABASE_URL,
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
