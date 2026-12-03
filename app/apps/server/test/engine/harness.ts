/**
 * Engine test harness: a temp database (the job queue is two of its tables), a fake clock shared
 * by the engine and the in-process Sandbox platform, an HttpClient wired to the platform, and
 * helpers to create workspaces, Sandbox channels and pieces and to run the engine loop step by step.
 *
 * Setup rows and assertions go through `t.dbs.owner` (the test's own handle); the engine and the
 * services under test run on `t.dbs.app` / `t.dbs.worker`, where every statement is checked for
 * its workspace filter.
 */
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { Readable } from 'node:stream';
import { CONNECTORS } from '../../src/connectors/registry';
import { HttpClient, type FetchLike } from '../../src/connectors/http';
import { sandboxConnector } from '../../src/connectors/sandbox/index';
import { createSandboxPlatform, sandboxFetch, type SandboxPlatform, type SandboxPlatformOptions } from '../../src/connectors/sandbox/platform';
import { NotImplementedError, type Connector } from '../../src/connectors/sdk';
import type { Config } from '../../src/config/index';
import { toJson, withWorkspaceOn } from '../../src/db/index';
import type { ConnectorId } from '@cloudclipp/shared';
import { createEngine, type Engine } from '../../src/engine/index';
import type { CreateEngineOptions } from '../../src/engine/engine';
import { tableJobSink, type EngineJobData, type JobSink } from '../../src/engine/jobs';
import { createPiece, type CreatePieceInput } from '../../src/engine/pieces';
import { serviceCore } from '../../src/engine/service';
import { createLogger, type Logger } from '../../src/log';
import type { MediaService } from '../../src/media/index';
import { insertCredential } from '../../src/vault/credentials';
import { Vault } from '../../src/vault/index';
import type { TestDatabase } from '../helpers/db';
import { afterEach } from 'vitest';

/**
 * What the engines of this test file logged (info and above), kept in memory. When a test fails,
 * the last lines are printed with the failure: an engine test that fails once in many runs
 * otherwise leaves nothing to tell a slow machine from a real fault. Secrets are already masked
 * by the logger.
 */
const LOG_KEEP = 300;
const engineLog: string[] = [];
const engineLogSink = new Writable({
  write(chunk: Buffer, _enc, done) {
    engineLog.push(chunk.toString('utf8').trimEnd());
    if (engineLog.length > LOG_KEEP) engineLog.splice(0, engineLog.length - LOG_KEEP);
    done();
  },
});
afterEach((ctx) => {
  if (ctx.task.result?.state === 'fail' && engineLog.length) {
    const lines = engineLog.slice(-80);
    console.error(`\n--- engine log of the failed test "${ctx.task.name}" (last ${lines.length} lines) ---\n${lines.join('\n')}\n--- end ---`);
  }
  engineLog.length = 0;
});
import { addMember, createUser, createWorkspace, testConfig } from '../helpers/fixtures';

export class FakeClock {
  t: number;
  constructor(start = Date.parse('2026-11-11T09:00:00.000Z')) {
    this.t = start;
  }
  now = (): Date => new Date(this.t);
  advance(ms: number): void {
    this.t += ms;
  }
  set(d: Date): void {
    this.t = d.getTime();
  }
}

export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A media service with no media (engine tests post text): everything media-related is "not built". */
export function stubMedia(): MediaService {
  const todo = (what: string): never => {
    throw new NotImplementedError(`media.${what}`);
  };
  return {
    saveUpload: async () => todo('saveUpload'),
    getAsset: async () => null,
    listRenditions: async () => [],
    deleteAsset: async () => todo('deleteAsset'),
    freeAsset: async () => todo('freeAsset'),
    openStream: async () => todo('openStream'),
    publicUrl: () => todo('publicUrl'),
    verifyToken: () => null,
    validateForChannel: async () => todo('validateForChannel'),
    validationMatrix: async () => [],
    requestFix: async () => todo('requestFix'),
    helpersFor: () => ({
      openStream: async () => Readable.from([]),
      size: async () => 0,
      publicUrl: () => todo('publicUrl'),
    }),
    startWorkers: async () => undefined,
    stopWorkers: async () => undefined,
    status: () => ({ ok: true, detail: 'stub' }),
  };
}

/** A logger that captures every line (secret scans). */
export function captureLogger(level = 'debug'): { log: Logger; lines: string[] } {
  const lines: string[] = [];
  const dest = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(chunk.toString('utf8'));
      cb();
    },
  });
  return { log: createLogger({ level, pretty: false, destination: dest }), lines };
}

export interface Harness {
  t: TestDatabase;
  clock: FakeClock;
  platform: SandboxPlatform;
  http: HttpClient;
  /**
   * The engine's job sink, wrapped so that everything sent through it is recorded in `sent`.
   * Pass it on (`{ jobs: h.jobs }`) to any further engine a test builds on this database.
   */
  jobs: JobSink;
  /**
   * Every timer and refresh job sent through `jobs`, in order (for payload scans). Prepare and
   * commit jobs are not sent: they are the `engine_job` rows (read them through `t.dbs.owner`).
   */
  sent: { queue: string; data: EngineJobData }[];
  engine: Engine;
  config: Config;
  vault: Vault;
  media: MediaService;
  log: Logger;
  connectors: Readonly<Record<ConnectorId, Connector>>;
  close(): Promise<void>;
}

export interface HarnessOptions {
  platform?: SandboxPlatformOptions;
  engine?: CreateEngineOptions;
  connectors?: Partial<Record<ConnectorId, Connector>>;
  log?: Logger;
  /** Wrap the in-process fetch (network faults). */
  wrapFetch?: (inner: FetchLike) => FetchLike;
  clock?: FakeClock;
}

export async function createHarness(t: TestDatabase, opts: HarnessOptions = {}): Promise<Harness> {
  const clock = opts.clock ?? new FakeClock();
  const platform = createSandboxPlatform({ now: clock.now, seed: 1, slowMs: 5, hangMs: 2_000, readAfterWriteDelayMs: 30_000, ...(opts.platform ?? {}) });
  const log = opts.log ?? createLogger({ level: 'info', destination: engineLogSink });
  const inner = sandboxFetch(platform) as unknown as FetchLike;
  const http = new HttpClient({ fetch: opts.wrapFetch ? opts.wrapFetch(inner) : inner, now: clock.now, log, sleep: async () => undefined });
  const sent: { queue: string; data: EngineJobData }[] = [];
  const innerSink = tableJobSink(clock.now);
  const jobs: JobSink = {
    async send(trx, queue, data, o) {
      sent.push({ queue, data });
      return innerSink.send(trx, queue, data, o);
    },
  };
  const config = testConfig(t);
  const vault = Vault.fromBase64(config.CLOUDCLIPP_KEK);
  const media = stubMedia();
  const connectors = { ...CONNECTORS, ...(opts.connectors ?? {}) } as Readonly<Record<ConnectorId, Connector>>;
  const engine = createEngine(
    { config, dbs: t.dbs, log, vault, media, http, connectors, now: clock.now },
    {
      deadlines: { textCreateMs: 500, statusReadMs: 500, prepareMs: 1_000, refreshMs: 500, reachabilityMs: 200, mediaChunkMs: 500 },
      random: seeded(7),
      projectorGapWaitMs: 0,
      jobs,
      ...(opts.engine ?? {}),
    },
  );
  return {
    t,
    clock,
    platform,
    http,
    jobs,
    sent,
    engine,
    config,
    vault,
    media,
    log,
    connectors,
    async close() {
      // Nothing of the queue to stop: it is rows. An engine a test started stops itself.
      platform.close();
    },
  };
}

export async function ownerWorkspace(t: TestDatabase, name?: string): Promise<{ workspaceId: string; userId: string }> {
  const workspaceId = await createWorkspace(t.dbs.owner, name ? { name } : {});
  const userId = await createUser(t.dbs.owner);
  await addMember(t.dbs.owner, workspaceId, userId);
  return { workspaceId, userId };
}

/** Creates a Sandbox channel through the connector's connect(). Optionally with a token credential. */
export async function sandboxChannel(
  h: Pick<Harness, 't' | 'vault'>,
  workspaceId: string,
  opts: { profile?: string; idempotency?: string; name?: string; token?: string; connectorId?: string } = {},
): Promise<string> {
  const res = await sandboxConnector.connect({} as never, { kind: 'none', options: { profile: opts.profile ?? 'reliable', idempotency: opts.idempotency ?? 'native_key', ...(opts.name ? { displayName: opts.name } : {}) } });
  const id = randomUUID();
  let credentialId: string | null = null;
  if (opts.token) {
    credentialId = await insertCredential(h.t.dbs.owner, h.vault, { workspaceId, ownerKind: 'channel', ownerId: id, kind: 'token', secret: { accessToken: opts.token } });
  }
  await h.t.dbs.owner
    .insertInto('channel')
    .values({
      id,
      workspace_id: workspaceId,
      connector_id: opts.connectorId ?? 'sandbox',
      external_id: res.externalId,
      display_name: opts.name ?? res.displayName,
      handle: res.handle,
      avatar_url: null,
      credential_id: credentialId,
      capabilities: toJson(res.capabilities),
      settings: toJson(res.settings),
    })
    .execute();
  return id;
}

/** Creates a piece through the same service as POST /api/pieces. */
export async function newPiece(
  h: Pick<Harness, 't' | 'engine'>,
  ctx: { workspaceId: string; userId: string },
  input: Partial<CreatePieceInput> & { targets: CreatePieceInput['targets']; schedule: CreatePieceInput['schedule'] },
): Promise<{ pieceId: string; deliveryIds: string[] }> {
  const core = h.engine.core;
  const body: CreatePieceInput = { doc: {}, text: 'Hello from CloudClipp', assets: [], ...input };
  const res = await withWorkspaceOn(h.t.dbs.app, ctx.workspaceId, (trx) => createPiece(core, trx, { workspaceId: ctx.workspaceId, userId: ctx.userId, source: 'sandbox_test' }, body));
  if (!res.created) throw new Error(`piece not created: ${JSON.stringify(res.results)}`);
  return { pieceId: res.piece.id, deliveryIds: res.results.map((r) => r.deliveryId as string) };
}

export function target(channelId: string, settings: Record<string, unknown> = {}, text?: string): CreatePieceInput['targets'][number] {
  return { channelId, overrides: text !== undefined ? { text } : {}, settings };
}

/** One engine step: (sweep) + tick + drain all queued jobs (repeat until quiet). */
export async function step(h: Harness, opts: { sweep?: boolean } = {}): Promise<void> {
  if (opts.sweep) await h.engine.sweep();
  for (let i = 0; i < 20; i++) {
    await h.engine.tick();
    const ran = await h.engine.drain();
    if (ran === 0) break;
  }
}

/** Advances the clock in `stepMs` increments, stepping the engine each time. */
export async function runFor(h: Harness, totalMs: number, stepMs = 5_000, sweepEveryMs = 30_000): Promise<void> {
  let elapsed = 0;
  let sinceSweep = 0;
  while (elapsed < totalMs) {
    h.clock.advance(stepMs);
    elapsed += stepMs;
    sinceSweep += stepMs;
    const sweep = sinceSweep >= sweepEveryMs;
    if (sweep) sinceSweep = 0;
    await step(h, { sweep });
  }
}

export async function deliveryRow(h: Pick<Harness, 't'>, id: string) {
  return h.t.dbs.owner.selectFrom('delivery').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
}

export async function attemptsOf(h: Pick<Harness, 't'>, deliveryId: string) {
  return h.t.dbs.owner
    .selectFrom('attempt')
    .innerJoin('part', 'part.id', 'attempt.part_id')
    .select(['attempt.id', 'attempt.outcome', 'attempt.error_kind', 'attempt.attempt_no', 'attempt.platform_id', 'attempt.dispatched_at', 'part.seq', 'attempt.message'])
    .where('part.delivery_id', '=', deliveryId)
    .orderBy('part.seq')
    .orderBy('attempt.attempt_no')
    .execute();
}

export async function partsOf(h: Pick<Harness, 't'>, deliveryId: string) {
  return h.t.dbs.owner.selectFrom('part').selectAll().where('delivery_id', '=', deliveryId).orderBy('seq').execute();
}

export async function stateTrail(h: Pick<Harness, 't'>, deliveryId: string): Promise<string[]> {
  const rows = await h.t.dbs.owner.selectFrom('delivery_state_change').select(['from_state', 'to_state']).where('delivery_id', '=', deliveryId).orderBy('seq').execute();
  return rows.map((r) => `${r.from_state ?? '∅'}>${r.to_state}`);
}

export function partKey(partId: string): string {
  return `cc:${partId}`;
}
