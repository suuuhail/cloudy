/**
 * Regression test from the M1 review: the outbound-address guard (connectors.md §5) and small input-validation gaps.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deliveryActionBodySchema } from '@cloudclipp/shared';
import { HttpClient, HttpTransportError, isBlockedAddress } from '../../src/connectors/http';

describe('outbound-address guard (connectors.md §5)', () => {
  it('refuses private, loopback and link-local addresses in every IPv6 spelling', () => {
    const mustBlock = [
      '127.0.0.1',
      '10.1.2.3',
      '169.254.169.254',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '64:ff9b::7f00:1',
      'fe80::1',
      'fd00::1',
      // IPv4-compatible IPv6 (deprecated ::a.b.c.d): WHATWG URL serialises http://[::127.0.0.1]/ as [::7f00:1]
      '::7f00:1',
      '::a9fe:a9fe', // ::169.254.169.254 (cloud metadata)
      '::a00:1', // ::10.0.0.1
      // Deprecated site-local unicast (RFC 3879), still routable on some networks
      'fec0::1',
    ];
    const notBlocked = mustBlock.filter((a) => !isBlockedAddress(a));
    expect(notBlocked).toEqual([]);
  });

  describe('with a real socket (undici + guarded DNS lookup)', () => {
    let server: Server;
    let port = 0;
    let hits = 0;
    beforeAll(async () => {
      server = createServer((_req, res) => {
        hits++;
        res.end('ok');
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      port = (server.address() as AddressInfo).port;
    });
    afterAll(async () => {
      await new Promise<void>((r) => server.close(() => r()));
    });

    it('a name that resolves to loopback is refused at connect time (trailing-dot host)', async () => {
      const http = new HttpClient();
      try {
        const err = await http.get(`http://localhost.:${port}/`, { deadlineMs: 3000, guard: 'public' }).then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(HttpTransportError);
        expect((err as HttpTransportError).phase).toBe('guard');
        expect(hits).toBe(0);
      } finally {
        await http.close();
      }
    });
  });
});

describe('signed media capabilities in logs', () => {
  it('the HTTP client does not log the signed /m/:token path (precheck HEAD on the public URL)', async () => {
    const lines: string[] = [];
    const { createLogger } = await import('../../src/log');
    const log = createLogger({ level: 'debug', pretty: false, destination: { write: (s: string) => void lines.push(s) } });
    const token = 'AQEBAQEBAQEBAQEBAQEBAQEC.c2lnbmF0dXJlLXRhZy0xMjM0';
    const http = new HttpClient({ log, fetch: async () => new Response(null, { status: 200, headers: { 'x-cloudclipp-media': '1' } }) });
    // engine/checks.ts: core.deps.http.head(publicUrl, { guard: 'public', op: 'precheck.media_url' })
    await http.head(`https://tunnel.example/m/${token}`, { deadlineMs: 1000, guard: 'public', op: 'precheck.media_url' });
    // media/reachability.ts promises "The URL itself is never logged or returned (it carries a token)".
    expect(lines.join('\n')).not.toContain(token);
  });
});

describe('delivery actions input (first-run.md §8)', () => {
  it('resolve_live only accepts http(s) permalinks', () => {
    // Stored in part.permalink / event payloads and rendered as <a href> in the delivery timeline.
    for (const permalink of ['javascript:alert(document.domain)', 'data:text/html,<script>alert(1)</script>', 'file:///C:/Windows/win.ini']) {
      expect(deliveryActionBodySchema.safeParse({ action: 'resolve_live', permalink }).success, permalink).toBe(false);
    }
  });
});
