/**
 * Regression test from the M1 review: the media listener (MEDIA_PORT) exposes nothing except signed /m/:token (first-run.md §8,
 * §10). Attacked over a real socket with raw request lines (no client-side URL normalisation):
 * path traversal, encoded separators, other paths and methods, tampered / expired / foreign tokens.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createAdaptorServer } from '@hono/node-server';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toJson } from '../../src/db/index';
import { createMediaListenerApp } from '../../src/media/listener';
import { createMediaService, type LocalMediaService } from '../../src/media/index';
import { signMediaToken } from '../../src/media/signing';
import { Vault } from '../../src/vault/index';
import { useTestDatabase } from '../helpers/db';
import { createWorkspace, silentLogger, testConfig } from '../helpers/fixtures';

const tdb = useTestDatabase();

function raw(port: number, requestLine: string, extra = ''): Promise<{ status: number; head: string; body: string }> {
  return new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1');
    let buf = '';
    s.setEncoding('latin1');
    s.on('data', (d: string) => (buf += d));
    s.on('error', reject);
    s.on('close', () => {
      const [head = '', body = ''] = buf.split('\r\n\r\n');
      resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0), head, body });
    });
    s.write(`${requestLine}\r\nHost: tunnel.example\r\nConnection: close\r\n${extra}\r\n`);
  });
}

describe('media listener over a real socket', () => {
  let dataDir = '';
  let server: Server;
  let port = 0;
  let media: LocalMediaService;
  let vault: Vault;
  let ws = '';
  let wsOther = '';
  let token = '';
  let assetId = '';
  let otherAssetId = '';
  const secretBody = 'CLOUDCLIPP-PRIVATE-BYTES';

  beforeAll(async () => {
    const t = tdb();
    dataDir = await mkdtemp(join(tmpdir(), 'cc-review-listener-'));
    const config = testConfig(t, { DATA_DIR: dataDir, MEDIA_PUBLIC_URL: 'https://tunnel.example' });
    vault = Vault.fromBase64(config.CLOUDCLIPP_KEK);
    media = createMediaService({ config, dbs: t.dbs, log: silentLogger(), vault });
    ws = await createWorkspace(t.dbs.owner);
    wsOther = await createWorkspace(t.dbs.owner);
    const sha = 'b'.repeat(64);
    const key = `${sha.slice(0, 2)}/${sha}`;
    const file = join(dataDir, 'media', key);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, 'public jpeg bytes');
    const insert = async (workspaceId: string, sha256: string, storageKey: string) =>
      (
        await t.dbs.owner
          .insertInto('asset')
          .values({ workspace_id: workspaceId, storage_key: storageKey, original_name: 'x.jpg', mime: 'image/jpeg', bytes: 17, sha256, kind: 'image', probe: toJson({}), status: 'ready' })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    assetId = await insert(ws, sha, key);
    const sha2 = 'c'.repeat(64);
    const key2 = `${sha2.slice(0, 2)}/${sha2}`;
    await mkdir(dirname(join(dataDir, 'media', key2)), { recursive: true });
    await writeFile(join(dataDir, 'media', key2), secretBody);
    otherAssetId = await insert(wsOther, sha2, key2);
    const url = media.publicUrl(ws, { assetId });
    token = url.slice(url.indexOf('/m/') + 3);
    server = createAdaptorServer({ fetch: createMediaListenerApp({ media, log: silentLogger() }).fetch }) as Server;
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as AddressInfo).port;
    // Something sensitive next to the media dir, for traversal attempts.
    await writeFile(join(dataDir, 'sandbox.json'), '{"secret":true}');
  });
  afterAll(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it('serves the signed URL', async () => {
    const r = await raw(port, `GET /m/${token} HTTP/1.1`);
    expect(r.status).toBe(200);
    expect(r.body).toBe('public jpeg bytes');
  });

  it('answers 404 (with the marker header) to traversal, encodings, other paths and methods', async () => {
    const lines = [
      'GET / HTTP/1.1',
      'GET /api/health HTTP/1.1',
      'GET /api/healthz HTTP/1.1',
      'GET /api/auth/get-session HTTP/1.1',
      'GET /sandbox-platform/v1/posts/sp_000001 HTTP/1.1',
      'GET /m/../api/health HTTP/1.1',
      'GET /m/..%2f..%2fsandbox.json HTTP/1.1',
      'GET /m/%2e%2e/%2e%2e/sandbox.json HTTP/1.1',
      'GET /m/..\\..\\sandbox.json HTTP/1.1',
      `GET /m/${token}/../../sandbox.json HTTP/1.1`,
      `GET /m/${token}%2f..%2f..%2fsandbox.json HTTP/1.1`,
      `GET //m/${token}/x HTTP/1.1`,
      `GET /M/${token}x HTTP/1.1`,
      'GET http://127.0.0.1:8787/api/me HTTP/1.1',
      `POST /m/${token} HTTP/1.1`,
      `PUT /m/${token} HTTP/1.1`,
      `DELETE /m/${token} HTTP/1.1`,
      `OPTIONS /m/${token} HTTP/1.1`,
      `TRACE /m/${token} HTTP/1.1`,
    ];
    const results: string[] = [];
    for (const l of lines) {
      const r = await raw(port, l);
      if (r.status !== 404 && r.status !== 400) results.push(`${l} -> ${r.status}`);
      if (r.body.includes('"secret"') || r.body.includes(secretBody)) results.push(`${l} -> leaked`);
      if (r.status === 404 && !/x-cloudclipp-media: 1/i.test(r.head)) results.push(`${l} -> 404 without marker`);
    }
    expect(results).toEqual([]);
  });

  it('a validly signed token never unlocks another workspace’s asset', async () => {
    const key = vault.deriveKey('media-url');
    const crossed = signMediaToken(key, { workspaceId: ws, assetId: otherAssetId, renditionId: null, expiresAt: new Date(Date.now() + 60_000) });
    expect((await raw(port, `GET /m/${crossed} HTTP/1.1`)).status).toBe(404);
    const expired = signMediaToken(key, { workspaceId: ws, assetId, renditionId: null, expiresAt: new Date(Date.now() - 1000) });
    expect((await raw(port, `GET /m/${expired} HTTP/1.1`)).status).toBe(404);
    const otherKey = signMediaToken(Buffer.alloc(32, 7), { workspaceId: ws, assetId, renditionId: null, expiresAt: new Date(Date.now() + 60_000) });
    expect((await raw(port, `GET /m/${otherKey} HTTP/1.1`)).status).toBe(404);
    const renditionOfOther = signMediaToken(key, { workspaceId: ws, assetId, renditionId: randomUUID(), expiresAt: new Date(Date.now() + 60_000) });
    expect((await raw(port, `GET /m/${renditionOfOther} HTTP/1.1`)).status).toBe(404);
  });
});
