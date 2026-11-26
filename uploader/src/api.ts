/**
 * Cloudy's API as cloudy-push uses it, with an API key (ADR 0011). Every answer is checked against
 * Cloudy's own response schemas (app/packages/shared), so cloudy-push cannot drift from the API.
 *
 * - One request at a time. POST and PATCH are never retried here: a repeated `createPiece` is made
 *   safe by its clientRef, and the commands are safe to run again as a whole.
 * - The key goes only into the Authorization header; no error message ever contains it.
 */
import { openAsBlob } from 'node:fs';
import { z } from './zod';
import { basename } from 'node:path';
import {
  REPLAYED_HEADER,
  campaignDetailResponseSchema,
  createPieceResponseSchema,
  deliveryActionResponseSchema,
  listCampaignDetailsResponseSchema,
  listChannelsResponseSchema,
  listDeliveriesResponseSchema,
  marketplaceSessionResponseSchema,
  mediaAssetResponseSchema,
  meResponseSchema,
  pieceDetailResponseSchema,
  type CampaignDetailsInput,
  type CreatePieceRequest,
  type DeliveryActionBody,
  type PatchPieceBody,
  type SessionState,
} from '../../app/packages/shared/src/index';
/** Any of Cloudy's response schemas: only `safeParse` is used, so cloudy-push needs none of zod's types here. */
interface Parser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

export class CloudyError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    /** The problem's other fields (e.g. `pieceId` with client_ref_conflict). */
    readonly extra: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'CloudyError';
  }
}

const createdCampaignSchema = z.object({ campaign: z.object({ id: z.string().uuid(), name: z.string() }) });

const TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 15 * 60_000;

export class CloudyApi {
  constructor(
    private readonly baseUrl: string,
    private readonly key: string,
  ) {}

  private async request(method: string, path: string, init: { body?: unknown; form?: FormData; timeoutMs?: number } = {}): Promise<Response> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.key}`, accept: 'application/json' };
    let body: RequestInit['body'] | undefined;
    if (init.form) body = init.form;
    else if (init.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(init.body);
    }
    let res: Response;
    try {
      res = await fetch(new URL(path, this.baseUrl), { method, headers, ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(init.timeoutMs ?? TIMEOUT_MS) });
    } catch (err) {
      const why = err instanceof Error && err.name === 'TimeoutError' ? 'no answer in time' : 'the request did not reach Cloudy';
      throw new CloudyError(0, 'network', `${method} ${path}: ${why}. Nothing is lost: run the command again`);
    }
    if (!res.ok) {
      let detail = res.statusText;
      let code: string | undefined;
      let extra: Record<string, unknown> = {};
      try {
        const p = (await res.json()) as { title?: string; detail?: string; code?: string; errors?: { path?: string; message?: string }[] } & Record<string, unknown>;
        code = p.code;
        extra = p;
        detail = [p.detail ?? p.title ?? res.statusText, ...(p.errors ?? []).map((e) => `${e.path ?? ''}: ${e.message ?? ''}`)].filter(Boolean).join('; ');
      } catch {
        /* not problem JSON */
      }
      if (res.status === 401) detail = 'Cloudy refused the API key (wrong, revoked or expired). Make a new one in Settings → API keys and run cloudy-push login';
      throw new CloudyError(res.status, code, `${method} ${path}: ${res.status} ${detail}`, extra);
    }
    return res;
  }

  private async json<T>(schema: Parser<T>, method: string, path: string, init?: { body?: unknown; form?: FormData; timeoutMs?: number }): Promise<T> {
    const res = await this.request(method, path, init);
    const parsed = schema.safeParse(await res.json());
    if (!parsed.success) throw new CloudyError(res.status, 'unexpected_answer', `${method} ${path}: Cloudy answered in a shape this cloudy-push does not know. Update the repository on this PC`);
    return parsed.data;
  }

  me() {
    return this.json(meResponseSchema, 'GET', '/api/me');
  }

  campaigns() {
    return this.json(listCampaignDetailsResponseSchema, 'GET', '/api/campaign-details');
  }

  campaign(id: string) {
    return this.json(campaignDetailResponseSchema, 'GET', `/api/campaign-details/${id}`);
  }

  /**
   * POST /api/campaigns (`drafts`). A removed campaign of the same name comes back with its details.
   * Only the new campaign's id and name are read: a campaign's other fields differ between Cloudy
   * versions (the parked clip-submissions change adds one), and none of them is needed here.
   */
  createCampaign(name: string) {
    return this.json(createdCampaignSchema, 'POST', '/api/campaigns', { body: { name } });
  }

  /** PUT /api/campaign-details/:id (`campaigns`): replaces the details as a whole. */
  saveCampaignDetails(id: string, details: CampaignDetailsInput) {
    return this.json(campaignDetailResponseSchema, 'PUT', `/api/campaign-details/${id}`, { body: { details } });
  }

  /** PUT /api/campaign-details/:id/active (`campaigns`). */
  setCampaignActive(id: string, active: boolean) {
    return this.json(campaignDetailResponseSchema, 'PUT', `/api/campaign-details/${id}/active`, { body: { active } });
  }

  channels() {
    return this.json(listChannelsResponseSchema, 'GET', '/api/channels');
  }

  /**
   * PUT /api/marketplace-session (`submissions`, ADR 0013): sends the Content Rewards session made by
   * `cr-session`. Cloudy keeps it encrypted and answers with its dates only.
   */
  putMarketplaceSession(state: SessionState) {
    return this.json(marketplaceSessionResponseSchema, 'PUT', '/api/marketplace-session', { body: { site: 'contentrewards.com', state } });
  }

  deliveries(q: { from: string; to: string; channelId?: string }) {
    const qs = new URLSearchParams({ from: q.from, to: q.to, limit: '1000', ...(q.channelId ? { channelId: q.channelId } : {}) });
    return this.json(listDeliveriesResponseSchema, 'GET', `/api/deliveries?${qs.toString()}`);
  }

  async uploadVideo(path: string) {
    const form = new FormData();
    const type = /\.mov$/i.test(path) ? 'video/quicktime' : 'video/mp4';
    form.set('file', await openAsBlob(path, { type }), basename(path));
    return this.json(mediaAssetResponseSchema, 'POST', '/api/media', { form, timeoutMs: UPLOAD_TIMEOUT_MS });
  }

  /** POST /api/pieces. `replayed`: Cloudy gave back the post an earlier request with this clientRef made. */
  async createPiece(body: CreatePieceRequest) {
    const res = await this.request('POST', '/api/pieces', { body });
    const parsed = createPieceResponseSchema.safeParse(await res.json());
    if (!parsed.success) throw new CloudyError(res.status, 'unexpected_answer', 'POST /api/pieces: Cloudy answered in a shape this cloudy-push does not know');
    return { ...parsed.data, replayed: res.headers.get(REPLAYED_HEADER) === 'true' };
  }

  piece(id: string) {
    return this.json(pieceDetailResponseSchema, 'GET', `/api/pieces/${id}`);
  }

  patchPiece(id: string, body: PatchPieceBody) {
    return this.json(pieceDetailResponseSchema, 'PATCH', `/api/pieces/${id}`, { body });
  }

  deliveryAction(id: string, body: DeliveryActionBody) {
    return this.json(deliveryActionResponseSchema, 'POST', `/api/deliveries/${id}/actions`, { body });
  }
}
