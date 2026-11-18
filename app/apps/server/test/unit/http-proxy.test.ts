/**
 * The outbound proxy in the HTTP client (docs/adr/0008-outbound-proxy.md), against a real CONNECT
 * proxy on this machine. What must hold:
 *   - a request is tunnelled through the proxy with the proxy's login, and the platform never sees it;
 *   - with a proxy set there is no other way out: a proxy that cannot be used fails the request, it
 *     is never sent directly;
 *   - a failure while the tunnel is being built is "not sent" (the engine retries), a failure after
 *     it is "maybe sent" (the engine reconciles);
 *   - the proxy's login appears in no error and no log line.
 * The destinations are `.test` names that cannot be resolved here: only the proxy knows where they go.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpClient, HttpTransportError } from '../../src/connectors/http';
import { parseProxyUrl, proxyUrlProblem } from '../../src/connectors/proxy-url';
import { createLogger } from '../../src/log';

const noSleep = async () => undefined;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c().catch(() => undefined);
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as AddressInfo).port;
}

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const s = createServer();
  const port = await new Promise<number>((resolve) => s.listen(0, '127.0.0.1', () => resolve((s.address() as AddressInfo).port)));
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

interface Seen {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
  /** Size and hash of the body it received. */
  bytes: number;
  sha256: string;
}

/** The "platform": reads the whole request, then answers with a small JSON document. */
async function startPlatform() {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const hash = createHash('sha256');
    let bytes = 0;
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      hash.update(chunk);
    });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, bytes, sha256: hash.digest('hex') });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ hello: 'platform' }));
    });
  });
  return { seen, port: await listen(server) };
}

interface ProxyOptions {
  /** The login the proxy asks for (Basic). */
  login?: { user: string; password: string };
  /** Answer every CONNECT with this status instead of opening a tunnel. */
  answer?: number;
  /** "host:port" a client asks for -> the local port that really serves it. Unlisted: 502. */
  routes?: Record<string, number>;
  /** After the tunnel is open, hang up as soon as the client sends its request. */
  hangUpAfterTunnel?: boolean;
}

/** A CONNECT proxy: what it was asked for, and with which login, is recorded. */
async function startProxy(opts: ProxyOptions = {}) {
  const connects: string[] = [];
  const logins: (string | undefined)[] = [];
  const server = createServer((_req, res) => {
    res.statusCode = 405;
    res.end();
  });
  server.on('connect', (req, client: Socket, head: Buffer) => {
    connects.push(req.url ?? '');
    logins.push(req.headers['proxy-authorization']);
    const reply = (status: number, text: string) => void client.end(`HTTP/1.1 ${status} ${text}\r\nContent-Length: 0\r\n\r\n`);
    const expected = opts.login ? `Basic ${Buffer.from(`${opts.login.user}:${opts.login.password}`).toString('base64')}` : undefined;
    if (expected !== undefined && req.headers['proxy-authorization'] !== expected) return reply(407, 'Proxy Authentication Required');
    if (opts.answer !== undefined) return reply(opts.answer, 'Refused');
    const port = opts.routes?.[req.url ?? ''];
    if (port === undefined) return reply(502, 'Bad Gateway');
    const upstream = connect(port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (opts.hangUpAfterTunnel) {
        client.once('data', () => {
          client.destroy();
          upstream.destroy();
        });
        return;
      }
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  const port = await listen(server);
  return { port, connects, logins, url: (credentials = '') => `http://${credentials}127.0.0.1:${port}` };
}

function client(proxyUrl: string, extra: { log?: ReturnType<typeof createLogger> } = {}): HttpClient {
  const http = new HttpClient({ proxyUrl, sleep: noSleep, ...(extra.log ? { log: extra.log } : {}) });
  cleanups.push(() => http.close());
  return http;
}

const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;

describe('requests through the proxy', () => {
  it('are tunnelled with the proxy login, and the platform never sees the login', async () => {
    const platform = await startPlatform();
    // A password with the characters that must be percent-encoded in an address.
    const login = { user: 'cloudy', password: 'p@ss:word/1#x' };
    const proxy = await startProxy({ login, routes: { 'platform.test:80': platform.port } });
    const http = client(proxy.url(`${encodeURIComponent(login.user)}:${encodeURIComponent(login.password)}@`));

    const res = await http.post('http://platform.test/v1/posts?x=1', { json: { a: 1 }, deadlineMs: 5000 });

    expect(res.status).toBe(200);
    expect(res.json).toEqual({ hello: 'platform' });
    expect(proxy.connects).toEqual(['platform.test:80']);
    expect(proxy.logins).toEqual([basic(login.user, login.password)]);
    expect(platform.seen).toHaveLength(1);
    expect(platform.seen[0]).toMatchObject({ method: 'POST', url: '/v1/posts?x=1' });
    expect(platform.seen[0]?.headers.host).toBe('platform.test');
    expect(platform.seen[0]?.headers['proxy-authorization']).toBeUndefined();
    expect(JSON.stringify(platform.seen[0]?.headers)).not.toContain(Buffer.from(`${login.user}:${login.password}`).toString('base64'));
  });

  it('work with a proxy that has no login (one that trusts this server\'s address)', async () => {
    const platform = await startPlatform();
    const proxy = await startProxy({ routes: { 'platform.test:80': platform.port } });
    const res = await client(proxy.url()).get('http://platform.test/x', { deadlineMs: 5000 });
    expect(res.ok).toBe(true);
    expect(proxy.logins).toEqual([undefined]);
  });

  it('reuse the tunnel for the next request to the same platform', async () => {
    const platform = await startPlatform();
    const proxy = await startProxy({ routes: { 'platform.test:80': platform.port } });
    const http = client(proxy.url());
    await http.get('http://platform.test/a', { deadlineMs: 5000 });
    // A moment later, as posts are: a request sent in the same instant can find the pooled
    // connection not yet free again and open a second tunnel, which does no harm.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await http.get('http://platform.test/b', { deadlineMs: 5000 });
    expect(platform.seen.map((s) => s.url)).toEqual(['/a', '/b']);
    expect(proxy.connects).toHaveLength(1);
  });

  it('carry a video-sized chunk and a streamed upload through the tunnel byte for byte', async () => {
    const platform = await startPlatform();
    const proxy = await startProxy({ routes: { 'platform.test:80': platform.port } });
    const http = client(proxy.url());

    // The way YouTube's resumable upload sends a chunk of the file.
    const chunk = randomBytes(3 * 1024 * 1024);
    const sent = await http.uploadChunk({ url: 'http://platform.test/upload/session-1', data: chunk, start: 0, total: chunk.length * 2, deadlineMs: 20_000 });
    expect(sent.status).toBe(200);

    // A whole body as a stream with a known length (an image, a part of a LinkedIn video).
    const file = randomBytes(2 * 1024 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < file.length; at += 256 * 1024) controller.enqueue(file.subarray(at, at + 256 * 1024));
        controller.close();
      },
    });
    expect((await http.uploadStream({ url: 'http://platform.test/upload/file', stream, length: file.length, deadlineMs: 20_000 })).status).toBe(200);

    const [first, second] = platform.seen;
    expect(first).toMatchObject({ method: 'PUT', url: '/upload/session-1', bytes: chunk.length, sha256: createHash('sha256').update(chunk).digest('hex') });
    expect(first?.headers['content-range']).toBe(`bytes 0-${chunk.length - 1}/${chunk.length * 2}`);
    expect(second).toMatchObject({ method: 'PUT', url: '/upload/file', bytes: file.length, sha256: createHash('sha256').update(file).digest('hex') });
    expect(proxy.connects.length).toBeGreaterThanOrEqual(1);
  });

  it('skip the proxy for a destination on this machine (loopback)', async () => {
    const platform = await startPlatform();
    // The proxy is dead: only a request that does not use it can succeed.
    const http = client(`http://127.0.0.1:${await closedPort()}`);
    const res = await http.get(`http://127.0.0.1:${platform.port}/local`, { deadlineMs: 5000 });
    expect(res.status).toBe(200);
    expect(platform.seen).toHaveLength(1);
  });
});

describe('a proxy that cannot be used', () => {
  it('fails the request as not sent and never sends it directly', async () => {
    const http = client(`http://127.0.0.1:${await closedPort()}`);
    const err = await http.post('http://platform.test/v1/posts', { json: { a: 1 }, deadlineMs: 5000 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpTransportError);
    // Not "ENOTFOUND" for platform.test, which is what a direct attempt would have produced.
    expect(err).toMatchObject({ sent: 'no', phase: 'connect', code: 'EPROXY_UNREACHABLE' });
  });

  it('is a wrong login: not sent, said plainly, and the login is not in the words', async () => {
    const platform = await startPlatform();
    const proxy = await startProxy({ login: { user: 'cloudy', password: 'right' }, routes: { 'platform.test:80': platform.port } });
    const err = await client(proxy.url('cloudy:S3cretWrong@')).post('http://platform.test/x', { deadlineMs: 5000 }).catch((e: unknown) => e);
    expect(err).toMatchObject({ sent: 'no', phase: 'connect', code: 'EPROXY_AUTH' });
    expect((err as Error).message).toContain('407');
    expect(platform.seen).toHaveLength(0);
  });

  it('is a proxy that refuses the destination: not sent, with the proxy\'s status', async () => {
    const forbidden = await startProxy({ answer: 403 });
    await expect(client(forbidden.url()).post('http://platform.test/x', { deadlineMs: 5000 })).rejects.toMatchObject({ sent: 'no', code: 'EPROXY_REFUSED', message: expect.stringContaining('403') });
    // A destination the proxy cannot reach is a 502 from it.
    const unknown = await startProxy({ routes: {} });
    await expect(client(unknown.url()).post('http://platform.test/x', { deadlineMs: 5000 })).rejects.toMatchObject({ sent: 'no', code: 'EPROXY_REFUSED', message: expect.stringContaining('502') });
  });

  it('is a proxy that hangs up after the tunnel is open: maybe sent, like any connection lost mid-request', async () => {
    const platform = await startPlatform();
    const proxy = await startProxy({ routes: { 'platform.test:80': platform.port }, hangUpAfterTunnel: true });
    const err = await client(proxy.url()).post('http://platform.test/x', { json: { a: 1 }, deadlineMs: 5000 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpTransportError);
    expect(err).toMatchObject({ sent: 'maybe', phase: 'send' });
    expect((err as HttpTransportError).code?.startsWith('EPROXY')).toBe(false);
    expect(platform.seen).toHaveLength(0);
  });

  it('is tried again for a GET, twice at most, and never for a POST (the engine decides)', async () => {
    const proxy = await startProxy({ routes: {} });
    const http = client(proxy.url());
    await expect(http.get('http://platform.test/x', { deadlineMs: 5000 })).rejects.toMatchObject({ code: 'EPROXY_REFUSED' });
    expect(proxy.connects).toHaveLength(3);
    proxy.connects.length = 0;
    await expect(http.post('http://platform.test/x', { deadlineMs: 5000 })).rejects.toMatchObject({ code: 'EPROXY_REFUSED' });
    await expect(http.put('http://platform.test/x', { body: 'x', deadlineMs: 5000 })).rejects.toMatchObject({ code: 'EPROXY_REFUSED' });
    expect(proxy.connects).toHaveLength(2);
  });
});

describe('the proxy login', () => {
  it('is in no error, no cause and no log line, whatever fails', async () => {
    const secret = 'S3cretPw-9f3a';
    const written: string[] = [];
    const destination = new Writable({
      write(chunk: Buffer, _enc, cb) {
        written.push(chunk.toString());
        cb();
      },
    });
    const log = createLogger({ level: 'trace', destination });
    const platform = await startPlatform();
    const login = { user: 'cloudy', password: secret };
    const good = await startProxy({ login, routes: { 'platform.test:80': platform.port } });
    const wrong = await startProxy({ login: { user: 'cloudy', password: 'other' } });
    const dead = `http://cloudy:${secret}@127.0.0.1:${await closedPort()}`;
    const hangsUp = await startProxy({ routes: { 'platform.test:80': platform.port }, hangUpAfterTunnel: true });

    const errors: unknown[] = [];
    for (const url of [good.url(`cloudy:${secret}@`), wrong.url(`cloudy:${secret}@`), dead, hangsUp.url(`cloudy:${secret}@`)]) {
      const http = client(url, { log });
      await http.post('http://platform.test/x', { json: { a: 1 }, deadlineMs: 5000, op: 'test.post' }).catch((e: unknown) => errors.push(e));
      await http.get('http://platform.test/x', { deadlineMs: 5000, op: 'test.get' }).catch((e: unknown) => errors.push(e));
    }

    const everything = [...written];
    for (const e of errors) {
      for (let cause: unknown = e, i = 0; cause && i < 6; i++, cause = (cause as { cause?: unknown }).cause) {
        everything.push(String((cause as Error).message ?? ''), String((cause as Error).stack ?? ''));
      }
    }
    expect(written.length).toBeGreaterThan(0);
    for (const forbidden of [secret, encodeURIComponent(secret), Buffer.from(`cloudy:${secret}`).toString('base64')]) {
      expect(everything.join('\n')).not.toContain(forbidden);
    }
  });
});

describe('the proxy address', () => {
  it('says host and port, never the login', () => {
    expect(parseProxyUrl('http://user:S3cret@us.proxy.test:8080').label).toBe('us.proxy.test:8080');
    expect(parseProxyUrl('http://us.proxy.test').label).toBe('us.proxy.test:80');
    expect(parseProxyUrl('https://user:pw@us.proxy.test').label).toBe('us.proxy.test:443');
    expect(new HttpClient({ proxyUrl: 'http://user:S3cret@us.proxy.test:8080', fetch: async () => new Response('{}') }).proxyLabel).toBe('us.proxy.test:8080');
    expect(new HttpClient().proxyLabel).toBeNull();
  });

  it('is checked, and a problem is described without repeating the address', () => {
    for (const ok of ['http://u:p@host:8080', 'https://host:443', 'http://u:p%40ss@10.0.0.1:3128/', 'http://host']) expect(proxyUrlProblem(ok), ok).toBeNull();
    const bad = [
      'socks5://u:S3cret@host:1080',
      'ftp://u:S3cret@host:21',
      'host:8080',
      'not a url S3cret',
      'http://u:S3cret@host:8080/path',
      'http://u:S3cret@host:8080?x=1',
      'http://u:S3cret#x@host:8080',
      // An https proxy's certificate is checked against its name, so an IP address cannot work.
      'https://u:S3cret@203.0.113.7:443',
      'https://u:S3cret@[2001:db8::1]:443',
    ];
    for (const value of bad) {
      const problem = proxyUrlProblem(value);
      expect(problem, value).not.toBeNull();
      expect(problem, value).not.toContain('S3cret');
      expect(() => new HttpClient({ proxyUrl: value })).toThrow(/outbound proxy address/);
      try {
        new HttpClient({ proxyUrl: value });
      } catch (err) {
        expect((err as Error).message).not.toContain('S3cret');
      }
    }
    expect(proxyUrlProblem('socks5://host:1080')).toMatch(/SOCKS/);
  });
});
