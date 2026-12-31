/**
 * Guest login on Hostinger (ADR 0023 §3, §7): the website offers it only while the cron publisher,
 * a program with settings of its own, would really send a guest's posts. And what the doctor says.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GUEST_MESSAGES, installStatusResponseSchema, problemDetailsSchema, SETUP_KEY_HEADER } from '@cloudclipp/shared';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { guestLoginCheck } from '../../src/cli/guest-login-check';
import { PUBLISHER_HEARTBEAT, writeHeartbeat } from '../../src/runtime/heartbeat';
import { useTestDatabase } from '../helpers/db';
import { jsonInit, testConfig, type TestApp } from '../helpers/fixtures';
import { guestApp, requestGuest } from '../helpers/guests';

const host = 'cloudy.example.com';
const SETUP_KEY = 'a-setup-key-for-this-test-only';
const tdb = useTestDatabase();

let dataDir: string;
let ta: TestApp;
const hosted = (env: Record<string, string> = {}) =>
  testConfig(tdb(), { HOSTING: 'hostinger', APP_URL: `https://${host}`, SETUP_KEY, DATA_DIR: dataDir, ENABLE_SANDBOX: 'true', ENABLE_GUEST_LOGIN: 'true', ...env });

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'cc-guest-hosted-'));
  ta = guestApp(tdb(), { config: hosted() });
  const init = jsonInit(ta.deps, 'POST', { name: 'Owner', email: 'owner@example.com', password: 'correct-horse-battery' });
  const res = await ta.app.request('/api/auth/sign-up/email', { ...init, headers: { ...(init.headers as Record<string, string>), host, [SETUP_KEY_HEADER]: SETUP_KEY } });
  expect(res.status).toBe(200);
});
afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

const offered = async () => installStatusResponseSchema.parse(await (await ta.app.request('/api/install', { headers: { host } })).json()).guestLogin;
const start = () => requestGuest(ta, { headers: { host } });
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

describe('the publisher decides whether a demo can start', () => {
  it.each([
    ['it never ran', async () => rm(join(dataDir, 'heartbeat'), { recursive: true, force: true })],
    ['it has the Sandbox off (the setting is missing from its env file)', async () => writeHeartbeat(dataDir, PUBLISHER_HEARTBEAT, new Date(), { egress: 'direct', sandbox: false })],
    ['it is an older build that says nothing about the Sandbox', async () => writeHeartbeat(dataDir, PUBLISHER_HEARTBEAT, new Date(), { egress: 'direct' })],
    ['it stopped running a while ago', async () => writeHeartbeat(dataDir, PUBLISHER_HEARTBEAT, minutesAgo(6), { sandbox: true })],
  ])('not while %s', async (_why, arrange) => {
    await arrange();
    expect(await offered()).toBe(false);
    const res = await start();
    expect(res.status).toBe(503);
    expect(problemDetailsSchema.parse(await res.json())).toMatchObject({ code: 'guest_unavailable', detail: GUEST_MESSAGES.unavailable });
    expect(await tdb().dbs.owner.selectFrom('guest').selectAll().execute()).toEqual([]);
  });

  it('while it runs with the Sandbox on', async () => {
    await writeHeartbeat(dataDir, PUBLISHER_HEARTBEAT, minutesAgo(1), { egress: 'direct', sandbox: true });
    expect(await offered()).toBe(true);
    expect((await start()).status).toBe(200);
  });
});

describe('what the doctor says about it', () => {
  const guests = async () => (await tdb().dbs.owner.selectFrom('user').select('id').where('isAnonymous', '=', true).execute()).length;

  it('names the setting that is missing, and where', async () => {
    const say = async (env: Record<string, string>) => {
      const c = await guestLoginCheck(hosted(env), tdb().dbs.app);
      return `${c.status}: ${c.detail}`;
    };
    await writeHeartbeat(dataDir, PUBLISHER_HEARTBEAT, new Date(), { sandbox: true });
    expect(await say({})).toBe(`pass: The Sandbox and guest login are on. Guest demos in the database: ${await guests()}.`);
    expect(await say({ ENABLE_GUEST_LOGIN: '' })).toMatch(/^pass: The Sandbox is on, guest login is off\./);
    expect(await say({ ENABLE_GUEST_LOGIN: '', ENABLE_SANDBOX: '' })).toMatch(/^pass: Both off\./);
    expect(await say({ ENABLE_SANDBOX: '' })).toMatch(/^warn: ENABLE_GUEST_LOGIN is on but ENABLE_SANDBOX is not/);
    await writeHeartbeat(dataDir, PUBLISHER_HEARTBEAT, new Date(), { sandbox: false });
    expect(await say({})).toMatch(/^warn: .*not in the publisher \(cron\).*no guest demo can start\. Add ENABLE_SANDBOX=true to the env file/);
    expect(await say({ ENABLE_GUEST_LOGIN: '' })).toMatch(/^warn: .*stay scheduled\. Add ENABLE_SANDBOX=true/);
    await writeHeartbeat(dataDir, PUBLISHER_HEARTBEAT, minutesAgo(10), { sandbox: true });
    expect(await say({})).toMatch(/^warn: .*has not run in the last 5 minutes/);
  });

  it('counts the guests, and says when ended ones are not deleted', async () => {
    const say = async (env: Record<string, string> = {}) => {
      const c = await guestLoginCheck(hosted(env), tdb().dbs.app);
      return `${c.status}: ${c.detail}`;
    };
    await writeHeartbeat(dataDir, PUBLISHER_HEARTBEAT, new Date(), { sandbox: true });
    const before = await guests();
    expect((await start()).status).toBe(200);
    const demos = before + 1;
    expect(await say()).toBe(`pass: The Sandbox and guest login are on. Guest demos in the database: ${demos}.`);
    // Ended a moment ago: the publisher has not got to it yet.
    await sql`update guest set expires_at = now(3) - interval 5 minute`.execute(tdb().dbs.owner);
    expect(await say()).toMatch(/^pass: /);
    await sql`update guest set expires_at = now(3) - interval 61 minute`.execute(tdb().dbs.owner);
    const stuck = `Guest demos in the database: ${demos}. ${demos} of them ended over an hour ago and should be gone. The publisher deletes them; its log says why it could not.`;
    expect(await say()).toBe(`warn: The Sandbox and guest login are on. ${stuck}`);
    // Switched off again, they are still worth knowing about.
    expect(await say({ ENABLE_GUEST_LOGIN: '', ENABLE_SANDBOX: '' })).toBe(`warn: Both off. ${stuck}`);
  });
});
