/**
 * The engine's real loops: startEngine() runs the startup sweep, the pg-boss workers, the dispatcher
 * (tick + LISTEN cc_wake) and reports health; a "publish now" post goes out in real time.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { getEngineHealth, startEngine, stopEngine } from '../../src/engine/index';
import { useTestDatabase } from '../helpers/db';
import { createHarness, deliveryRow, newPiece, ownerWorkspace, sandboxChannel, target, type Harness } from './harness';

const tdb = useTestDatabase({ queues: true, workerMax: 10, appMax: 4 });
let h: Harness;

beforeAll(async () => {
  h = await createHarness(tdb());
});
afterAll(async () => {
  await stopEngine();
  await h?.close();
});

it('publishes through the running loops and reports a fresh dispatcher tick', async () => {
  const realNow = () => new Date();
  const engine = await startEngine(
    { config: h.config, dbs: h.t.dbs, boss: h.boss, log: h.log, vault: h.vault, media: h.media, http: h.http, connectors: h.connectors, now: realNow },
    { tickMs: 1_000, sweepMs: 5_000 },
  );
  h.clock.set(new Date());
  const owner = await ownerWorkspace(h.t);
  const ch = await sandboxChannel(h, owner.workspaceId);
  const { deliveryIds } = await newPiece({ t: h.t, engine }, owner, { targets: [target(ch)], schedule: { mode: 'now' } });
  const id = deliveryIds[0] as string;
  const deadline = Date.now() + 30_000;
  let state = '';
  while (Date.now() < deadline) {
    state = (await deliveryRow(h, id)).state;
    if (state === 'published') break;
    await new Promise((r) => setTimeout(r, 200));
  }
  expect(state).toBe('published');
  const health = getEngineHealth();
  expect(health.running).toBe(true);
  expect(health.implemented).toBe(true);
  expect(health.dispatcherLastTickAt).not.toBeNull();
  expect(Date.now() - (health.dispatcherLastTickAt?.getTime() ?? 0)).toBeLessThan(30_000);
  await stopEngine();
  expect(getEngineHealth().running).toBe(false);
});
