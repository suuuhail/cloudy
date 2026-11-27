/**
 * The Sandbox fake platform (connectors.md §7): an in-process Hono app mounted at
 * `/sandbox-platform/*` on the main port when ENABLE_SANDBOX=true, and a library for tests
 * (`createSandboxPlatform()` + `sandboxFetch()` for an in-process HttpClient).
 *
 * - Posts live in memory and are persisted to DATA_DIR/sandbox.json in dev (debounced writes).
 * - Every idempotency strategy is supported, chosen per request by the connector:
 *     native_key  `Idempotency-Key` header: a replay returns the original 201 (kept 24 h)
 *     record_key  client-chosen `rkey`: a second create answers 409 record_exists with the post
 *     container   create a container (prepare), publish it once (a second publish -> 409)
 *     lookup      `GET /v1/accounts/:a/posts?since=` lists visible posts (read-after-write delay)
 *     none        plain create, nothing to read back
 * - Fault injection: a behaviour profile per channel (`x-sandbox-profile`, seeded randomness), a
 *   per-post list (`x-sandbox-faults`, consumed in order per `x-sandbox-post-key`), or per test
 *   (`injectFault`). Faults apply to "commit-like" requests (create post, publish container).
 * - Counters: requests per endpoint, commit-like requests and posts per part key (the chaos
 *   suite's "at most one post per part" oracle).
 *
 * Clean room: this is our own fake API, not a model of any real platform's endpoints.
 */
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { PROBLEM_CONTENT_TYPE, SANDBOX_FAULTS, SANDBOX_PROFILES, type SandboxFault, type SandboxProfile } from '@cloudclipp/shared';

export interface SandboxPlatformOptions {
  /** Where dev persists posts (DATA_DIR/sandbox.json); omit for memory only (tests). */
  persistPath?: string;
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

export interface SandboxPostRecord {
  id: string;
  account: string;
  partKey: string;
  postKey: string | null;
  kind: SandboxPostKind;
  parentId: string | null;
  text: string;
  mediaCount: number;
  permalink: string;
  createdAt: string;
  visibleAt: string;
  publishAt: string | null;
  rkey: string | null;
  containerId: string | null;
  fingerprint: string;
  removed: boolean;
}

interface ContainerRecord {
  id: string;
  account: string;
  partKey: string;
  kind: SandboxPostKind;
  parentId: string | null;
  text: string;
  mediaCount: number;
  status: 'FINISHED' | 'PUBLISHED' | 'EXPIRED' | 'ERROR';
  createdAt: string;
  expiresAt: string;
  postId: string | null;
  error: string | null;
}

interface KeyRecord {
  status: number;
  body: Record<string, unknown>;
  at: string;
}

interface State {
  nextId: number;
  posts: SandboxPostRecord[];
  containers: Record<string, ContainerRecord>;
  keys: Record<string, KeyRecord>;
  records: Record<string, string>;
  requestsByEndpoint: Record<string, number>;
  requestsByPartKey: Record<string, number>;
  postsByPartKey: Record<string, number>;
  faultCursor: Record<string, number>;
}

export interface SandboxCounters {
  requestsByEndpoint: Record<string, number>;
  requestsByPartKey: Record<string, number>;
  postsByPartKey: Record<string, number>;
  duplicatePartKeys: number;
}

export type SandboxDeleteFault = 'forbidden' | 'error_before' | 'error_after';

export interface SandboxPlatform {
  /** Mount with `app.route('/sandbox-platform', platform.app)`. */
  app: Hono;
  /**
   * Per-instance access key. The main app's /sandbox-platform mount refuses requests without it, and
   * only the Sandbox connector sends it (sandbox/api.ts), so other sites cannot forge or read posts.
   */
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
  /** Writes the persistence file now (dev). */
  flush(): void;
  reset(): void;
  close(): void;
}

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

const FAULT_SET = new Set<string>(SANDBOX_FAULTS);
const PROFILE_SET = new Set<string>(SANDBOX_PROFILES);
const PERMALINK_BASE = 'https://sandbox.invalid/p/';
/** A channel token the fake platform treats as revoked (auth-failure tests). */
export const REVOKED_TOKEN = 'revoked-token';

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

function emptyState(): State {
  return { nextId: 1, posts: [], containers: {}, keys: {}, records: {}, requestsByEndpoint: {}, requestsByPartKey: {}, postsByPartKey: {}, faultCursor: {} };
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

export function createSandboxPlatform(opts: SandboxPlatformOptions = {}): SandboxPlatform {
  const now = opts.now ?? (() => new Date());
  const rng = mulberry32(opts.seed ?? Math.floor(Math.random() * 2 ** 31));
  const slowMs = opts.slowMs ?? 1500;
  const hangMs = opts.hangMs ?? 45_000;
  const rawDelayMs = opts.readAfterWriteDelayMs ?? 30_000;
  const retryAfter = opts.retryAfterSeconds ?? 30;
  const keyRetentionMs = opts.keyRetentionMs ?? 24 * 3600_000;
  const containerTtlMs = opts.containerTtlMs ?? 24 * 3600_000;
  const dailyQuota = opts.dailyQuota ?? 1000;
  const rates: Record<SandboxProfile, Partial<Record<SandboxFault, number>>> = { ...DEFAULT_RATES };
  for (const p of SANDBOX_PROFILES) if (opts.profileRates?.[p]) rates[p] = { ...rates[p], ...opts.profileRates[p] };

  let state = emptyState();
  const injected = new Map<string, SandboxFault[]>();
  const deleteFaults = new Map<string, SandboxDeleteFault[]>();

  if (opts.persistPath) {
    try {
      const raw = JSON.parse(readFileSync(opts.persistPath, 'utf8')) as Partial<State>;
      state = { ...emptyState(), ...raw };
    } catch {
      state = emptyState();
    }
  }

  let saveTimer: NodeJS.Timeout | undefined;
  const persistNow = () => {
    if (!opts.persistPath) return;
    try {
      mkdirSync(dirname(opts.persistPath), { recursive: true });
      const tmp = `${opts.persistPath}.tmp`;
      writeFileSync(tmp, JSON.stringify(state));
      renameSync(tmp, opts.persistPath);
    } catch {
      // Dev convenience only; the feed survives in memory.
    }
  };
  const persist = () => {
    if (!opts.persistPath || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = undefined;
      persistNow();
    }, 250);
    saveTimer.unref();
  };

  const count = (map: Record<string, number>, key: string) => {
    map[key] = (map[key] ?? 0) + 1;
  };
  const newId = (prefix: string) => `${prefix}_${(state.nextId++).toString(36).padStart(6, '0')}`;

  /** The fault for this commit-like request: injected, then per-post list, then profile dice. */
  const pickFault = (c: Context, account: string, partKey: string): SandboxFault | null => {
    for (const key of [`part:${partKey}`, `account:${account}`]) {
      const q = injected.get(key);
      if (q && q.length) {
        const f = q.shift() as SandboxFault;
        if (!q.length) injected.delete(key);
        return f;
      }
    }
    const listHeader = c.req.header('x-sandbox-faults');
    const postKey = c.req.header('x-sandbox-post-key') ?? partKey;
    if (listHeader) {
      const list = listHeader.split(',').map((s) => s.trim()).filter((s) => FAULT_SET.has(s)) as SandboxFault[];
      const i = state.faultCursor[postKey] ?? 0;
      if (i < list.length) {
        state.faultCursor[postKey] = i + 1;
        return list[i] ?? null;
      }
    }
    const profileHeader = c.req.header('x-sandbox-profile') ?? 'reliable';
    const profile = (PROFILE_SET.has(profileHeader) ? profileHeader : 'reliable') as SandboxProfile;
    const table = rates[profile];
    const roll = rng();
    let acc = 0;
    for (const f of SANDBOX_FAULTS) {
      acc += table[f] ?? 0;
      if (roll < acc) return f;
    }
    return null;
  };

  const errorBody = (code: string, message: string, extra: Record<string, unknown> = {}) => ({ error: { code, message, ...extra } });

  const createPost = (input: { account: string; partKey: string; postKey: string | null; kind: SandboxPostKind; parentId: string | null; text: string; mediaCount: number; rkey: string | null; containerId: string | null; publishAt: string | null; delayVisible: boolean }): SandboxPostRecord => {
    const t = now();
    const id = newId('sp');
    const post: SandboxPostRecord = {
      id,
      account: input.account,
      partKey: input.partKey,
      postKey: input.postKey,
      kind: input.kind,
      parentId: input.parentId,
      text: input.text,
      mediaCount: input.mediaCount,
      permalink: `${PERMALINK_BASE}${id}`,
      createdAt: t.toISOString(),
      visibleAt: new Date(t.getTime() + (input.delayVisible ? rawDelayMs : 0)).toISOString(),
      publishAt: input.publishAt,
      rkey: input.rkey,
      containerId: input.containerId,
      fingerprint: sandboxFingerprint(input.text, input.mediaCount, input.parentId),
      removed: false,
    };
    state.posts.push(post);
    count(state.postsByPartKey, input.partKey);
    if (input.rkey) state.records[`${input.account}/${input.rkey}`] = id;
    persist();
    return post;
  };

  const postBody = (p: SandboxPostRecord) => ({ id: p.id, permalink: p.permalink, createdAt: p.createdAt, publishAt: p.publishAt });

  /**
   * Runs a commit-like request with its fault. `create` makes the post (or returns an early
   * response). Faults: reject_* / rate_limit / 5xx-before answer without creating; 5xx-after and
   * hang create first; slow delays; read_after_write_delay hides the post from lookups for a while.
   */
  const withFault = async (c: Context, account: string, partKey: string, create: (delayVisible: boolean) => { status: number; body: Record<string, unknown> }): Promise<Response> => {
    // A revoked token (tests: "Bearer revoked-token") is refused before anything else.
    if (c.req.header('authorization') === `Bearer ${REVOKED_TOKEN}`) return c.json(errorBody('invalid_token', 'The access token was revoked.'), 401);
    const fault = pickFault(c, account, partKey);
    const signal = c.req.raw.signal;
    switch (fault) {
      case 'reject_validation':
        return c.json(errorBody('validation', 'The text is not allowed here (sandbox fault).', { field: 'text' }), 400);
      case 'reject_policy':
        return c.json(errorBody('policy', 'This looks like duplicate content (sandbox fault).'), 403);
      case 'rate_limit':
        c.header('retry-after', String(retryAfter));
        return c.json(errorBody('rate_limited', 'Too many requests (sandbox fault).'), 429);
      case 'server_error_before_create':
        return c.json(errorBody('unavailable', 'The sandbox is temporarily unavailable.'), 503);
      case 'server_error_after_create': {
        create(false);
        return c.json(errorBody('internal', 'Something went wrong after saving (sandbox fault).'), 500);
      }
      case 'commit_then_hang': {
        const r = create(false);
        await sleep(hangMs, signal);
        return c.json(r.body, r.status as 201);
      }
      case 'slow': {
        await sleep(slowMs, signal);
        const r = create(false);
        return c.json(r.body, r.status as 201);
      }
      case 'read_after_write_delay': {
        const r = create(true);
        return c.json(r.body, r.status as 201);
      }
      default: {
        const r = create(false);
        return c.json(r.body, r.status as 201);
      }
    }
  };

  const app = new Hono();

  const hit = (label: string) => count(state.requestsByEndpoint, label);

  const readJson = async (c: Context): Promise<Record<string, unknown> | null> => {
    try {
      const v = (await c.req.json()) as unknown;
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };

  const parsePostInput = (body: Record<string, unknown>) => {
    const kindRaw = asString(body.kind) ?? 'root';
    const kind: SandboxPostKind = kindRaw === 'reply' || kindRaw === 'comment' ? kindRaw : 'root';
    const mediaCount = typeof body.mediaCount === 'number' && body.mediaCount >= 0 ? Math.floor(body.mediaCount) : 0;
    return { kind, mediaCount, text: asString(body.text) ?? '', parentId: asString(body.parentId), partKey: asString(body.partKey) ?? 'unknown' };
  };

  // ---- create a post (native_key / record_key / lookup / none; publishAt = native scheduling)
  app.post('/v1/accounts/:account/posts', async (c) => {
    hit('POST /v1/accounts/:account/posts');
    const account = c.req.param('account');
    const body = await readJson(c);
    if (!body) return c.json(errorBody('validation', 'Body must be a JSON object.'), 400);
    const input = parsePostInput(body);
    if ([...input.text].length > 500) return c.json(errorBody('validation', 'Text is longer than 500 characters.', { field: 'text' }), 400);
    if (input.kind !== 'root' && !input.parentId) return c.json(errorBody('validation', 'Replies need a parent post.', { field: 'parentId' }), 400);
    if (input.parentId && !state.posts.some((p) => p.id === input.parentId && p.account === account)) {
      return c.json(errorBody('validation', 'The parent post does not exist.', { field: 'parentId' }), 400);
    }
    const publishAt = asString(body.publishAt);
    if (publishAt !== null && !(Date.parse(publishAt) > now().getTime())) return c.json(errorBody('validation', 'publishAt must be in the future.', { field: 'publishAt' }), 400);
    const rkey = asString(body.rkey);
    const idemKey = c.req.header('idempotency-key') ?? null;
    count(state.requestsByPartKey, input.partKey);

    // native_key: a replay inside the retention window returns the original result, no fault.
    if (idemKey) {
      const stored = state.keys[`${account}/${idemKey}`];
      if (stored && now().getTime() - Date.parse(stored.at) <= keyRetentionMs) {
        c.header('idempotent-replay', 'true');
        return c.json(stored.body, stored.status as 201);
      }
    }
    // record_key: the record id was chosen by the client; a second create conflicts.
    if (rkey) {
      const existing = state.records[`${account}/${rkey}`];
      const post = existing ? state.posts.find((p) => p.id === existing) : undefined;
      if (post) return c.json(errorBody('record_exists', 'A record with this key already exists.', { id: post.id, permalink: post.permalink }), 409);
    }
    return withFault(c, account, input.partKey, (delayVisible) => {
      const post = createPost({ account, partKey: input.partKey, postKey: c.req.header('x-sandbox-post-key') ?? null, kind: input.kind, parentId: input.parentId, text: input.text, mediaCount: input.mediaCount, rkey, containerId: null, publishAt, delayVisible });
      const res = { status: 201, body: postBody(post) };
      if (idemKey) state.keys[`${account}/${idemKey}`] = { status: 201, body: res.body, at: now().toISOString() };
      return res;
    });
  });

  // ---- containers (prepare, then publish once)
  app.post('/v1/accounts/:account/containers', async (c) => {
    hit('POST /v1/accounts/:account/containers');
    const account = c.req.param('account');
    const body = await readJson(c);
    if (!body) return c.json(errorBody('validation', 'Body must be a JSON object.'), 400);
    const input = parsePostInput(body);
    if ([...input.text].length > 500) return c.json(errorBody('validation', 'Text is longer than 500 characters.', { field: 'text' }), 400);
    const t = now();
    const id = newId('sc');
    state.containers[id] = {
      id,
      account,
      partKey: input.partKey,
      kind: input.kind,
      parentId: input.parentId,
      text: input.text,
      mediaCount: input.mediaCount,
      status: 'FINISHED',
      createdAt: t.toISOString(),
      expiresAt: new Date(t.getTime() + containerTtlMs).toISOString(),
      postId: null,
      error: null,
    };
    persist();
    return c.json({ id, status: 'FINISHED', expiresAt: state.containers[id]?.expiresAt ?? null }, 201);
  });

  /** A container by id, as its own key only (never `__proto__` or another inherited name). */
  const ownContainer = (id: string): ContainerRecord | undefined => (Object.hasOwn(state.containers, id) ? state.containers[id] : undefined);

  const containerView = (k: ContainerRecord) => {
    if (k.status === 'FINISHED' && Date.parse(k.expiresAt) <= now().getTime()) k.status = 'EXPIRED';
    return { id: k.id, status: k.status, postId: k.postId, expiresAt: k.expiresAt, ...(k.error ? { error: k.error } : {}) };
  };

  app.get('/v1/containers/:id', (c) => {
    hit('GET /v1/containers/:id');
    const k = ownContainer(c.req.param('id'));
    if (!k) return c.json(errorBody('not_found', 'No such container.'), 404);
    return c.json(containerView(k));
  });

  app.post('/v1/containers/:id/publish', async (c) => {
    hit('POST /v1/containers/:id/publish');
    const k = ownContainer(c.req.param('id'));
    if (!k) return c.json(errorBody('not_found', 'No such container.'), 404);
    count(state.requestsByPartKey, k.partKey);
    const view = containerView(k);
    if (view.status === 'PUBLISHED') return c.json(errorBody('already_published', 'This container was already published.', { postId: k.postId }), 409);
    if (view.status === 'EXPIRED') return c.json(errorBody('container_expired', 'The container expired.'), 410);
    if (view.status === 'ERROR') return c.json(errorBody('media', k.error ?? 'The container failed.'), 400);
    return withFault(c, k.account, k.partKey, (delayVisible) => {
      const post = createPost({ account: k.account, partKey: k.partKey, postKey: c.req.header('x-sandbox-post-key') ?? null, kind: k.kind, parentId: k.parentId, text: k.text, mediaCount: k.mediaCount, rkey: null, containerId: k.id, publishAt: null, delayVisible });
      k.status = 'PUBLISHED';
      k.postId = post.id;
      return { status: 201, body: postBody(post) };
    });
  });

  // ---- reads
  app.get('/v1/accounts/:account/records/:rkey', (c) => {
    hit('GET /v1/accounts/:account/records/:rkey');
    const id = state.records[`${c.req.param('account')}/${c.req.param('rkey')}`];
    const post = id ? state.posts.find((p) => p.id === id && !p.removed) : undefined;
    if (!post) return c.json(errorBody('not_found', 'No such record.'), 404);
    return c.json(postBody(post));
  });

  app.get('/v1/accounts/:account/posts', (c) => {
    hit('GET /v1/accounts/:account/posts');
    const account = c.req.param('account');
    const sinceRaw = c.req.query('since');
    const since = sinceRaw ? Date.parse(sinceRaw) : 0;
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') ?? '50') || 50));
    const t = now().getTime();
    const items = state.posts
      .filter((p) => p.account === account && !p.removed && Date.parse(p.visibleAt) <= t && Date.parse(p.createdAt) >= since)
      .slice(-limit)
      .reverse()
      .map((p) => ({ id: p.id, text: p.text, kind: p.kind, parentId: p.parentId, mediaCount: p.mediaCount, createdAt: p.createdAt, permalink: p.permalink, fingerprint: p.fingerprint }));
    return c.json({ items });
  });

  app.get('/v1/posts/:id', (c) => {
    hit('GET /v1/posts/:id');
    const post = state.posts.find((p) => p.id === c.req.param('id'));
    if (!post || post.removed) return c.json(errorBody('not_found', 'No such post.'), 404);
    const scheduled = post.publishAt !== null && Date.parse(post.publishAt) > now().getTime();
    return c.json({ ...postBody(post), status: scheduled ? 'scheduled' : 'live' });
  });

  // ---- take back a post (engine.md §13.3): a real platform deletes it, scheduled or not.
  app.delete('/v1/posts/:id', (c) => {
    hit('DELETE /v1/posts/:id');
    const id = c.req.param('id');
    const q = deleteFaults.get(id);
    const fault = q?.shift();
    if (q && !q.length) deleteFaults.delete(id);
    if (fault === 'forbidden') return c.json(errorBody('forbidden', 'This post cannot be deleted.'), 403);
    if (fault === 'error_before') return c.json(errorBody('server_error', 'Something went wrong.'), 500);
    const post = state.posts.find((p) => p.id === id);
    if (!post || post.removed) return c.json(errorBody('not_found', 'No such post.'), 404);
    post.removed = true;
    persist();
    if (fault === 'error_after') return c.json(errorBody('server_error', 'Something went wrong.'), 500);
    return c.body(null, 204);
  });

  app.get('/v1/accounts/:account/quota', (c) => {
    hit('GET /v1/accounts/:account/quota');
    const account = c.req.param('account');
    const t = now();
    const dayStart = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
    const used = state.posts.filter((p) => p.account === account && Date.parse(p.createdAt) >= dayStart).length;
    return c.json({ used, total: dailyQuota, resetAt: new Date(dayStart + 86_400_000).toISOString() });
  });

  app.all('*', (c) =>
    c.body(JSON.stringify({ type: 'about:blank', title: 'Not found', status: 404, detail: 'No such Sandbox endpoint.' }), 404, { 'content-type': PROBLEM_CONTENT_TYPE }),
  );

  return {
    app,
    accessKey: randomBytes(32).toString('base64url'),
    posts(filter = {}) {
      return state.posts.filter((p) => (filter.includeRemoved || !p.removed) && (!filter.accounts || filter.accounts.includes(p.account))).map((p) => ({ ...p }));
    },
    counters() {
      return {
        requestsByEndpoint: { ...state.requestsByEndpoint },
        requestsByPartKey: { ...state.requestsByPartKey },
        postsByPartKey: { ...state.postsByPartKey },
        duplicatePartKeys: Object.values(state.postsByPartKey).filter((n) => n > 1).length,
      };
    },
    injectFault(target, fault, times = 1) {
      const key = target.partKey ? `part:${target.partKey}` : target.account ? `account:${target.account}` : null;
      if (!key) throw new Error('injectFault needs a partKey or an account');
      const q = injected.get(key) ?? [];
      for (let i = 0; i < times; i++) q.push(fault);
      injected.set(key, q);
    },
    injectDeleteFault(postId, fault, times = 1) {
      const q = deleteFaults.get(postId) ?? [];
      for (let i = 0; i < times; i++) q.push(fault);
      deleteFaults.set(postId, q);
    },
    removePost(id) {
      const p = state.posts.find((x) => x.id === id);
      if (!p || p.removed) return false;
      p.removed = true;
      persist();
      return true;
    },
    flush() {
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = undefined;
      persistNow();
    },
    reset() {
      state = emptyState();
      injected.clear();
      deleteFaults.clear();
      persist();
    },
    close() {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = undefined;
        persistNow();
      }
    },
  };
}

/**
 * An in-process `fetch` for the shared HttpClient: requests to `…/sandbox-platform/…` (any host) go
 * straight to the platform app; the abort signal is honoured (a hang past the deadline rejects).
 * `onRequest` may throw to simulate network faults (tests).
 */
export function sandboxFetch(
  platform: Pick<SandboxPlatform, 'app'>,
  opts: { onRequest?: (url: URL, init: { method: string }) => void | Promise<void>; afterResponse?: (url: URL, res: Response) => void | Promise<void> } = {},
): (url: string, init: { method: string; headers: Record<string, string>; body?: unknown; signal: AbortSignal }) => Promise<Response> {
  return async (url, init) => {
    const u = new URL(url);
    const mount = '/sandbox-platform';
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
