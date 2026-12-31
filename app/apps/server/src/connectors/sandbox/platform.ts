/**
 * The Sandbox fake platform (connectors.md §7): an in-process Hono app. The connector's requests
 * are answered inside the program that sends them (`sandboxAddress()` for the HTTP client's
 * `local`); nothing travels over a network.
 *
 * - The app (`sandboxApp`) holds the platform's rules. What it was sent is kept in a **store**:
 *     - in MariaDB (./db-store.ts), what the real programs use: on Hostinger the website and the
 *       cron publisher are separate programs that share only the database (ADR 0023 §7);
 *     - in memory (`createSandboxPlatform()` below), a library for tests, with calls to look at
 *       what arrived and to inject faults.
 * - Every idempotency strategy is supported, chosen per request by the connector:
 *     native_key  `Idempotency-Key` header: a replay returns the original 201 (kept 24 h)
 *     record_key  client-chosen `rkey`: a second create answers 409 record_exists with the post
 *     container   create a container (prepare), publish it once (a second publish -> 409)
 *     lookup      `GET /v1/accounts/:a/posts?since=` lists visible posts (read-after-write delay)
 *     none        plain create, nothing to read back
 * - Fault injection: a behaviour profile per channel (`x-sandbox-profile`, seeded randomness, or
 *   the same fault on the first request of every post with `x-sandbox-scripted`), a per-post list
 *   (`x-sandbox-faults`, consumed in order per `x-sandbox-post-key`), or per test
 *   (`injectFault`). Faults apply to "commit-like" requests (create post, publish container).
 * - Counters per part key: commit-like requests, checks after a lost reply (`x-sandbox-check`),
 *   "wait" answers, and posts (the chaos suite's "at most one post per part" oracle).
 *
 * Clean room: this is our own fake API, not a model of any real platform's endpoints.
 */
import { createHash, randomBytes } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { PROBLEM_CONTENT_TYPE, SANDBOX_FAULTS, SANDBOX_PERMALINK, SANDBOX_PROFILES, SANDBOX_TEXT_MAX, type SandboxFault, type SandboxProfile } from '@cloudclipp/shared';
import { isUuid } from '../../db/index';
import type { Logger } from '../../log';
import { SANDBOX_CHANNEL_HEADER, SANDBOX_CHECK_HEADER, SANDBOX_ORIGIN, SANDBOX_PLATFORM_MOUNT, SANDBOX_WORKSPACE_HEADER } from './api';

export interface SandboxPlatformOptions {
  now?: () => Date;
  /** Seed of the profile randomness (deterministic tests). Default: random. */
  seed?: number;
  /** Delay of `slow` (ms). Default 1500. */
  slowMs?: number;
  /** How long `commit_then_hang` holds the response after creating (ms). Default 45 000. */
  hangMs?: number;
  /** Read-after-write delay of lookups for `read_after_write_delay` (ms, platform clock). Default 30 000. */
  readAfterWriteDelayMs?: number;
  /** Retry-After of `rate_limit` (seconds). Default 30. */
  retryAfterSeconds?: number;
  /** Idempotency-key retention (ms). Default 24 h. */
  keyRetentionMs?: number;
  /** Container lifetime (ms). Default 24 h. */
  containerTtlMs?: number;
  /** Per-account daily post quota reported by /quota. Default 1000. */
  dailyQuota?: number;
  /** Probability of each fault per commit-like request, per profile (overrides the defaults). */
  profileRates?: Partial<Record<SandboxProfile, Partial<Record<SandboxFault, number>>>>;
}

export type SandboxPostKind = 'root' | 'reply' | 'comment';

// ------------------------------------------------------------------ the store

/** Whose request it is. The copy in memory goes by the account, the stored one by the workspace and the channel. */
export interface SandboxScope {
  /** The account in the address; null when the address names a post or container instead. */
  account: string | null;
  workspaceId: string;
  channelId: string;
}

/** What a request may be repeated with: an idempotency key (kept for a while) or the record's own key (for good). */
export interface SandboxKey {
  kind: 'idempotency' | 'record';
  value: string;
}

export interface SandboxPostInput {
  partKey: string;
  postKey: string | null;
  kind: SandboxPostKind;
  parentId: string | null;
  text: string;
  mediaCount: number;
}

export interface NewSandboxPost extends SandboxPostInput {
  key: SandboxKey | null;
  at: Date;
  visibleAt: Date;
  publishAt: Date | null;
  /**
   * False: the platform is slow and saves without looking at the key again (see `slow` in
   * sandboxApp). Only the copy in memory can do that; the stored one has a unique key.
   */
  lookAgain: boolean;
}

export interface SandboxPostRecord extends SandboxPostInput {
  id: string;
  account: string;
  permalink: string;
  createdAt: string;
  visibleAt: string;
  publishAt: string | null;
  fingerprint: string;
  removed: boolean;
}

export interface SandboxContainerRecord extends SandboxPostInput {
  id: string;
  account: string;
  expiresAt: string;
  /** Set once it was published. */
  postId: string | null;
}

/** One post of the feed, with what Cloudy asked the platform about its part. */
export interface SandboxFeedPost extends Pick<SandboxPostRecord, 'id' | 'partKey' | 'kind' | 'parentId' | 'text' | 'mediaCount' | 'permalink' | 'createdAt' | 'visibleAt'> {
  channelId: string;
  /** Requests to publish this part. */
  requests: number;
  /** Checks of what became of a request whose reply was lost. */
  checks: number;
  /** "Wait" answers (429). */
  waits: number;
  /** Posts the platform holds for this part: 1, or something went out twice. */
  postsForPart: number;
}

export interface SandboxFeedQuery {
  workspaceId: string;
  /** The workspace's Sandbox channels, each with its account at the platform. */
  channels: readonly { id: string; account: string }[];
  limit: number;
}

/** Where the platform keeps what it was sent. */
export interface SandboxStore {
  /** Counts one commit-like request of a part and says how many there were, this one included. */
  countRequest(s: SandboxScope, partKey: string, postKey: string | null): Promise<number>;
  countCheck(s: SandboxScope, partKey: string, postKey: string | null): Promise<void>;
  countWait(s: SandboxScope, partKey: string, postKey: string | null): Promise<void>;
  /** The next of `available` faults listed for a post, counted from 0; null when all were used. */
  takeFault(s: SandboxScope, partKey: string, postKey: string, available: number): Promise<number | null>;
  /** The post made with this key, also one that was removed since. */
  postByKey(s: SandboxScope, key: SandboxKey): Promise<SandboxPostRecord | null>;
  /** The platform forgets an idempotency key it has kept long enough. */
  forgetKey(s: SandboxScope, key: SandboxKey): Promise<void>;
  /** Makes the post. `created: false`: the key was already taken, and `post` is the one that has it. */
  createPost(s: SandboxScope, input: NewSandboxPost): Promise<{ post: SandboxPostRecord; created: boolean }>;
  /** Also a post that was removed since. */
  postById(s: SandboxScope, id: string): Promise<SandboxPostRecord | null>;
  removePost(s: SandboxScope, id: string, at: Date): Promise<boolean>;
  /** Newest first: posts that are there, visible by now and made since then. */
  recentPosts(s: SandboxScope, q: { since: Date; now: Date; limit: number }): Promise<SandboxPostRecord[]>;
  countPostsSince(s: SandboxScope, since: Date): Promise<number>;
  createContainer(s: SandboxScope, input: SandboxPostInput & { at: Date; expiresAt: Date }): Promise<SandboxContainerRecord>;
  containerById(s: SandboxScope, id: string): Promise<SandboxContainerRecord | null>;
  /** Publishes a container once. `created: false`: it already was, and `post` is what it became. */
  publishContainer(s: SandboxScope, container: SandboxContainerRecord, input: { postKey: string | null; at: Date; visibleAt: Date; lookAgain: boolean }): Promise<{ post: SandboxPostRecord; created: boolean }>;
  /** Newest first. */
  feed(q: SandboxFeedQuery): Promise<SandboxFeedPost[]>;
}

/** The platform as a program runs it. */
export interface Sandbox {
  app: Hono;
  feed(q: SandboxFeedQuery): Promise<SandboxFeedPost[]>;
  /**
   * Per-instance access key, only on the copy in memory: a test may mount that one at
   * `/sandbox-platform` (api/app.ts), where every request must carry the key, so other sites cannot
   * forge or read posts. The stored platform has none and is never mounted.
   */
  readonly accessKey?: string;
}

// ------------------------------------------------------------------ rules shared by both stores

const DEFAULT_RATES: Readonly<Record<SandboxProfile, Partial<Record<SandboxFault, number>>>> = {
  reliable: {},
  flaky: { server_error_before_create: 0.1, server_error_after_create: 0.08 },
  slow: { slow: 0.3, commit_then_hang: 0.05 },
  rate_limited: { rate_limit: 0.25 },
  chaos: {
    server_error_before_create: 0.05,
    server_error_after_create: 0.05,
    commit_then_hang: 0.04,
    slow: 0.05,
    rate_limit: 0.06,
    read_after_write_delay: 0.1,
    reject_validation: 0.01,
  },
};

/**
 * What a scripted channel (`x-sandbox-scripted`, ADR 0023 §7) does to the first request of every
 * post, in place of the dice: what its profile is known for, so a demo shows it every time.
 */
const SCRIPT: Readonly<Record<SandboxProfile, SandboxFault | null>> = {
  reliable: null,
  flaky: 'server_error_after_create',
  slow: 'slow',
  rate_limited: 'rate_limit',
  chaos: 'server_error_after_create',
};

const FAULT_SET = new Set<string>(SANDBOX_FAULTS);
const PROFILE_SET = new Set<string>(SANDBOX_PROFILES);
/** Longest key or part name the platform takes (its columns hold 191 characters, prefix included). */
const KEY_MAX = 180;
/** A channel token the fake platform treats as revoked (auth-failure tests). */
export const REVOKED_TOKEN = 'revoked-token';

export function sandboxPermalink(postId: string): string {
  return `${SANDBOX_PERMALINK}${postId}`;
}

/** Normalised text + media count + parent: the lookup fingerprint. */
export function sandboxFingerprint(text: string, mediaCount: number, parentId: string | null): string {
  const norm = text.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
  return createHash('sha256').update(`${norm}\u0000${mediaCount}\u0000${parentId ?? ''}`).digest('hex');
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

export type SandboxDeleteFault = 'forbidden' | 'error_before' | 'error_after';

/** What only the copy in memory offers: counting requests per endpoint, and faults a test injects. */
interface SandboxHooks {
  hit?(endpoint: string): void;
  injectedFault?(partKey: string, account: string | null): SandboxFault | undefined;
  injectedDeleteFault?(postId: string): SandboxDeleteFault | undefined;
}

export interface SandboxAppOptions extends SandboxPlatformOptions {
  /** Refuse a request that does not say whose it is (the stored platform). */
  needsChannel?: boolean;
  hooks?: SandboxHooks;
  log?: Logger;
}

interface Answer {
  status: 201 | 409;
  body: Record<string, unknown>;
}

/** The platform's HTTP API over a store. */
export function sandboxApp(store: SandboxStore, opts: SandboxAppOptions = {}): Hono {
  const now = opts.now ?? (() => new Date());
  const rng = mulberry32(opts.seed ?? Math.floor(Math.random() * 2 ** 31));
  const slowMs = opts.slowMs ?? 1500;
  const hangMs = opts.hangMs ?? 45_000;
  const rawDelayMs = opts.readAfterWriteDelayMs ?? 30_000;
  const retryAfter = opts.retryAfterSeconds ?? 30;
  const keyRetentionMs = opts.keyRetentionMs ?? 24 * 3600_000;
  const containerTtlMs = opts.containerTtlMs ?? 24 * 3600_000;
  const dailyQuota = opts.dailyQuota ?? 1000;
  const hooks = opts.hooks ?? {};
  const rates: Record<SandboxProfile, Partial<Record<SandboxFault, number>>> = { ...DEFAULT_RATES };
  for (const p of SANDBOX_PROFILES) if (opts.profileRates?.[p]) rates[p] = { ...rates[p], ...opts.profileRates[p] };

  const app = new Hono();
  const hit = (label: string) => hooks.hit?.(label);

  const errorBody = (code: string, message: string, extra: Record<string, unknown> = {}) => ({ error: { code, message, ...extra } });

  const scopeOf = (c: Context, account: string | null): SandboxScope => ({
    account,
    workspaceId: c.req.header(SANDBOX_WORKSPACE_HEADER) ?? '',
    channelId: c.req.header(SANDBOX_CHANNEL_HEADER) ?? '',
  });
  const postKeyOf = (c: Context): string | null => c.req.header('x-sandbox-post-key') ?? null;

  app.onError((err, c) => {
    // What a real platform does when its own database fails: a plain 500. The connector then checks.
    opts.log?.warn({ err }, 'the Sandbox platform failed');
    return c.json(errorBody('internal', 'Something went wrong.'), 500);
  });

  app.use('*', async (c, next) => {
    const s = scopeOf(c, null);
    if (opts.needsChannel && !(isUuid(s.workspaceId) && isUuid(s.channelId))) {
      return c.json(errorBody('validation', 'This request does not say which workspace and channel it is for.'), 400);
    }
    const checked = c.req.header(SANDBOX_CHECK_HEADER);
    if (checked && checked.length <= KEY_MAX) await store.countCheck(s, checked, postKeyOf(c));
    await next();
    return undefined;
  });

  /** The fault for this commit-like request: injected, then per-post list, then the profile (scripted or dice). */
  const pickFault = async (c: Context, s: SandboxScope, partKey: string, requests: number): Promise<SandboxFault | null> => {
    const injected = hooks.injectedFault?.(partKey, s.account);
    if (injected) return injected;
    const listHeader = c.req.header('x-sandbox-faults');
    if (listHeader) {
      const list = listHeader.split(',').map((x) => x.trim()).filter((x) => FAULT_SET.has(x)) as SandboxFault[];
      const i = await store.takeFault(s, partKey, postKeyOf(c) ?? partKey, list.length);
      if (i !== null) return list[i] ?? null;
    }
    const profileHeader = c.req.header('x-sandbox-profile') ?? 'reliable';
    const profile = (PROFILE_SET.has(profileHeader) ? profileHeader : 'reliable') as SandboxProfile;
    if (c.req.header('x-sandbox-scripted') === '1') return requests === 1 ? SCRIPT[profile] : null;
    const table = rates[profile];
    const roll = rng();
    let acc = 0;
    for (const f of SANDBOX_FAULTS) {
      acc += table[f] ?? 0;
      if (roll < acc) return f;
    }
    return null;
  };

  const postBody = (p: SandboxPostRecord) => ({ id: p.id, permalink: p.permalink, createdAt: p.createdAt, publishAt: p.publishAt });

  /**
   * Runs a commit-like request with its fault. `create` makes the post (or says it already
   * exists). Faults: reject_* / rate_limit / 5xx-before answer without creating; 5xx-after and
   * hang create first; slow delays; read_after_write_delay hides the post from lookups for a while.
   */
  const withFault = async (
    c: Context,
    s: SandboxScope,
    partKey: string,
    requests: number,
    create: (how: { delayVisible: boolean; lookAgain: boolean }) => Promise<Answer>,
  ): Promise<Response> => {
    // A revoked token (tests: "Bearer revoked-token") is refused before anything else.
    if (c.req.header('authorization') === `Bearer ${REVOKED_TOKEN}`) return c.json(errorBody('invalid_token', 'The access token was revoked.'), 401);
    const fault = await pickFault(c, s, partKey, requests);
    const signal = c.req.raw.signal;
    switch (fault) {
      case 'reject_validation':
        return c.json(errorBody('validation', 'The text is not allowed here (sandbox fault).', { field: 'text' }), 400);
      case 'reject_policy':
        return c.json(errorBody('policy', 'This looks like duplicate content (sandbox fault).'), 403);
      case 'rate_limit':
        await store.countWait(s, partKey, postKeyOf(c));
        c.header('retry-after', String(retryAfter));
        return c.json(errorBody('rate_limited', 'Too many requests (sandbox fault).'), 429);
      case 'server_error_before_create':
        return c.json(errorBody('unavailable', 'The sandbox is temporarily unavailable.'), 503);
      case 'server_error_after_create': {
        await create({ delayVisible: false, lookAgain: true });
        return c.json(errorBody('internal', 'Something went wrong after saving (sandbox fault).'), 500);
      }
      case 'commit_then_hang': {
        const r = await create({ delayVisible: false, lookAgain: true });
        await sleep(hangMs, signal);
        return c.json(r.body, r.status);
      }
      case 'slow': {
        await sleep(slowMs, signal);
        // Saved without looking at the key again: two requests for one part that overlap here give
        // two posts, so the engine's tests see an engine that sends one part twice at a time.
        const r = await create({ delayVisible: false, lookAgain: false });
        return c.json(r.body, r.status);
      }
      case 'read_after_write_delay': {
        const r = await create({ delayVisible: true, lookAgain: true });
        return c.json(r.body, r.status);
      }
      default: {
        const r = await create({ delayVisible: false, lookAgain: true });
        return c.json(r.body, r.status);
      }
    }
  };

  const visibleAt = (at: Date, delayed: boolean): Date => new Date(at.getTime() + (delayed ? rawDelayMs : 0));

  const readJson = async (c: Context): Promise<Record<string, unknown> | null> => {
    try {
      const v = (await c.req.json()) as unknown;
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };

  const parsePostInput = (c: Context, body: Record<string, unknown>): SandboxPostInput => {
    const kindRaw = asString(body.kind) ?? 'root';
    const kind: SandboxPostKind = kindRaw === 'reply' || kindRaw === 'comment' ? kindRaw : 'root';
    const mediaCount = typeof body.mediaCount === 'number' && body.mediaCount >= 0 ? Math.floor(body.mediaCount) : 0;
    return { kind, mediaCount, text: asString(body.text) ?? '', parentId: asString(body.parentId), partKey: asString(body.partKey) ?? 'unknown', postKey: postKeyOf(c) };
  };
  const tooLong = (input: SandboxPostInput): boolean => [...input.text].length > SANDBOX_TEXT_MAX;

  /** The answer when a post with this key is already there. */
  const already = (key: SandboxKey | null, post: SandboxPostRecord): Answer =>
    key?.kind === 'record'
      ? { status: 409, body: errorBody('record_exists', 'A record with this key already exists.', { id: post.id, permalink: post.permalink }) }
      : { status: 201, body: postBody(post) };

  // ---- create a post (native_key / record_key / lookup / none; publishAt = native scheduling)
  app.post('/v1/accounts/:account/posts', async (c) => {
    hit('POST /v1/accounts/:account/posts');
    const s = scopeOf(c, c.req.param('account'));
    const body = await readJson(c);
    if (!body) return c.json(errorBody('validation', 'Body must be a JSON object.'), 400);
    const input = parsePostInput(c, body);
    if (tooLong(input)) return c.json(errorBody('validation', `Text is longer than ${SANDBOX_TEXT_MAX} characters.`, { field: 'text' }), 400);
    if (input.kind !== 'root' && !input.parentId) return c.json(errorBody('validation', 'Replies need a parent post.', { field: 'parentId' }), 400);
    if (input.parentId && !(await store.postById(s, input.parentId))) {
      return c.json(errorBody('validation', 'The parent post does not exist.', { field: 'parentId' }), 400);
    }
    const publishAt = asString(body.publishAt);
    if (publishAt !== null && !(Date.parse(publishAt) > now().getTime())) return c.json(errorBody('validation', 'publishAt must be in the future.', { field: 'publishAt' }), 400);
    const idemKey = c.req.header('idempotency-key');
    const rkey = asString(body.rkey);
    const key: SandboxKey | null = idemKey ? { kind: 'idempotency', value: idemKey } : rkey ? { kind: 'record', value: rkey } : null;
    if ((key?.value.length ?? 0) > KEY_MAX || input.partKey.length > KEY_MAX || (input.postKey?.length ?? 0) > KEY_MAX) return c.json(errorBody('validation', 'A key is too long.'), 400);
    const requests = await store.countRequest(s, input.partKey, input.postKey);

    if (key) {
      const post = await store.postByKey(s, key);
      // record_key: the record id was chosen by the client; a second create conflicts, for good.
      // native_key: a replay inside the retention window returns the original result, no fault.
      if (post && (key.kind === 'record' || now().getTime() - Date.parse(post.createdAt) <= keyRetentionMs)) {
        const r = already(key, post);
        if (key.kind === 'idempotency') c.header('idempotent-replay', 'true');
        return c.json(r.body, r.status);
      }
      if (post) await store.forgetKey(s, key);
    }
    return withFault(c, s, input.partKey, requests, async ({ delayVisible, lookAgain }) => {
      const at = now();
      const r = await store.createPost(s, { ...input, key, at, visibleAt: visibleAt(at, delayVisible), publishAt: publishAt === null ? null : new Date(publishAt), lookAgain });
      return r.created ? { status: 201, body: postBody(r.post) } : already(key, r.post);
    });
  });

  // ---- containers (prepare, then publish once)
  app.post('/v1/accounts/:account/containers', async (c) => {
    hit('POST /v1/accounts/:account/containers');
    const body = await readJson(c);
    if (!body) return c.json(errorBody('validation', 'Body must be a JSON object.'), 400);
    const input = parsePostInput(c, body);
    if (tooLong(input)) return c.json(errorBody('validation', `Text is longer than ${SANDBOX_TEXT_MAX} characters.`, { field: 'text' }), 400);
    const at = now();
    const k = await store.createContainer(scopeOf(c, c.req.param('account')), { ...input, at, expiresAt: new Date(at.getTime() + containerTtlMs) });
    return c.json({ id: k.id, status: 'FINISHED', expiresAt: k.expiresAt }, 201);
  });

  const containerStatus = (k: SandboxContainerRecord): 'FINISHED' | 'PUBLISHED' | 'EXPIRED' =>
    k.postId !== null ? 'PUBLISHED' : Date.parse(k.expiresAt) <= now().getTime() ? 'EXPIRED' : 'FINISHED';

  app.get('/v1/containers/:id', async (c) => {
    hit('GET /v1/containers/:id');
    const k = await store.containerById(scopeOf(c, null), c.req.param('id'));
    if (!k) return c.json(errorBody('not_found', 'No such container.'), 404);
    return c.json({ id: k.id, status: containerStatus(k), postId: k.postId, expiresAt: k.expiresAt });
  });

  app.post('/v1/containers/:id/publish', async (c) => {
    hit('POST /v1/containers/:id/publish');
    const k = await store.containerById(scopeOf(c, null), c.req.param('id'));
    if (!k) return c.json(errorBody('not_found', 'No such container.'), 404);
    const s = scopeOf(c, k.account);
    const published = (postId: string | null) => errorBody('already_published', 'This container was already published.', { postId });
    const requests = await store.countRequest(s, k.partKey, postKeyOf(c));
    const status = containerStatus(k);
    if (status === 'PUBLISHED') return c.json(published(k.postId), 409);
    if (status === 'EXPIRED') return c.json(errorBody('container_expired', 'The container expired.'), 410);
    return withFault(c, s, k.partKey, requests, async ({ delayVisible, lookAgain }) => {
      const at = now();
      const r = await store.publishContainer(s, k, { postKey: postKeyOf(c), at, visibleAt: visibleAt(at, delayVisible), lookAgain });
      return r.created ? { status: 201, body: postBody(r.post) } : { status: 409, body: published(r.post.id) };
    });
  });

  // ---- reads
  app.get('/v1/accounts/:account/records/:rkey', async (c) => {
    hit('GET /v1/accounts/:account/records/:rkey');
    const post = await store.postByKey(scopeOf(c, c.req.param('account')), { kind: 'record', value: c.req.param('rkey') });
    if (!post || post.removed) return c.json(errorBody('not_found', 'No such record.'), 404);
    return c.json(postBody(post));
  });

  app.get('/v1/accounts/:account/posts', async (c) => {
    hit('GET /v1/accounts/:account/posts');
    const sinceRaw = c.req.query('since');
    const since = sinceRaw ? Date.parse(sinceRaw) : 0;
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') ?? '50') || 50));
    const posts = Number.isNaN(since) ? [] : await store.recentPosts(scopeOf(c, c.req.param('account')), { since: new Date(since), now: now(), limit });
    const items = posts.map((p) => ({ id: p.id, text: p.text, kind: p.kind, parentId: p.parentId, mediaCount: p.mediaCount, createdAt: p.createdAt, permalink: p.permalink, fingerprint: p.fingerprint }));
    return c.json({ items });
  });

  app.get('/v1/posts/:id', async (c) => {
    hit('GET /v1/posts/:id');
    const post = await store.postById(scopeOf(c, null), c.req.param('id'));
    if (!post || post.removed) return c.json(errorBody('not_found', 'No such post.'), 404);
    const scheduled = post.publishAt !== null && Date.parse(post.publishAt) > now().getTime();
    return c.json({ ...postBody(post), status: scheduled ? 'scheduled' : 'live' });
  });

  // ---- take back a post (engine.md §13.3): a real platform deletes it, scheduled or not.
  app.delete('/v1/posts/:id', async (c) => {
    hit('DELETE /v1/posts/:id');
    const id = c.req.param('id');
    const fault = hooks.injectedDeleteFault?.(id);
    if (fault === 'forbidden') return c.json(errorBody('forbidden', 'This post cannot be deleted.'), 403);
    if (fault === 'error_before') return c.json(errorBody('server_error', 'Something went wrong.'), 500);
    if (!(await store.removePost(scopeOf(c, null), id, now()))) return c.json(errorBody('not_found', 'No such post.'), 404);
    if (fault === 'error_after') return c.json(errorBody('server_error', 'Something went wrong.'), 500);
    return c.body(null, 204);
  });

  app.get('/v1/accounts/:account/quota', async (c) => {
    hit('GET /v1/accounts/:account/quota');
    const t = now();
    const dayStart = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
    const used = await store.countPostsSince(scopeOf(c, c.req.param('account')), new Date(dayStart));
    return c.json({ used, total: dailyQuota, resetAt: new Date(dayStart + 86_400_000).toISOString() });
  });

  app.all('*', (c) =>
    c.body(JSON.stringify({ type: 'about:blank', title: 'Not found', status: 404, detail: 'No such Sandbox endpoint.' }), 404, { 'content-type': PROBLEM_CONTENT_TYPE }),
  );

  return app;
}

// ------------------------------------------------------------------ the copy in memory (tests)

export interface SandboxCounters {
  requestsByEndpoint: Record<string, number>;
  requestsByPartKey: Record<string, number>;
  postsByPartKey: Record<string, number>;
  duplicatePartKeys: number;
}

/** The platform with its posts in memory: a library for tests. */
export interface SandboxPlatform extends Sandbox {
  readonly accessKey: string;
  posts(filter?: { accounts?: readonly string[]; includeRemoved?: boolean }): SandboxPostRecord[];
  counters(): SandboxCounters;
  /** Queue a fault for the next commit-like request of a part key (or of an account). */
  injectFault(target: { partKey?: string; account?: string }, fault: SandboxFault, times?: number): void;
  /** Simulates the platform removing a post (verify then reports it missing). */
  removePost(id: string): boolean;
  /**
   * Queue a fault for the next DELETE of a post (taking back a scheduled post, engine.md §13.3):
   * `forbidden` answers 403 and keeps the post; `error_before` answers 500 and keeps it;
   * `error_after` deletes it, then answers 500.
   */
  injectDeleteFault(postId: string, fault: SandboxDeleteFault, times?: number): void;
  reset(): void;
  close(): void;
}

interface State {
  nextId: number;
  posts: SandboxPostRecord[];
  containers: Map<string, SandboxContainerRecord>;
  /** `<account>/<kind>:<key>` -> the post made with it. */
  keys: Map<string, string>;
  requestsByEndpoint: Map<string, number>;
  requestsByPartKey: Map<string, number>;
  checksByPartKey: Map<string, number>;
  waitsByPartKey: Map<string, number>;
  postsByPartKey: Map<string, number>;
  faultCursor: Map<string, number>;
}

function emptyState(): State {
  return {
    nextId: 1,
    posts: [],
    containers: new Map(),
    keys: new Map(),
    requestsByEndpoint: new Map(),
    requestsByPartKey: new Map(),
    checksByPartKey: new Map(),
    waitsByPartKey: new Map(),
    postsByPartKey: new Map(),
    faultCursor: new Map(),
  };
}

export function createSandboxPlatform(opts: SandboxPlatformOptions = {}): SandboxPlatform {
  let state = emptyState();
  const injected = new Map<string, SandboxFault[]>();
  const deleteFaults = new Map<string, SandboxDeleteFault[]>();

  const count = (map: Map<string, number>, key: string): number => {
    const n = (map.get(key) ?? 0) + 1;
    map.set(key, n);
    return n;
  };
  const newId = (prefix: string) => `${prefix}_${(state.nextId++).toString(36).padStart(6, '0')}`;
  const keyName = (s: SandboxScope, key: SandboxKey) => `${s.account}/${key.kind}:${key.value}`;
  const findPost = (id: string | undefined): SandboxPostRecord | null => (id === undefined ? null : (state.posts.find((p) => p.id === id) ?? null));

  /** Synchronous, so nothing can happen between looking at the key and making the post. */
  const make = (account: string, input: SandboxPostInput, at: Date, visibleAt: Date, publishAt: Date | null): SandboxPostRecord => {
    const id = newId('sp');
    const post: SandboxPostRecord = {
      id,
      account,
      partKey: input.partKey,
      postKey: input.postKey,
      kind: input.kind,
      parentId: input.parentId,
      text: input.text,
      mediaCount: input.mediaCount,
      permalink: sandboxPermalink(id),
      createdAt: at.toISOString(),
      visibleAt: visibleAt.toISOString(),
      publishAt: publishAt?.toISOString() ?? null,
      fingerprint: sandboxFingerprint(input.text, input.mediaCount, input.parentId),
      removed: false,
    };
    state.posts.push(post);
    count(state.postsByPartKey, input.partKey);
    return post;
  };
  const remove = (id: string): boolean => {
    const p = findPost(id);
    if (!p || p.removed) return false;
    p.removed = true;
    return true;
  };

  const store: SandboxStore = {
    async countRequest(_s, partKey) {
      return count(state.requestsByPartKey, partKey);
    },
    async countCheck(_s, partKey) {
      count(state.checksByPartKey, partKey);
    },
    async countWait(_s, partKey) {
      count(state.waitsByPartKey, partKey);
    },
    async takeFault(_s, _partKey, postKey, available) {
      const i = state.faultCursor.get(postKey) ?? 0;
      if (i >= available) return null;
      state.faultCursor.set(postKey, i + 1);
      return i;
    },
    async postByKey(s, key) {
      return findPost(state.keys.get(keyName(s, key)));
    },
    async forgetKey(s, key) {
      state.keys.delete(keyName(s, key));
    },
    async createPost(s, input) {
      const holder = input.key && input.lookAgain ? findPost(state.keys.get(keyName(s, input.key))) : null;
      if (holder) return { post: holder, created: false };
      const post = make(s.account ?? '', input, input.at, input.visibleAt, input.publishAt);
      if (input.key) state.keys.set(keyName(s, input.key), post.id);
      return { post, created: true };
    },
    async postById(s, id) {
      const p = findPost(id);
      return p && (s.account === null || p.account === s.account) ? p : null;
    },
    async removePost(_s, id) {
      return remove(id);
    },
    async recentPosts(s, q) {
      return state.posts
        .filter((p) => p.account === s.account && !p.removed && Date.parse(p.visibleAt) <= q.now.getTime() && Date.parse(p.createdAt) >= q.since.getTime())
        .slice(-q.limit)
        .reverse();
    },
    async countPostsSince(s, since) {
      return state.posts.filter((p) => p.account === s.account && Date.parse(p.createdAt) >= since.getTime()).length;
    },
    async createContainer(s, input) {
      const { at: _at, expiresAt, ...post } = input;
      const k: SandboxContainerRecord = { ...post, id: newId('sc'), account: s.account ?? '', expiresAt: expiresAt.toISOString(), postId: null };
      state.containers.set(k.id, k);
      return { ...k };
    },
    async containerById(_s, id) {
      const k = state.containers.get(id);
      return k ? { ...k } : null;
    },
    async publishContainer(_s, container, input) {
      const k = state.containers.get(container.id) ?? container;
      const holder = input.lookAgain ? findPost(k.postId ?? undefined) : null;
      if (holder) return { post: holder, created: false };
      const post = make(k.account, { ...k, postKey: input.postKey }, input.at, input.visibleAt, null);
      k.postId = post.id;
      return { post, created: true };
    },
    async feed(q) {
      const channelOf = new Map(q.channels.map((ch) => [ch.account, ch.id]));
      return state.posts
        .filter((p) => !p.removed && channelOf.has(p.account))
        .reverse()
        .slice(0, q.limit)
        .map(({ id, account, partKey, kind, parentId, text, mediaCount, permalink, createdAt, visibleAt }) => ({
          ...{ id, partKey, kind, parentId, text, mediaCount, permalink, createdAt, visibleAt },
          channelId: channelOf.get(account) ?? '',
          requests: state.requestsByPartKey.get(partKey) ?? 0,
          checks: state.checksByPartKey.get(partKey) ?? 0,
          waits: state.waitsByPartKey.get(partKey) ?? 0,
          postsForPart: state.postsByPartKey.get(partKey) ?? 0,
        }));
    },
  };

  const shift = <T>(queues: Map<string, T[]>, key: string): T | undefined => {
    const q = queues.get(key);
    const next = q?.shift();
    if (q && !q.length) queues.delete(key);
    return next;
  };
  const queue = <T>(queues: Map<string, T[]>, key: string, fault: T, times: number): void => {
    queues.set(key, [...(queues.get(key) ?? []), ...Array.from({ length: times }, () => fault)]);
  };

  const app = sandboxApp(store, {
    ...opts,
    hooks: {
      hit: (endpoint) => void count(state.requestsByEndpoint, endpoint),
      injectedFault: (partKey, account) => shift(injected, `part:${partKey}`) ?? shift(injected, `account:${account}`),
      injectedDeleteFault: (postId) => shift(deleteFaults, postId),
    },
  });

  return {
    app,
    feed: (q) => store.feed(q),
    accessKey: randomBytes(32).toString('base64url'),
    posts(filter = {}) {
      return state.posts.filter((p) => (filter.includeRemoved || !p.removed) && (!filter.accounts || filter.accounts.includes(p.account))).map((p) => ({ ...p }));
    },
    counters() {
      return {
        requestsByEndpoint: Object.fromEntries(state.requestsByEndpoint),
        requestsByPartKey: Object.fromEntries(state.requestsByPartKey),
        postsByPartKey: Object.fromEntries(state.postsByPartKey),
        duplicatePartKeys: [...state.postsByPartKey.values()].filter((n) => n > 1).length,
      };
    },
    injectFault(target, fault, times = 1) {
      const key = target.partKey ? `part:${target.partKey}` : target.account ? `account:${target.account}` : null;
      if (!key) throw new Error('injectFault needs a partKey or an account');
      queue(injected, key, fault, times);
    },
    injectDeleteFault(postId, fault, times = 1) {
      queue(deleteFaults, postId, fault, times);
    },
    removePost: remove,
    reset() {
      state = emptyState();
      injected.clear();
      deleteFaults.clear();
    },
    close() {
      // Nothing to let go of: the posts are in memory.
    },
  };
}

// ------------------------------------------------------------------ answering inside the program

/**
 * An in-process `fetch` for the shared HttpClient: requests to `…/sandbox-platform/…` (any host) go
 * straight to the platform app; the abort signal is honoured (a hang past the deadline rejects).
 * `onRequest` may throw to simulate network faults (tests).
 */
export function sandboxFetch(
  platform: Pick<Sandbox, 'app'>,
  opts: { onRequest?: (url: URL, init: { method: string }) => void | Promise<void>; afterResponse?: (url: URL, res: Response) => void | Promise<void> } = {},
): (url: string, init: { method: string; headers: Record<string, string>; body?: unknown; signal: AbortSignal }) => Promise<Response> {
  return async (url, init) => {
    const u = new URL(url);
    const mount = SANDBOX_PLATFORM_MOUNT;
    const path = u.pathname.startsWith(mount) ? u.pathname.slice(mount.length) || '/' : u.pathname;
    await opts.onRequest?.(u, { method: init.method });
    if (init.signal.aborted) throw init.signal.reason instanceof Error ? init.signal.reason : new Error('aborted');
    const req = new Request(`http://sandbox.local${path}${u.search}`, {
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined && init.body !== null && init.method !== 'GET' && init.method !== 'HEAD' ? { body: init.body as NonNullable<RequestInit["body"]> } : {}),
      signal: init.signal,
    });
    const work = Promise.resolve(platform.app.fetch(req));
    const res = await new Promise<Response>((resolve, reject) => {
      const onAbort = () => reject(init.signal.reason instanceof Error ? init.signal.reason : new Error('aborted'));
      init.signal.addEventListener('abort', onAbort, { once: true });
      work.then(
        (r) => {
          init.signal.removeEventListener('abort', onAbort);
          resolve(r);
        },
        (e: unknown) => {
          init.signal.removeEventListener('abort', onAbort);
          reject(e instanceof Error ? e : new Error(String(e)));
        },
      );
    });
    await opts.afterResponse?.(u, res);
    return res;
  };
}

/** The Sandbox's address for the HTTP client's `local`: this program's own copy answers it. */
export function sandboxAddress(platform: Pick<Sandbox, 'app'>): { origin: string; fetch: ReturnType<typeof sandboxFetch> } {
  return { origin: SANDBOX_ORIGIN, fetch: sandboxFetch(platform) };
}
