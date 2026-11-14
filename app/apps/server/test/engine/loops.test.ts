/**
 * The engine's real loops on MariaDB.
 *
 * - startEngine() runs the startup sweep, the queue worker, the dispatcher (a tick every second
 *   here, and at once on a wake-up row) and reports health; a "publish now" post goes out in real
 *   time and the engine stops cleanly.
 * - runUntil(deadline) is the same engine run once: it works until its deadline (or until it is
 *   told to stop), then waits for what is running and returns. This is the path a cron program
 *   takes; nothing here needs a long-lived process.
 * - A wake-up is a row (there is no LISTEN/NOTIFY on MariaDB): wakeDispatcher() inserts one, also
 *   from inside a transaction, and the running engine consumes it and ticks.
 * - The optional second login (APP_DATABASE_URL): the same engine on a login that holds only
 *   SELECT, INSERT, UPDATE and DELETE, and what the doctor reports about that login.
 */
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { runDoctor } from '../../src/cli/doctor';
import { createDatabases, type Databases } from '../../src/db/index';
import { assertMigrationsCurrent } from '../../src/db/migrate';
import { databaseInfoOf } from '../../src/db/pool';
import { createEngine, getEngineHealth, startEngine, stopEngine, wakeDispatcher, type Engine } from '../../src/engine/index';
import { useTestDatabase } from '../helpers/db';
import { testConfig } from '../helpers/fixtures';
import { createHarness, deliveryRow, newPiece, ownerWorkspace, sandboxChannel, target, type Harness } from './harness';

const tdb = useTestDatabase({ workerMax: 10, appMax: 4 });
let h: Harness;
let owner: { workspaceId: string; userId: string };
let channelId: string;

const realNow = () => new Date();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function engineDeps() {
  return { config: h.config, dbs: h.t.dbs, log: h.log, vault: h.vault, media: h.media, http: h.http, connectors: h.connectors, now: realNow };
}

async function publishNow(engine: Engine, text: string): Promise<string> {
  const { deliveryIds } = await newPiece({ t: h.t, engine }, owner, { text, targets: [target(channelId)], schedule: { mode: 'now' } });
  return deliveryIds[0] as string;
}

async function waitForState(id: string, wanted: string, ms = 30_000): Promise<string> {
  const deadline = Date.now() + ms;
  let state = '';
  while (Date.now() < deadline) {
    state = (await deliveryRow(h, id)).state;
    if (state === wanted) break;
    await sleep(200);
  }
  return state;
}

const wakeRows = async (): Promise<number> => Number((await h.t.dbs.owner.selectFrom('engine_wake').select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow()).n);
const queuedJobs = async (): Promise<number> =>
  Number((await h.t.dbs.owner.selectFrom('engine_job').select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow()).n) +
  Number((await h.t.dbs.owner.selectFrom('queue_job').select((eb) => eb.fn.countAll<number>().as('n')).where('queue', 'in', ['cc.reconcile', 'cc.precheck', 'cc.refresh']).executeTakeFirstOrThrow()).n);

beforeAll(async () => {
  h = await createHarness(tdb());
  // The loops run on the wall clock; the platform's clock follows it.
  h.clock.set(new Date());
  owner = await ownerWorkspace(h.t);
  channelId = await sandboxChannel(h, owner.workspaceId);
});
afterAll(async () => {
  await stopEngine();
  await h?.close();
});

it('publishes through the running loops and reports a fresh dispatcher tick', async () => {
  const engine = await startEngine(engineDeps(), { tickMs: 1_000, sweepMs: 5_000 });
  h.clock.set(new Date());
  const id = await publishNow(engine, 'through the loops');
  expect(await waitForState(id, 'published')).toBe('published');
  const health = getEngineHealth();
  expect(health.running).toBe(true);
  expect(health.implemented).toBe(true);
  expect(health.dispatcherLastTickAt).not.toBeNull();
  expect(Date.now() - (health.dispatcherLastTickAt?.getTime() ?? 0)).toBeLessThan(30_000);
  await stopEngine();
  expect(getEngineHealth().running).toBe(false);
  // The prepare and commit jobs were claimed, run and ended by their handlers: no job row is left.
  expect(await h.t.dbs.owner.selectFrom('engine_job').select('delivery_id').where('delivery_id', '=', id).execute()).toEqual([]);
});

it('a wake-up row makes the running engine tick at once, well before its regular tick', async () => {
  // A tick every 60 s: only the startup tick and wake-ups can move anything within this test.
  const engine = await startEngine(engineDeps(), { tickMs: 60_000, sweepMs: 60_000 });
  try {
    for (let i = 0; i < 50 && engine.stats.ticks === 0; i++) await sleep(100);
    expect(engine.stats.ticks).toBe(1);
    h.clock.set(new Date());
    // createPiece asks for a wake-up in its own transaction ("publish now"): the row is the request.
    const id = await publishNow(engine, 'woken');
    // The woken tick claims the prepare job and the worker runs it. A finished prepare asks for
    // no wake-up (as before the port: the next regular tick claims the commit), so it stops at ready.
    expect(await waitForState(id, 'ready', 20_000)).toBe('ready');
    // More than the startup tick ran, although the regular tick is a minute away.
    expect(engine.stats.ticks).toBeGreaterThan(1);

    // A request made inside a transaction counts from its commit; it is consumed, not left behind.
    const before = engine.stats.ticks;
    await h.t.dbs.app.transaction().execute(async (trx) => {
      await wakeDispatcher(trx);
    });
    for (let i = 0; i < 50 && engine.stats.ticks === before; i++) await sleep(100);
    expect(engine.stats.ticks).toBeGreaterThan(before);
    // That tick claimed the commit: the post goes out, still a minute before the regular tick.
    expect(await waitForState(id, 'published', 20_000)).toBe('published');
    for (let i = 0; i < 30 && (await wakeRows()) > 0; i++) await sleep(100);
    expect(await wakeRows()).toBe(0);
  } finally {
    await stopEngine();
  }
});

it('runUntil: one bounded run publishes what is due, stops when told to, and leaves nothing running', async () => {
  const engine = createEngine(engineDeps(), { tickMs: 500, sweepMs: 5_000, jobs: h.jobs });
  h.clock.set(new Date());
  const id = await publishNow(engine, 'one bounded run');
  const stop = new AbortController();
  const startedAt = Date.now();
  const run = engine.runUntil(Date.now() + 60_000, { signal: stop.signal });
  // A second run of the same engine at the same time is refused.
  await sleep(50);
  await expect(engine.runUntil(Date.now() + 1_000)).rejects.toThrow(/already running/);
  expect(await waitForState(id, 'published')).toBe('published');
  expect(engine.health().running).toBe(true);
  stop.abort();
  const summary = await run;
  expect(summary.stoppedBy).toBe('signal');
  expect(Date.now() - startedAt).toBeLessThan(45_000);
  expect(summary.ticks).toBeGreaterThanOrEqual(1);
  // The run begins with a sweep.
  expect(summary.sweeps).toBeGreaterThanOrEqual(1);
  // At least the prepare and the commit job; none failed, none still running when it returned.
  expect(summary.jobs.started).toBeGreaterThanOrEqual(2);
  expect(summary.jobs).toMatchObject({ failed: 0, stillRunning: 0 });
  expect(engine.health().running).toBe(false);
  expect(await h.t.dbs.owner.selectFrom('engine_job').select('delivery_id').where('delivery_id', '=', id).execute()).toEqual([]);

  // Stopped means stopped: no tick and no claim after the run returned.
  const ticks = engine.stats.ticks;
  const jobs = await queuedJobs();
  await sleep(1_200);
  expect(engine.stats.ticks).toBe(ticks);
  expect(await queuedJobs()).toBe(jobs);
});

it('runUntil: returns at its deadline, and a deadline already past does nothing', async () => {
  const engine = createEngine(engineDeps(), { tickMs: 300, sweepMs: 5_000, jobs: h.jobs });
  const startedAt = Date.now();
  const summary = await engine.runUntil(new Date(startedAt + 1_500));
  const took = Date.now() - startedAt;
  expect(summary.stoppedBy).toBe('deadline');
  expect(took).toBeGreaterThanOrEqual(1_400);
  expect(took).toBeLessThan(15_000);
  expect(summary.ticks).toBeGreaterThanOrEqual(2);
  expect(engine.health().running).toBe(false);

  const late = await engine.runUntil(Date.now() - 1);
  expect(late).toEqual({ stoppedBy: 'deadline', ticks: 0, sweeps: 0, jobs: { started: 0, failed: 0, stillRunning: 0 } });
  const aborted = new AbortController();
  aborted.abort();
  expect((await engine.runUntil(Date.now() + 60_000, { signal: aborted.signal })).stoppedBy).toBe('signal');

  // The same engine can be run again (the next cron start is a new run of the same code).
  h.clock.set(new Date());
  const id = await publishNow(engine, 'second bounded run');
  const again = await engine.runUntil(Date.now() + 8_000);
  expect(again.stoppedBy).toBe('deadline');
  expect((await deliveryRow(h, id)).state).toBe('published');
});

it('the optional second login: the engine publishes on a login with only SELECT, INSERT, UPDATE and DELETE, and the doctor says what that login can do', async () => {
  const t = h.t;
  const user = `cc_app_${randomBytes(4).toString('hex')}`;
  const password = randomBytes(12).toString('hex');
  const appUrl = (() => {
    const u = new URL(t.url);
    u.username = user;
    u.password = password;
    return u.toString();
  })();
  const adminConn = await databaseInfoOf(t.dbs.owner).openDedicated();
  let restricted: Databases | undefined;
  try {
    await adminConn.run(`CREATE USER '${user}'@'%' IDENTIFIED BY '${password}'`);
    await adminConn.run(`GRANT SELECT, INSERT, UPDATE, DELETE ON \`${t.name}\`.* TO '${user}'@'%'`);

    // What main.ts does with APP_DATABASE_URL set: one pool on the restricted login.
    const config = testConfig(t, { APP_DATABASE_URL: appUrl });
    expect(config.runtimeDatabaseUrl).toBe(appUrl);
    restricted = createDatabases(config.runtimeDatabaseUrl, { max: 8, beforeQuery: t.workspaceFilter.beforeQuery });
    // The boot check reads the migration ledger through the app's own pool.
    await expect(assertMigrationsCurrent(restricted.app)).resolves.toBeDefined();

    // The schema is out of this login's reach.
    await expect(sql`drop trigger attempt_no_delete`.execute(restricted.app)).rejects.toThrow();
    await expect(sql`alter table engine_wake add column stray int`.execute(restricted.app)).rejects.toThrow();
    await expect(sql`drop table engine_wake`.execute(restricted.app)).rejects.toThrow();

    // The engine and the API-side service run on it: a post goes out.
    const engine = createEngine({ ...engineDeps(), config, dbs: restricted }, { tickMs: 300, sweepMs: 5_000 });
    h.clock.set(new Date());
    const { deliveryIds } = await newPiece({ t: { ...t, dbs: restricted }, engine }, owner, { text: 'on the second login', targets: [target(channelId)], schedule: { mode: 'now' } });
    const id = deliveryIds[0] as string;
    const stop = new AbortController();
    const run = engine.runUntil(Date.now() + 30_000, { signal: stop.signal });
    expect(await waitForState(id, 'published')).toBe('published');
    stop.abort();
    expect((await run).jobs).toMatchObject({ failed: 0, stillRunning: 0 });

    // The doctor: information about the runtime login, and the schema checks on the owning login.
    const doctor = async () => {
      const res = await runDoctor({ config, db: (restricted as Databases).app, offline: true, countYoutubeApps: async () => 0 });
      const text = JSON.stringify(res);
      // Nothing of the grants themselves: no password, no hash, no account.
      expect(text).not.toContain(password);
      expect(text).not.toMatch(/IDENTIFIED|PASSWORD '|'@'|`@`/i);
      return Object.fromEntries(res.checks.map((c) => [c.id, c]));
    };
    let checks = await doctor();
    // The doctor gives each read 5 s. On a local server that is busy with other suites an
    // information_schema read can take longer; that says nothing about the login, so ask again.
    const SCHEMA_CHECKS = ['migrations', 'db_session', 'db_guards'];
    for (let i = 0; i < 5 && SCHEMA_CHECKS.some((c) => checks[c]?.detail?.includes('timed out after')); i++) checks = await doctor();
    expect(checks.db).toMatchObject({ status: 'pass' });
    expect(checks.db?.detail).toContain('The running app uses APP_DATABASE_URL, a second login. It cannot DROP, ALTER or change triggers.');
    for (const idOf of SCHEMA_CHECKS) expect(checks[idOf], `${idOf}: ${checks[idOf]?.detail}`).toMatchObject({ status: 'pass' });

    // A second login that is not restricted is reported, as a warning, never as a failure.
    await adminConn.run(`GRANT ALTER, DROP, TRIGGER ON \`${t.name}\`.* TO '${user}'@'%'`);
    checks = await doctor();
    expect(checks.db).toMatchObject({ status: 'warn' });
    expect(checks.db?.detail).toContain('but it can still DROP, ALTER, change triggers');

    // One login (the default): the same check passes and says so.
    const one = await runDoctor({ config: testConfig(t), db: t.dbs.app, offline: true, countYoutubeApps: async () => 0 });
    const db = one.checks.find((c) => c.id === 'db');
    expect(db).toMatchObject({ status: 'pass' });
    expect(db?.detail).toContain('The running app uses DATABASE_URL (one login, the default). It can DROP, ALTER, change triggers, as the login that owns the tables.');
  } finally {
    await restricted?.destroy().catch(() => undefined);
    await adminConn.run(`DROP USER IF EXISTS '${user}'@'%'`).catch(() => undefined);
    await adminConn.close();
  }
});
