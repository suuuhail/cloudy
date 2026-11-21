/**
 * Posts made by programs (ADR 0011), with the engine on the same fake clock:
 *
 * - `clientRef`: the same name twice gives back the first post (200, x-cloudy-replayed), never a
 *   second one, also when the requests race; with a different body it is refused (409). Each
 *   workspace has its own names.
 * - `text` alone: the server builds the editor document.
 * - Scopes on posts: `drafts` prepares, `schedule` decides when. A key without `schedule` cannot
 *   give a post a time, nor change one that is no longer a draft. A key never takes the decisions
 *   the engine leaves to a person.
 * - Posts made with a key are marked `api`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPieceResponseSchema, pieceDetailResponseSchema, REPLAYED_HEADER, textToDoc, type ApiKeyScope, type CreateApiKeyResponse } from '@cloudclipp/shared';
import { createApiKey } from '../../src/auth/api-keys';
import { withWorkspaceOn } from '../../src/db/index';
import { useTestDatabase } from '../helpers/db';
import { createTestApp, jsonInit, signUp, type TestApp } from '../helpers/fixtures';
import { addMember, createUser, createWorkspace } from '../helpers/rows';
import { problemCode } from '../helpers/users';
import { createHarness, sandboxChannel, type Harness } from './harness';

const tdb = useTestDatabase({ queues: true, workerMax: 8, appMax: 8 });
let h: Harness;
let ta: TestApp;
let cookie = '';
let workspaceId = '';
let channelId = '';

beforeAll(async () => {
  h = await createHarness(tdb());
  ta = createTestApp(h.t, { config: h.config, vault: h.vault, media: h.media, http: h.http, sandbox: h.platform, now: h.clock.now, log: h.log });
  cookie = await signUp(ta, { timezone: 'America/Chicago' });
  const me = (await (await ta.app.request('/api/me', { headers: { cookie } })).json()) as { workspace: { id: string } };
  workspaceId = me.workspace.id;
  channelId = await sandboxChannel(h, workspaceId, { name: 'Sandbox clips', idempotency: 'record_key' });
});
afterAll(async () => {
  await h?.close();
});

const browser = (method: string, path: string, body?: unknown) => Promise.resolve(ta.app.request(path, jsonInit(ta.deps, method, body, cookie)));
const program = (key: string, method: string, path: string, body?: unknown) =>
  Promise.resolve(
    ta.app.request(path, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );

async function key(scopes: readonly ApiKeyScope[]): Promise<string> {
  const res = await browser('POST', '/api/api-keys', { name: `key ${scopes.join('+')}`, scopes });
  expect(res.status).toBe(201);
  return ((await res.json()) as CreateApiKeyResponse).secret;
}

const later = (minutes: number) => new Date(h.clock.t + minutes * 60_000).toISOString();
const post = (text: string, extra: Record<string, unknown> = {}) => ({ text, targets: [{ channelId }], schedule: { mode: 'at', at: later(120) }, ...extra });

async function piecesNamed(ref: string) {
  return h.t.dbs.owner.selectFrom('piece_client_ref').select(['piece_id']).where('workspace_id', '=', workspaceId).where('client_ref', '=', ref).execute();
}

describe('clientRef', () => {
  it('gives back the first post when the same request comes again', async () => {
    const full = await key(['read', 'drafts', 'schedule']);
    const body = post('Clip 01 caption', { clientRef: 'thecube-sc26/01/sandbox' });
    const first = await program(full, 'POST', '/api/pieces', body);
    expect(first.status, await first.clone().text()).toBe(201);
    expect(first.headers.get(REPLAYED_HEADER)).toBeNull();
    const made = createPieceResponseSchema.parse(await first.json());

    const again = await program(full, 'POST', '/api/pieces', body);
    expect(again.status).toBe(200);
    expect(again.headers.get(REPLAYED_HEADER)).toBe('true');
    const replayed = createPieceResponseSchema.parse(await again.json());
    expect(replayed.piece.id).toBe(made.piece.id);
    expect(replayed.results.map((r) => r.deliveryId)).toEqual(made.results.map((r) => r.deliveryId));

    expect(await piecesNamed('thecube-sc26/01/sandbox')).toHaveLength(1);
    const deliveries = await h.t.dbs.owner.selectFrom('delivery').select('id').where('workspace_id', '=', workspaceId).where('piece_id', '=', made.piece.id).execute();
    expect(deliveries).toHaveLength(1);
  });

  it('refuses the same clientRef with a different post, and says which post has it', async () => {
    const full = await key(['read', 'drafts', 'schedule']);
    const first = await program(full, 'POST', '/api/pieces', post('Clip 02 caption', { clientRef: 'thecube-sc26/02/sandbox' }));
    const made = createPieceResponseSchema.parse(await first.json());
    const other = await program(full, 'POST', '/api/pieces', post('Clip 02, new caption', { clientRef: 'thecube-sc26/02/sandbox' }));
    expect(other.status).toBe(409);
    const problem = (await other.json()) as { code: string; pieceId: string };
    expect(problem.code).toBe('client_ref_conflict');
    expect(problem.pieceId).toBe(made.piece.id);
    expect(await piecesNamed('thecube-sc26/02/sandbox')).toHaveLength(1);
  });

  it('makes one post when the same request races itself', async () => {
    const full = await key(['read', 'drafts', 'schedule']);
    const body = post('Clip 03 caption', { clientRef: 'thecube-sc26/03/sandbox' });
    const answers = await Promise.all(Array.from({ length: 6 }, () => program(full, 'POST', '/api/pieces', body)));
    const statuses = answers.map((a) => a.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 200)).toHaveLength(5);
    const ids = new Set(await Promise.all(answers.map(async (a) => createPieceResponseSchema.parse(await a.json()).piece.id)));
    expect(ids.size).toBe(1);
    expect(await piecesNamed('thecube-sc26/03/sandbox')).toHaveLength(1);
    const pieces = await h.t.dbs.owner.selectFrom('piece').select('id').where('workspace_id', '=', workspaceId).where('base_text', '=', 'Clip 03 caption').execute();
    expect(pieces).toHaveLength(1);
  });

  it('works the same from the signed-in browser, and is optional', async () => {
    const body = post('From the browser', { clientRef: 'browser/1' });
    expect((await browser('POST', '/api/pieces', body)).status).toBe(201);
    expect((await browser('POST', '/api/pieces', body)).status).toBe(200);
    const plain = post('No name');
    expect((await browser('POST', '/api/pieces', plain)).status).toBe(201);
    expect((await browser('POST', '/api/pieces', plain)).status).toBe(201);
  });

  it('keeps each workspace’s names apart', async () => {
    // A second workspace with its own user, channel and key, made directly.
    const o = h.t.dbs.owner;
    const otherWs = await createWorkspace(o, { name: 'Other' });
    const otherUser = await createUser(o, { email: 'other-ref@example.com' });
    await addMember(o, otherWs, otherUser);
    const otherChannel = await sandboxChannel(h, otherWs, { name: 'Other sandbox', idempotency: 'record_key' });
    const made = await withWorkspaceOn(h.t.dbs.app, otherWs, (trx) => createApiKey(trx, otherWs, otherUser, { name: 'other', scopes: ['drafts', 'schedule'], expiresAt: null }, new Date(h.clock.t)));
    if (!made.ok) throw new Error('no key');
    const ref = 'shared-name/01';
    const mine = await program(await key(['drafts', 'schedule']), 'POST', '/api/pieces', post('Mine', { clientRef: ref }));
    expect(mine.status).toBe(201);
    const theirs = await program(made.secret, 'POST', '/api/pieces', { text: 'Theirs', targets: [{ channelId: otherChannel }], schedule: { mode: 'draft' }, clientRef: ref });
    expect(theirs.status, await theirs.clone().text()).toBe(201);
    expect(createPieceResponseSchema.parse(await theirs.json()).piece.id).not.toBe(createPieceResponseSchema.parse(await mine.json()).piece.id);
  });

  it('refuses a malformed clientRef', async () => {
    for (const clientRef of ['', ' spaced ', '-starts-with-dash', 'x'.repeat(201), 'emoji/✨']) {
      expect((await browser('POST', '/api/pieces', post('Bad name', { clientRef }))).status, clientRef).toBe(400);
    }
  });
});

describe('a post from text alone', () => {
  it('gets an editor document built from its text, and is marked as made by a program', async () => {
    const drafts = await key(['read', 'drafts']);
    const text = 'HPC built these fabrics.\n\n@nysewired @theCUBE\n#SC26';
    const res = await program(drafts, 'POST', '/api/pieces', { text, targets: [{ channelId }], schedule: { mode: 'draft' } });
    expect(res.status, await res.clone().text()).toBe(201);
    const id = createPieceResponseSchema.parse(await res.json()).piece.id;
    const detail = pieceDetailResponseSchema.parse(await (await program(drafts, 'GET', `/api/pieces/${id}`)).json());
    expect(detail.piece.doc).toEqual(textToDoc(text));
    expect(detail.piece.text).toBe(text);
    expect(detail.piece.source).toBe('api');
    const fromBrowser = createPieceResponseSchema.parse(await (await browser('POST', '/api/pieces', { text: 'web', targets: [{ channelId }], schedule: { mode: 'draft' } })).json());
    expect(fromBrowser.piece.source).toBe('web');
  });
});

describe('scopes on posts', () => {
  it('lets a drafts key prepare a post but not give it a time', async () => {
    const drafts = await key(['read', 'drafts']);
    const timed = await program(drafts, 'POST', '/api/pieces', post('Timed by a drafts key'));
    expect(timed.status).toBe(403);
    expect(await problemCode(timed)).toBe('key_scope');
    const now = await program(drafts, 'POST', '/api/pieces', { text: 'Now by a drafts key', targets: [{ channelId }], schedule: { mode: 'now' } });
    expect(now.status).toBe(403);

    const draft = await program(drafts, 'POST', '/api/pieces', { text: 'Draft 1', targets: [{ channelId }], schedule: { mode: 'draft' } });
    expect(draft.status).toBe(201);
    const id = createPieceResponseSchema.parse(await draft.json()).piece.id;
    const version = async () => pieceDetailResponseSchema.parse(await (await program(drafts, 'GET', `/api/pieces/${id}`)).json()).piece.contentVersion;

    // Still a draft: the key may change its text, and may not give it a time.
    const edited = await program(drafts, 'PATCH', `/api/pieces/${id}`, { expectedContentVersion: await version(), text: 'Draft 1, edited' });
    expect(edited.status, await edited.clone().text()).toBe(200);
    const arm = await program(drafts, 'PATCH', `/api/pieces/${id}`, { expectedContentVersion: await version(), schedule: { mode: 'at', at: later(180) } });
    expect(arm.status).toBe(403);
    expect(await problemCode(arm)).toBe('key_scope');

    // The user gives it a time in the app. From then on the drafts key cannot change it.
    expect((await browser('PATCH', `/api/pieces/${id}`, { expectedContentVersion: await version(), schedule: { mode: 'at', at: later(180) } })).status).toBe(200);
    const late = await program(drafts, 'PATCH', `/api/pieces/${id}`, { expectedContentVersion: await version(), text: 'Sneaky change' });
    expect(late.status).toBe(403);
    expect(await problemCode(late)).toBe('key_scope');
    const detail = pieceDetailResponseSchema.parse(await (await program(drafts, 'GET', `/api/pieces/${id}`)).json());
    expect(detail.piece.text).toBe('Draft 1, edited');
  });

  it('lets a schedule key give a time, move it and cancel, but not settle what the engine leaves to a person', async () => {
    const full = await key(['read', 'drafts', 'schedule']);
    const made = createPieceResponseSchema.parse(await (await program(full, 'POST', '/api/pieces', post('Scheduled by a key'))).json());
    const deliveryId = made.results[0]?.deliveryId ?? '';
    expect(deliveryId).not.toBe('');
    const moved = await program(full, 'POST', `/api/deliveries/${deliveryId}/actions`, { action: 'reschedule', at: later(240) });
    expect(moved.status, await moved.clone().text()).toBe(200);
    for (const action of [{ action: 'resolve_live' }, { action: 'resolve_not_posted' }, { action: 'resume' }, { action: 'skip_remaining' }]) {
      const res = await program(full, 'POST', `/api/deliveries/${deliveryId}/actions`, action);
      expect(res.status, action.action).toBe(403);
      expect(await problemCode(res)).toBe('key_not_allowed');
    }
    const cancelled = await program(full, 'POST', `/api/deliveries/${deliveryId}/actions`, { action: 'cancel' });
    expect(cancelled.status).toBe(200);
    expect(((await cancelled.json()) as { delivery: { state: string } }).delivery.state).toBe('cancelled');
  });

  it('lets a drafts key set a campaign label on any post: a label never changes what is published', async () => {
    const drafts = await key(['read', 'drafts']);
    const campaign = (await (await program(drafts, 'POST', '/api/campaigns', { name: 'theCUBE SC26' })).json()) as { campaign: { id: string } };
    const scheduled = createPieceResponseSchema.parse(await (await browser('POST', '/api/pieces', post('Labelled later'))).json());
    const res = await program(drafts, 'PUT', `/api/pieces/${scheduled.piece.id}/campaign`, { campaignId: campaign.campaign.id });
    expect(res.status, await res.clone().text()).toBe(200);
  });
});
