/**
 * The Sandbox across two programs (ADR 0023 §7). On Hostinger the website and the cron publisher
 * are separate programs that share only the database: a post made on the website is published by
 * the publisher, and the website's Sandbox feed must show it.
 *
 * Each program here has its own copy of the Sandbox and its own HTTP client, made the way the real
 * programs make theirs (connectors/outbound.ts), with Hostinger's settings.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sandboxFeedResponseSchema, SETUP_KEY_HEADER, type SandboxPost } from '@cloudclipp/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from '../../src/config/index';
import { createOutbound, type Outbound } from '../../src/connectors/outbound';
import { SANDBOX_CHANNEL_HEADER, SANDBOX_WORKSPACE_HEADER } from '../../src/connectors/sandbox/api';
import { createMediaService } from '../../src/media/index';
import { PUBLISHER_HEARTBEAT, readHeartbeat } from '../../src/runtime/heartbeat';
import { Vault } from '../../src/vault/index';
import { useTestDatabase } from '../helpers/db';
import { cookieFrom, createTestApp, jsonInit, silentLogger, testConfig, type TestApp } from '../helpers/fixtures';
import { published, runPublisherUntil } from '../helpers/publisher';

const HOST = 'cloudy.example.com';
const SETUP_KEY = 'a-setup-key-for-this-test-only';
const tdb = useTestDatabase();

let dataDir: string;
let config: Config;
let website: Outbound;
let publisher: Outbound;
let ta: TestApp;
let cookie: string;

/** A request as the browser sends it to the hosted site. */
function request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const init = jsonInit(ta.deps, method, body, cookie);
  return Promise.resolve(ta.app.request(path, { ...init, headers: { ...(init.headers as Record<string, string>), host: HOST, ...headers } }));
}

/** One run of the cron publisher, with its own Sandbox and HTTP client. */
async function publish(until: () => Promise<boolean>): Promise<void> {
  const log = silentLogger();
  const vault = Vault.fromBase64(config.CLOUDCLIPP_KEK);
  const dbs = tdb().dbs;
  await runPublisherUntil({ config, dbs, log, vault, media: createMediaService({ config, dbs, log, vault }), http: publisher.http }, until);
}

async function connect(profile: string, idempotency: string): Promise<string> {
  const res = await request('POST', '/api/connect/sandbox', { displayName: `Demo ${profile}`, profile, idempotency });
  expect(res.status).toBe(201);
  return ((await res.json()) as { channel: { id: string } }).channel.id;
}

async function post(channelId: string, text: string, settings: Record<string, unknown> = {}): Promise<string> {
  const res = await request('POST', '/api/pieces', { text, targets: [{ channelId, settings }], schedule: { mode: 'now' } });
  expect(res.status).toBe(201);
  return ((await res.json()) as { results: { deliveryId: string }[] }).results[0]?.deliveryId as string;
}

const stateOf = async (deliveryId: string) => (await tdb().dbs.owner.selectFrom('delivery').select('state').where('id', '=', deliveryId).executeTakeFirstOrThrow()).state;

async function feed(): Promise<SandboxPost[]> {
  return sandboxFeedResponseSchema.parse(await (await request('GET', '/api/sandbox/feed')).json()).posts;
}

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'cc-sandbox-two-'));
  config = testConfig(tdb(), { HOSTING: 'hostinger', APP_URL: `https://${HOST}`, SETUP_KEY, DATA_DIR: dataDir, ENABLE_SANDBOX: 'true' });
  const log = silentLogger();
  website = createOutbound({ config, db: tdb().dbs.app, log });
  publisher = createOutbound({ config, db: tdb().dbs.worker, log });
  ta = createTestApp(tdb(), { config, http: website.http, ...(website.sandbox ? { sandbox: website.sandbox } : {}) });
  const signedUp = await request('POST', '/api/auth/sign-up/email', { name: 'Owner', email: 'owner@example.com', password: 'correct-horse-battery' }, { [SETUP_KEY_HEADER]: SETUP_KEY });
  expect(signedUp.status).toBe(200);
  cookie = cookieFrom(signedUp);
});

afterAll(async () => {
  await website.http.close();
  await publisher.http.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('the website and the publisher are two programs', () => {
  it('a post scheduled on the website and published by the publisher shows in the website’s feed', async () => {
    const id = await post(await connect('reliable', 'native_key'), 'Hello from the website');
    await publish(published(tdb(), [id]));
    expect(await stateOf(id)).toBe('published');

    const [shown, ...others] = await feed();
    expect(others).toEqual([]);
    expect(shown).toMatchObject({ text: 'Hello from the website', requestCount: 1, checkCount: 0, waitCount: 0, postsForPartKey: 1 });
  });

  it('a lost reply is checked by the next run, and the feed shows one post', async () => {
    const id = await post(await connect('reliable', 'record_key'), 'My reply gets lost', { faults: ['server_error_after_create'] });
    // The platform saves the post and the answer is an error: this run cannot know what happened,
    // and ends. The next one asks: the post must be found, not sent again.
    const outcomes = async () => (await tdb().dbs.owner.selectFrom('attempt as a').innerJoin('part as p', 'p.id', 'a.part_id').select('a.outcome').where('p.delivery_id', '=', id).execute()).map((a) => a.outcome);
    await publish(async () => (await outcomes()).includes('unknown'));
    expect(await outcomes()).toEqual(['unknown']);
    await publish(published(tdb(), [id]));
    expect(await stateOf(id)).toBe('published');
    expect(await outcomes()).toEqual(['reconciled_found']);

    const shown = (await feed()).filter((p) => p.text === 'My reply gets lost');
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ requestCount: 1, checkCount: 1, postsForPartKey: 1 });
  });

  it('the publisher says in its heartbeat that it has the Sandbox', async () => {
    expect((await readHeartbeat(dataDir, PUBLISHER_HEARTBEAT))?.sandbox).toBe(true);
  });

  it('serves the pretend platform on no address of the site: only the connector, inside a program, reaches it', async () => {
    const before = (await feed()).length;
    const channel = await tdb().dbs.owner.selectFrom('channel').select(['id', 'workspace_id', 'external_id']).executeTakeFirstOrThrow();
    const res = await request('POST', `/sandbox-platform/v1/accounts/${channel.external_id}/posts`, { text: 'forged', partKey: 'cc:forged' }, { [SANDBOX_WORKSPACE_HEADER]: channel.workspace_id, [SANDBOX_CHANNEL_HEADER]: channel.id });
    expect(res.status).toBe(404);
    expect(await feed()).toHaveLength(before);
  });
});
