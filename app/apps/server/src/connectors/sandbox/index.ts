/**
 * Sandbox connector (connectors.md §3, §7; first-run.md §9). Talks to the in-process fake platform
 * through the shared HTTP client. The channel's settings choose the behaviour profile and the
 * idempotency strategy, so every reconcile strategy can be exercised:
 *
 *   native_key   create with `Idempotency-Key: cc:{part_id}`; reconcile resends with the same key
 *   record_key   create with rkey = r-{part_id} chosen before sending; reconcile reads it back
 *   container    prepare creates a container; commit publishes it once; reconcile reads it
 *   lookup       plain create; reconcile searches recent posts by fingerprint
 *   none         plain create; nothing to check (needs_review)
 *
 * Mapping order (engine.md §9): transport facts, HTTP status, structured code (errors.ts table).
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  countText,
  IDEMPOTENCY_STRATEGIES,
  SANDBOX_PROFILES,
  SANDBOX_PERMALINK,
  SANDBOX_TEXT_MAX,
  sandboxChannelSettingsSchema,
  type IdempotencyStrategy,
  type SandboxSettings,
  type ValidationResult,
} from '@cloudclipp/shared';
import { HttpTransportError, responseExcerpt, type HttpResponse } from '../http';
import {
  ConnectorError,
  outcomes,
  platformId,
  type ChannelRef,
  type Connector,
  type Ctx,
  type JsonObject,
  type Outcome,
  type PartInput,
  type PrepareOutcome,
  type PreparedRef,
  type ReconcileResult,
  type TakeBackResult,
} from '../sdk';
import * as api from './api';
import { errorCode, mapError } from './errors';
import { manifest } from './manifest';
import { sandboxFingerprint } from './platform';

/** Per-call deadline for Sandbox requests (the engine's ctx.signal bounds the whole operation). */
const CALL_DEADLINE_MS = 30_000;
const READ_DEADLINE_MS = 15_000;

const connectOptionsSchema = z.object({
  displayName: z.string().trim().min(1).max(60).optional(),
  profile: z.enum(SANDBOX_PROFILES).default('reliable'),
  idempotency: z.enum(IDEMPOTENCY_STRATEGIES).default('native_key'),
});

function channelSettings(channel: ChannelRef): { profile: string; idempotency: IdempotencyStrategy; scripted?: boolean | undefined } {
  const r = sandboxChannelSettingsSchema.safeParse(channel.settings);
  return r.success ? r.data : { profile: 'reliable', idempotency: 'native_key' };
}

/** The record key chosen before sending (record_key strategy). */
export function recordKeyFor(partId: string): string {
  return `r-${partId}`;
}

/** The part key the platform counts posts by (the idempotency key of the part). */
export function partKeyFor(partId: string): string {
  return `cc:${partId}`;
}

async function headersFor(ctx: Ctx, part: Pick<PartInput, 'deliveryId'> | null, settings: SandboxSettings | null): Promise<Record<string, string>> {
  const { profile, scripted } = channelSettings(ctx.channel);
  const h: Record<string, string> = {
    'x-sandbox-profile': profile,
    [api.SANDBOX_WORKSPACE_HEADER]: ctx.channel.workspaceId,
    [api.SANDBOX_CHANNEL_HEADER]: ctx.channel.id,
  };
  if (scripted) h['x-sandbox-scripted'] = '1';
  if (part) h['x-sandbox-post-key'] = part.deliveryId;
  if (settings?.faults?.length) h['x-sandbox-faults'] = settings.faults.join(',');
  // Channels without a credential have no token (the engine returns '').
  const token = await ctx.getAccessToken();
  if (token) h.authorization = `Bearer ${token}`;
  return h;
}

/** The headers of a request that asks what became of an earlier one: the platform counts these (the Sandbox feed shows them). */
async function checkHeadersFor(ctx: Ctx, part: Pick<PartInput, 'id' | 'deliveryId'>): Promise<Record<string, string>> {
  return { ...(await headersFor(ctx, part, null)), [api.SANDBOX_CHECK_HEADER]: partKeyFor(part.id) };
}

function call(ctx: Ctx, headers: Record<string, string>, deadlineMs = CALL_DEADLINE_MS): api.SandboxCall {
  return { http: ctx.http, baseUrl: ctx.config.sandboxBaseUrl, signal: ctx.signal, deadlineMs, headers };
}

function payload(part: PartInput, extra: Partial<api.PostPayload> = {}): api.PostPayload {
  return { text: part.text, kind: part.kind, parentId: part.parentPlatformId, mediaCount: part.media.length, partKey: partKeyFor(part.id), ...extra };
}

function body(res: HttpResponse): Record<string, unknown> {
  return res.json && typeof res.json === 'object' && !Array.isArray(res.json) ? (res.json as Record<string, unknown>) : {};
}

function errorDetail(res: HttpResponse): Record<string, unknown> {
  const e = body(res).error;
  return e && typeof e === 'object' ? (e as Record<string, unknown>) : {};
}

function retryAtFrom(ctx: Ctx, res: HttpResponse): Date | undefined {
  const raw = res.headers.get('retry-after');
  if (!raw) return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return new Date(ctx.now().getTime() + secs * 1000);
  const t = Date.parse(raw);
  return Number.isNaN(t) ? undefined : new Date(t);
}

/** Maps the answer to a commit-like request (engine.md §9). */
function commitOutcome(ctx: Ctx, res: HttpResponse): Outcome {
  const excerpt = responseExcerpt(res);
  if (res.ok) {
    const b = body(res);
    if (typeof b.id === 'string' && b.id !== '') return outcomes.accepted(b.id, typeof b.permalink === 'string' ? b.permalink : undefined);
    return outcomes.unknown('The Sandbox answered without a post id.', undefined, excerpt);
  }
  const code = errorCode(res);
  if (res.status === 409 && (code === 'record_exists' || code === 'already_published')) {
    // The post for this part already exists: the earlier request did go through.
    const d = errorDetail(res);
    const id = typeof d.id === 'string' ? d.id : typeof d.postId === 'string' ? d.postId : null;
    if (id) return outcomes.accepted(id, typeof d.permalink === 'string' ? d.permalink : `${SANDBOX_PERMALINK}${id}`);
    return outcomes.unknown('The Sandbox says the post exists but gave no id.', undefined, excerpt);
  }
  if (res.status >= 500) return outcomes.unknown(`The Sandbox answered ${res.status}; the post may have been created.`, undefined, excerpt);
  const row = mapError(res);
  const message = row.platformMessage ? `${row.userMessage} ${row.platformMessage}` : row.userMessage;
  const retryAt = row.kind === 'rate_limited' || row.kind === 'quota_exhausted' ? retryAtFrom(ctx, res) : undefined;
  return outcomes.rejected(row.kind, message, {
    platformCode: `${res.status}${errorCode(res) ? `/${errorCode(res)}` : ''}`,
    ...(retryAt ? { retryAt } : {}),
    ...(row.field ? { field: row.field } : {}),
    ...(row.rule ? { rule: row.rule } : {}),
    ...(excerpt ? { excerpt } : {}),
  });
}

function transportOutcome(err: HttpTransportError): Outcome {
  return err.sent === 'no' ? outcomes.notSent('transient', `Could not reach the Sandbox (${err.code ?? err.phase}).`) : outcomes.unknown(`No answer from the Sandbox (${err.code ?? err.phase}); the post may have been created.`);
}

async function sendCommit(ctx: Ctx, part: PartInput, settings: SandboxSettings, preparedRef: PreparedRef | null, idemKey: string, publishAt?: Date): Promise<Outcome> {
  const { idempotency } = channelSettings(ctx.channel);
  const headers = await headersFor(ctx, part, settings);
  const c = call(ctx, headers);
  const account = ctx.channel.externalId;
  try {
    let res: HttpResponse;
    if (publishAt) {
      res = await api.createPost(c, account, payload(part, { publishAt: publishAt.toISOString() }), idemKey);
    } else if (idempotency === 'native_key') {
      res = await api.createPost(c, account, payload(part), idemKey);
    } else if (idempotency === 'record_key') {
      res = await api.createPost(c, account, payload(part, { rkey: recordKeyFor(part.id) }));
    } else if (idempotency === 'container') {
      const containerId = typeof preparedRef?.containerId === 'string' ? preparedRef.containerId : null;
      if (!containerId) return outcomes.notSent('transient', 'The post was not prepared yet.');
      res = await api.publishContainer(c, containerId);
    } else {
      res = await api.createPost(c, account, payload(part));
    }
    return commitOutcome(ctx, res);
  } catch (err) {
    if (err instanceof HttpTransportError) return transportOutcome(err);
    throw err;
  }
}

function readFailure(res: HttpResponse, what: string): ConnectorError {
  const row = mapError(res);
  return new ConnectorError(res.status >= 500 ? 'transient' : row.kind, `${what}: ${row.userMessage}`, { status: res.status, platformCode: String(res.status) });
}

export const sandboxConnector: Connector<SandboxSettings> = {
  manifest,

  async connect(_ctx, input) {
    const options = input.kind === 'none' ? connectOptionsSchema.parse(input.options) : connectOptionsSchema.parse({});
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10);
    const settings: JsonObject = { profile: options.profile, idempotency: options.idempotency };
    return {
      externalId: `sbx-${suffix}`,
      displayName: options.displayName ?? 'Sandbox',
      handle: `@sandbox_${suffix.slice(0, 6)}`,
      avatarUrl: null,
      credential: null,
      capabilities: { ...manifest.capabilities },
      settings,
      info: { profile: options.profile, idempotency: options.idempotency },
    };
  },

  async refresh(_ctx, credential) {
    return { credential: { ...credential, refreshAfter: null } };
  },

  async probe(ctx) {
    try {
      const res = await api.getQuota(call(ctx, await headersFor(ctx, null, null), READ_DEADLINE_MS), ctx.channel.externalId);
      if (!res.ok) return { health: 'degraded', reason: `The Sandbox answered ${res.status}.` };
      const b = body(res);
      const used = typeof b.used === 'number' ? b.used : 0;
      const total = typeof b.total === 'number' ? b.total : 0;
      const resetAt = typeof b.resetAt === 'string' ? new Date(b.resetAt) : null;
      return { health: 'healthy', quota: { used, total, resetAt } };
    } catch (err) {
      if (err instanceof HttpTransportError) return { health: 'degraded', reason: 'The Sandbox platform is not reachable.' };
      throw err;
    }
  },

  validate(part, settings, assets) {
    const out: ValidationResult[] = [];
    const used = countText(part.text, 'graphemes');
    if (used > SANDBOX_TEXT_MAX) out.push({ status: 'blocking', rule: `text.${part.kind}.max`, message: `Text is ${used} characters; the Sandbox allows ${SANDBOX_TEXT_MAX}.`, field: 'text' });
    if (part.kind === 'root' && part.text.trim() === '' && assets.length === 0) {
      out.push({ status: 'blocking', rule: 'text.empty', message: 'Write something or add media.', field: 'text' });
    }
    const type = manifest.postTypes.find((t) => t.id === part.postTypeId) ?? manifest.postTypes[0];
    if (type && part.kind === 'root') {
      if (assets.length > type.media.max) out.push({ status: 'blocking', rule: 'media.count', message: `The Sandbox takes at most ${type.media.max} media items.` });
      for (const a of assets) {
        if (!type.media.kinds.includes(a.kind)) out.push({ status: 'blocking', rule: 'media.kind', message: `${a.kind} is not supported here.`, assetId: a.assetId });
      }
    }
    if (settings.firstComment !== undefined && countText(settings.firstComment, 'graphemes') > SANDBOX_TEXT_MAX) {
      out.push({ status: 'blocking', rule: 'text.comment.max', message: `The first comment is longer than ${SANDBOX_TEXT_MAX} characters.`, field: 'firstComment' });
    }
    return out;
  },

  async prepare(ctx, part, _settings, prev): Promise<PrepareOutcome> {
    const { idempotency } = channelSettings(ctx.channel);
    if (idempotency !== 'container') return { status: 'prepared', preparedRef: { strategy: idempotency } };
    const c = call(ctx, await headersFor(ctx, part, null));
    try {
      const prevId = typeof prev?.containerId === 'string' ? prev.containerId : null;
      if (prevId) {
        const res = await api.getContainer(c, prevId);
        const b = body(res);
        if (res.ok && (b.status === 'FINISHED' || b.status === 'PUBLISHED')) {
          const expiresAt = typeof b.expiresAt === 'string' ? new Date(b.expiresAt) : undefined;
          return { status: 'prepared', preparedRef: prev ?? {}, ...(expiresAt ? { expiresAt } : {}) };
        }
      }
      const res = await api.createContainer(c, ctx.channel.externalId, payload(part));
      if (!res.ok) {
        const row = mapError(res);
        return { status: 'failed', kind: res.status >= 500 ? (row.kind === 'platform_down' ? 'platform_down' : 'transient') : row.kind, message: row.platformMessage ? `${row.userMessage} ${row.platformMessage}` : row.userMessage, platformCode: String(res.status), ...(row.rule ? { rule: row.rule } : {}) };
      }
      const b = body(res);
      if (typeof b.id !== 'string') return { status: 'failed', kind: 'transient', message: 'The Sandbox did not return a container id.' };
      const expiresAt = typeof b.expiresAt === 'string' ? new Date(b.expiresAt) : undefined;
      return { status: 'prepared', preparedRef: { strategy: 'container', containerId: b.id, createdAt: ctx.now().toISOString() }, ...(expiresAt ? { expiresAt } : {}) };
    } catch (err) {
      if (err instanceof HttpTransportError) return { status: 'failed', kind: 'transient', message: `Could not reach the Sandbox (${err.code ?? err.phase}).` };
      throw err;
    }
  },

  async commit(ctx, part, settings, preparedRef, idemKey) {
    return sendCommit(ctx, part, settings, preparedRef, idemKey);
  },

  async nativeSchedule(ctx, part, settings, preparedRef, dueAt, idemKey) {
    return sendCommit(ctx, part, settings, preparedRef, idemKey, dueAt);
  },

  async reconcile(ctx, attempt, part, preparedRef): Promise<ReconcileResult> {
    const { idempotency } = channelSettings(ctx.channel);
    const account = ctx.channel.externalId;
    switch (idempotency) {
      case 'native_key': {
        // Resend with the same key: the platform replays the original result or creates it now.
        const keyAgeMs = ctx.now().getTime() - attempt.dispatchedAt.getTime();
        if (keyAgeMs > 23 * 3600_000) return { unknowable: true, evidence: { strategy: 'native_key', note: 'The idempotency key is past its retention window.' } };
        const c = call(ctx, await checkHeadersFor(ctx, part));
        // A natively scheduled post (sent well before its due time) is resent with the same publish time.
        const native = part.dueAt.getTime() > attempt.dispatchedAt.getTime() + 60_000 && part.dueAt.getTime() > ctx.now().getTime() + 30_000;
        try {
          const res = await api.createPost(c, account, payload(part, native ? { publishAt: part.dueAt.toISOString() } : {}), attempt.idemKey);
          if (res.ok) {
            const b = body(res);
            if (typeof b.id === 'string' && b.id) return { found: { platformId: platformId(b.id), ...(typeof b.permalink === 'string' ? { permalink: b.permalink } : {}) } };
          }
          if (res.status === 429) throw new ConnectorError('rate_limited', 'The Sandbox is rate limiting the reconcile resend.');
          if (res.status >= 400 && res.status < 500) {
            const row = mapError(res);
            return { rejected: { kind: row.kind, message: row.userMessage, platformCode: String(res.status) } };
          }
          throw readFailure(res, 'Reconcile resend failed');
        } catch (err) {
          if (err instanceof HttpTransportError) throw new ConnectorError('transient', `Could not reach the Sandbox (${err.code ?? err.phase}).`);
          throw err;
        }
      }
      case 'record_key': {
        const c = call(ctx, await checkHeadersFor(ctx, part), READ_DEADLINE_MS);
        const res = await api.getRecord(c, account, recordKeyFor(part.id)).catch((err: unknown) => {
          throw err instanceof HttpTransportError ? new ConnectorError('transient', 'Could not reach the Sandbox.') : err;
        });
        if (res.ok) {
          const b = body(res);
          if (typeof b.id === 'string' && b.id) return { found: { platformId: platformId(b.id), ...(typeof b.permalink === 'string' ? { permalink: b.permalink } : {}) } };
        }
        if (res.status === 404) return { absent: true };
        throw readFailure(res, 'Record read failed');
      }
      case 'container': {
        const containerId = typeof preparedRef?.containerId === 'string' ? preparedRef.containerId : null;
        if (!containerId) return { absent: true, reprepare: true };
        const c = call(ctx, await checkHeadersFor(ctx, part), READ_DEADLINE_MS);
        const res = await api.getContainer(c, containerId).catch((err: unknown) => {
          throw err instanceof HttpTransportError ? new ConnectorError('transient', 'Could not reach the Sandbox.') : err;
        });
        if (res.status === 404) return { absent: true, reprepare: true };
        if (!res.ok) throw readFailure(res, 'Container read failed');
        const b = body(res);
        if (b.status === 'PUBLISHED' && typeof b.postId === 'string' && b.postId) {
          // Only for the link: the container already answered the question, so this is not another check.
          const post = await api.getPost(call(ctx, await headersFor(ctx, null, null), READ_DEADLINE_MS), b.postId).catch(() => null);
          const pb = post?.ok ? body(post) : {};
          return { found: { platformId: platformId(b.postId), ...(typeof pb.permalink === 'string' ? { permalink: pb.permalink } : {}) } };
        }
        if (b.status === 'FINISHED') return { absent: true };
        if (b.status === 'EXPIRED') return { absent: true, reprepare: true };
        if (b.status === 'ERROR') return { rejected: { kind: 'media_rejected', message: typeof b.error === 'string' ? b.error : 'The container failed.' } };
        return { unknowable: true, evidence: { strategy: 'container', status: typeof b.status === 'string' ? b.status : 'unknown' } };
      }
      case 'lookup': {
        const c = call(ctx, await checkHeadersFor(ctx, part), READ_DEADLINE_MS);
        const since = new Date(attempt.dispatchedAt.getTime() - 2 * 60_000);
        const res = await api.listRecent(c, account, since, 100).catch((err: unknown) => {
          throw err instanceof HttpTransportError ? new ConnectorError('transient', 'Could not reach the Sandbox.') : err;
        });
        if (!res.ok) throw readFailure(res, 'Lookup failed');
        const items = Array.isArray(body(res).items) ? (body(res).items as unknown[]) : [];
        const want = sandboxFingerprint(part.text, part.media.length, part.parentPlatformId);
        // A post already recorded for another delivery on this channel is not this part's post.
        const claimed = new Set(attempt.claimedPlatformIds ?? []);
        for (const it of items) {
          if (!it || typeof it !== 'object') continue;
          const p = it as Record<string, unknown>;
          const text = typeof p.text === 'string' ? p.text : '';
          const fp = sandboxFingerprint(text, typeof p.mediaCount === 'number' ? p.mediaCount : 0, typeof p.parentId === 'string' ? p.parentId : null);
          if (fp === want && typeof p.id === 'string' && p.id && !claimed.has(p.id)) {
            return { found: { platformId: platformId(p.id), ...(typeof p.permalink === 'string' ? { permalink: p.permalink } : {}) } };
          }
        }
        return { absent: true, evidence: { strategy: 'lookup', since: since.toISOString(), postsSeen: items.length } };
      }
      default:
        return { unknowable: true, evidence: { strategy: 'none', note: 'The Sandbox channel is set to "no way to check".' } };
    }
  },

  async verify(ctx, id) {
    const c = call(ctx, await headersFor(ctx, null, null), READ_DEADLINE_MS);
    try {
      const res = await api.getPost(c, id);
      if (res.status === 404) return { status: 'missing', reason: 'The Sandbox no longer has this post.' };
      if (!res.ok) throw readFailure(res, 'Post read failed');
      const b = body(res);
      return { status: b.status === 'scheduled' ? 'processing' : 'live', ...(typeof b.permalink === 'string' ? { permalink: b.permalink } : {}) };
    } catch (err) {
      if (err instanceof HttpTransportError) throw new ConnectorError('transient', 'Could not reach the Sandbox.');
      throw err;
    }
  },

  // Take back a scheduled post (engine.md §13.3, connectors.md §3): read, delete only while it is
  // still scheduled, read again after an unclear delete.
  async takeBack(ctx, id): Promise<TakeBackResult> {
    const c = call(ctx, await headersFor(ctx, null, null), READ_DEADLINE_MS);
    const read = async (): Promise<'gone' | 'scheduled' | 'live' | 'error'> => {
      try {
        const res = await api.getPost(c, id);
        if (res.status === 404) return 'gone';
        if (!res.ok) return 'error';
        return body(res).status === 'scheduled' ? 'scheduled' : 'live';
      } catch (err) {
        if (err instanceof HttpTransportError) return 'error';
        throw err;
      }
    };
    const first = await read();
    if (first === 'gone') return { status: 'taken_back', how: 'not_found' };
    if (first === 'live') return { status: 'already_public', reason: 'The Sandbox already shows this post; it was not deleted.' };
    if (first === 'error') return { status: 'not_taken_back', kind: 'transient', reason: 'Could not read the post on the Sandbox; nothing was deleted.' };
    try {
      const res = await api.deletePost(c, id);
      if (res.status === 204 || res.ok) return { status: 'taken_back', how: 'deleted' };
      if (res.status === 404) return { status: 'taken_back', how: 'not_found' };
      if (res.status < 500) {
        const kind = res.status === 403 ? 'permission_missing' : res.status === 401 ? 'auth_expired' : res.status === 429 ? 'rate_limited' : 'validation';
        return { status: 'not_taken_back', kind, reason: `The Sandbox refused to delete the post (${res.status}).`, platformCode: String(errorCode(res) ?? res.status) };
      }
    } catch (err) {
      if (!(err instanceof HttpTransportError)) throw err;
      if (err.sent === 'no') return { status: 'not_taken_back', kind: 'transient', reason: 'Could not reach the Sandbox; nothing was deleted.' };
    }
    // A server error or a lost answer: read again to find out whether it is gone.
    const after = await read();
    if (after === 'gone') return { status: 'taken_back', how: 'deleted' };
    if (after === 'error') return { status: 'unknown', reason: 'The Sandbox did not answer the delete, and the read after it failed too.' };
    return { status: 'not_taken_back', kind: 'transient', reason: 'The Sandbox did not delete the post; it is still scheduled.' };
  },

  // The sandbox chooses its reconcile strategy per channel (connectors.md §7).
  idempotencyFor(channel) {
    return channelSettings(channel).idempotency;
  },
};
