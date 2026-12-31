/**
 * Deleting ended guest demos never gets in the way of publishing (ADR 0023 §6): it comes after the
 * posts, after the publisher's lock is free for the next run, and an error in it changes nothing.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { cleanUpGuests } from '../../src/auth/guest-cleanup';
import { createOutbound } from '../../src/connectors/outbound';
import { publisherLockPurpose, runPublisher } from '../../src/cron/publisher';
import { withNamedLock } from '../../src/db/index';
import { useTestDatabase } from '../helpers/db';
import { jsonInit, signUp, type TestApp } from '../helpers/fixtures';
import { guestApp } from '../helpers/guests';
import { published } from '../helpers/publisher';

vi.mock('../../src/auth/guest-cleanup', () => ({ cleanUpGuests: vi.fn() }));
const cleaning = vi.mocked(cleanUpGuests);

const tdb = useTestDatabase();
let dataDir: string;
let ta: TestApp;
let cookie: string;
let channelId: string;

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'cc-guest-publisher-'));
  ta = guestApp(tdb(), { env: { DATA_DIR: dataDir } });
  cookie = await signUp(ta);
  const res = await ta.app.request('/api/connect/sandbox', jsonInit(ta.deps, 'POST', { displayName: 'Mine', profile: 'reliable', idempotency: 'native_key' }, cookie));
  channelId = ((await res.json()) as { channel: { id: string } }).channel.id;
});
afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});
afterEach(() => {
  cleaning.mockReset();
});

async function run(opts: Parameters<typeof runPublisher>[1]) {
  const { config, log, vault, media } = ta.deps;
  const { http } = createOutbound({ config, db: tdb().dbs.worker, log });
  try {
    return await runPublisher({ config, dbs: tdb().dbs, log, vault, media, http }, { graceMs: 5_000, ...opts });
  } finally {
    await http.close();
  }
}

it('an error in it does not touch the posts or the run', async () => {
  cleaning.mockRejectedValue(new Error('the clean-up broke'));
  const res = await ta.app.request('/api/pieces', jsonInit(ta.deps, 'POST', { text: 'A real post', targets: [{ channelId }], schedule: { mode: 'now' } }, cookie));
  const { results } = (await res.json()) as { results: { deliveryId: string }[] };
  const isOut = published(tdb(), results.map((r) => r.deliveryId));
  // One run is enough, except on a very busy computer: there the next one goes on, as in real life.
  let runs = 0;
  while (runs < 5 && !(await isOut())) {
    expect(await run({ runMs: 2_500 })).toMatchObject({ ran: true, lockLost: false });
    expect(cleaning).toHaveBeenCalledTimes(++runs);
  }
  expect(await isOut()).toBe(true);
});

it('runs after the lock is let go, so the next run never waits for it', async () => {
  let free: boolean | undefined;
  cleaning.mockImplementation(async () => {
    free = (await withNamedLock(tdb().dbs.worker, publisherLockPurpose(ta.deps.config.AUTH_SECRET), async () => undefined)).acquired;
    return { removed: 0, waiting: 0, failed: 0 };
  });
  await run({ runMs: 300 });
  expect(free).toBe(true);
});

it('does not start in a run that was told to stop, nor in one that found another at work', async () => {
  await run({ runMs: 5_000, signal: AbortSignal.timeout(200) });
  await withNamedLock(tdb().dbs.worker, publisherLockPurpose(ta.deps.config.AUTH_SECRET), async () => {
    expect(await run({ runMs: 300 })).toEqual({ ran: false, reason: 'another_run_is_working' });
  });
  expect(cleaning).not.toHaveBeenCalled();
});
