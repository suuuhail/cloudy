/**
 * Regression test from the M1 review: `npm start` (--serve-web) serves apps/web/dist on PORT. Nothing
 * outside the dist folder (.env with CLOUDCLIPP_KEK / AUTH_SECRET, DATA_DIR, sources) may be
 * reachable, over a real socket with raw request lines (no client-side normalisation). PORT also
 * refuses a foreign Host header outright (a DNS-rebinding page).
 */
import { existsSync } from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createAdaptorServer } from '@hono/node-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app';
import { WEB_DIST_DIR } from '../../src/config/paths';
import { useTestDatabase } from '../helpers/db';
import { createTestApp } from '../helpers/fixtures';

const tdb = useTestDatabase();

function raw(port: number, requestLine: string, host = 'localhost:8787'): Promise<{ status: number; head: string; body: string }> {
  return new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1');
    let buf = '';
    s.setEncoding('latin1');
    s.on('data', (d: string) => (buf += d));
    s.on('error', reject);
    s.on('close', () => {
      const i = buf.indexOf('\r\n\r\n');
      const head = i >= 0 ? buf.slice(0, i) : buf;
      resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0), head, body: i >= 0 ? buf.slice(i + 4) : '' });
    });
    s.write(`${requestLine}\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
  });
}

describe.skipIf(!existsSync(WEB_DIST_DIR))('static web serving (npm start)', () => {
  let server: Server;
  let port = 0;
  beforeAll(async () => {
    const ta = createTestApp(tdb());
    const app = createApp({ ...ta.deps, serveWeb: true });
    server = createAdaptorServer({ fetch: app.fetch }) as Server;
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  });

  it('never serves files outside apps/web/dist', async () => {
    const lines = [
      'GET /../../../.env HTTP/1.1',
      'GET /%2e%2e/%2e%2e/%2e%2e/.env HTTP/1.1',
      'GET /..%2f..%2f..%2f.env HTTP/1.1',
      'GET /..%5c..%5c..%5c.env HTTP/1.1',
      'GET /assets/..%2f..%2f..%2f..%2f.env HTTP/1.1',
      'GET /%252e%252e/%252e%252e/%252e%252e/.env HTTP/1.1',
      'GET /....//....//....//.env HTTP/1.1',
      'GET /../../../package.json HTTP/1.1',
      'GET /..%2f..%2f..%2fpackage.json HTTP/1.1',
      'GET /..%5c..%5c..%5cpackage.json HTTP/1.1',
      'GET /C:/Windows/win.ini HTTP/1.1',
      'GET /%43:%5cWindows%5cwin.ini HTTP/1.1',
    ];
    const index = await raw(port, 'GET / HTTP/1.1');
    expect(index.status).toBe(200);
    expect(index.body).toMatch(/<html/i);
    const leaks: string[] = [];
    for (const l of lines) {
      const r = await raw(port, l);
      if (/CLOUDCLIPP_KEK|AUTH_SECRET|"workspaces"|\[fonts\]|for 16-bit app support/i.test(r.body)) leaks.push(`${l} -> ${r.status}`);
    }
    expect(leaks).toEqual([]);
  });

  it('refuses every request whose Host is not a loopback name or APP_URL (DNS rebinding)', async () => {
    for (const l of ['GET / HTTP/1.1', 'GET /../../../.env HTTP/1.1', 'GET /api/healthz HTTP/1.1', 'GET /api/install HTTP/1.1']) {
      const r = await raw(port, l, 'attacker.example:8787');
      expect(r.status, l).toBe(421);
      expect(r.body, l).not.toMatch(/CLOUDCLIPP_KEK|AUTH_SECRET|<html/i);
    }
  });
});
