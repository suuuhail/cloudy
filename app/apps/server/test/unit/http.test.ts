import { describe, expect, it } from 'vitest';
import {
  HttpClient,
  HttpTransportError,
  isBlockedAddress,
  OutboundAddressError,
  parseRangeEnd,
  parseRetryAfter,
  responseExcerpt,
  type FetchInit,
  type FetchLike,
} from '../../src/connectors/http';

type Step = Response | Error | ((init: FetchInit) => Promise<Response>);

function scripted(steps: Step[]) {
  const calls: { url: string; init: FetchInit }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const step = steps.shift();
    if (!step) throw new Error('no more scripted responses');
    if (step instanceof Error) throw step;
    if (typeof step === 'function') return step(init);
    return step;
  };
  return { fetch, calls };
}

const noSleep = async () => undefined;
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const connErr = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });

describe('HttpClient', () => {
  it('parses JSON and exposes headers', async () => {
    const { fetch, calls } = scripted([json(200, { id: '1' }, { location: 'https://up/1', 'retry-after': '5' })]);
    const http = new HttpClient({ fetch, sleep: noSleep });
    const res = await http.get('https://api.example.com/x', { deadlineMs: 1000, query: { a: 1, b: undefined } });
    expect(res.ok).toBe(true);
    expect(res.json).toEqual({ id: '1' });
    expect(res.location).toBe('https://up/1');
    expect(res.retryAfter).toBeInstanceOf(Date);
    expect(calls[0]?.url).toBe('https://api.example.com/x?a=1');
  });

  it('retries GET twice on 5xx and transport errors (250 ms, 1 s)', async () => {
    const sleeps: number[] = [];
    const { fetch, calls } = scripted([json(503, {}), connErr('ECONNRESET'), json(200, { ok: true })]);
    const http = new HttpClient({ fetch, sleep: async (ms) => void sleeps.push(ms) });
    const res = await http.get('https://api.example.com/x', { deadlineMs: 10_000 });
    expect(res.status).toBe(200);
    expect(res.attempts).toBe(3);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([250, 1000]);
  });

  it('never retries POST/PUT/PATCH/DELETE', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const { fetch, calls } = scripted([json(503, {}), json(200, {})]);
      const http = new HttpClient({ fetch, sleep: noSleep });
      const res = await http.request({ method, url: 'https://api.example.com/x', json: { a: 1 }, deadlineMs: 5000 });
      expect(res.status, method).toBe(503);
      expect(calls, method).toHaveLength(1);

      const t = scripted([connErr('ECONNRESET'), json(200, {})]);
      const http2 = new HttpClient({ fetch: t.fetch, sleep: noSleep });
      await expect(http2.request({ method, url: 'https://api.example.com/x', deadlineMs: 5000 })).rejects.toMatchObject({ sent: 'maybe' });
      expect(t.calls).toHaveLength(1);
    }
  });

  it('classifies transport failures as not sent or maybe sent', async () => {
    const http = (s: Step[]) => new HttpClient({ fetch: scripted(s).fetch, sleep: noSleep });
    await expect(http([connErr('ECONNREFUSED')]).post('https://a.example/x', { deadlineMs: 1000 })).rejects.toMatchObject({ sent: 'no', phase: 'connect' });
    await expect(http([connErr('ENOTFOUND')]).post('https://a.example/x', { deadlineMs: 1000 })).rejects.toMatchObject({ sent: 'no' });
    await expect(http([connErr('UND_ERR_SOCKET')]).post('https://a.example/x', { deadlineMs: 1000 })).rejects.toMatchObject({ sent: 'maybe', phase: 'send' });
  });

  it('enforces the deadline and reports a timeout as maybe sent', async () => {
    const hang: Step = (init) =>
      new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    const http = new HttpClient({ fetch: scripted([hang]).fetch, sleep: noSleep });
    const started = Date.now();
    const err = await http.post('https://a.example/x', { deadlineMs: 50 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpTransportError);
    expect(err).toMatchObject({ phase: 'timeout', sent: 'maybe' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('refuses a response body over the cap, as maybe sent, and never follows redirects', async () => {
    const big = 'x'.repeat(5000);
    // Declared size over the cap: refused before a byte is read.
    const declared = new HttpClient({ fetch: scripted([new Response(big, { status: 200, headers: { 'content-length': '5000' } })]).fetch, sleep: noSleep });
    await expect(declared.post('https://a.example/x', { deadlineMs: 1000, maxResponseBytes: 1000 })).rejects.toMatchObject({ sent: 'maybe', code: 'ERESPONSE_TOO_LARGE' });
    // No declared size (a stream): refused once the cap is passed.
    const streamed = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode(big));
          },
        }),
        { status: 200 },
      );
    const stream = new HttpClient({ fetch: scripted([streamed()]).fetch, sleep: noSleep });
    await expect(stream.post('https://a.example/x', { deadlineMs: 1000, maxResponseBytes: 20_000 })).rejects.toMatchObject({ sent: 'maybe', code: 'ERESPONSE_TOO_LARGE' });
    // A GET is not tried again: the answer would be as big the second time.
    const again = scripted([new Response(big, { status: 200, headers: { 'content-length': '5000' } }), new Response('{}', { status: 200 })]);
    await expect(new HttpClient({ fetch: again.fetch, sleep: noSleep }).get('https://a.example/x', { deadlineMs: 5000, maxResponseBytes: 1000 })).rejects.toMatchObject({ code: 'ERESPONSE_TOO_LARGE' });
    expect(again.calls).toHaveLength(1);
    // Under the cap, with a byte-order mark: read and parsed as before.
    const ok = new HttpClient({ fetch: scripted([new Response('﻿{"a":1}', { status: 200, headers: { 'content-type': 'application/json' } })]).fetch, sleep: noSleep });
    expect((await ok.get('https://a.example/x', { deadlineMs: 1000 })).json).toEqual({ a: 1 });
    // A redirect is handed back, not followed.
    const t = scripted([new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } })]);
    const res = await new HttpClient({ fetch: t.fetch, sleep: noSleep }).get('https://a.example/x', { deadlineMs: 1000 });
    expect(res.status).toBe(302);
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]?.init.redirect).toBe('manual');
  });

  it('sends form bodies and resumable upload headers', async () => {
    const { fetch, calls } = scripted([json(200, {}), new Response(null, { status: 308, headers: { range: 'bytes=0-262143' } }), new Response(null, { status: 308 })]);
    const http = new HttpClient({ fetch, sleep: noSleep });
    await http.post('https://oauth2.example/token', { form: { grant_type: 'refresh_token', refresh_token: 'r' }, deadlineMs: 1000 });
    expect(calls[0]?.init.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(calls[0]?.init.body).toBe('grant_type=refresh_token&refresh_token=r');

    const chunk = await http.uploadChunk({ url: 'https://up.example/s', data: new Uint8Array(262_144), start: 0, total: 1_000_000, deadlineMs: 1000 });
    expect(chunk.status).toBe(308);
    expect(calls[1]?.init.headers['content-range']).toBe('bytes 0-262143/1000000');
    expect(calls[1]?.init.headers['content-length']).toBe('262144');
    expect(parseRangeEnd(chunk.headers.get('range'))).toBe(262_143);

    await http.uploadStatus({ url: 'https://up.example/s', total: 1_000_000, deadlineMs: 1000 });
    expect(calls[2]?.init.headers['content-range']).toBe('bytes */1000000');
    expect(calls[2]?.init.headers['content-length']).toBe('0');
    expect(calls[2]?.init.method).toBe('PUT');
  });

  it('guards user-supplied URLs against non-public addresses', async () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
      expect(isBlockedAddress(a), a).toBe(true);
    }
    for (const a of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '142.250.0.1']) expect(isBlockedAddress(a), a).toBe(false);
    const { fetch, calls } = scripted([json(200, {})]);
    const http = new HttpClient({ fetch, sleep: noSleep });
    await expect(http.get('http://169.254.169.254/latest/meta-data', { deadlineMs: 1000, guard: 'public' })).rejects.toBeInstanceOf(OutboundAddressError);
    await expect(http.get('http://localhost:8787/api', { deadlineMs: 1000, guard: 'public' })).rejects.toMatchObject({ sent: 'no', phase: 'guard' });
    expect(calls).toHaveLength(0);
  });

  it('parses Retry-After and caps redacted excerpts at 2 KB', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    expect(parseRetryAfter('120', now)?.toISOString()).toBe('2026-01-01T00:02:00.000Z');
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:05:00 GMT', now)?.toISOString()).toBe('2026-01-01T00:05:00.000Z');
    expect(parseRetryAfter(null, now)).toBeNull();
    const ex = responseExcerpt({ text: `{"access_token":"secret","pad":"${'é'.repeat(3000)}"}` });
    expect(ex).toBeDefined();
    expect(Buffer.byteLength(ex ?? '', 'utf8')).toBeLessThanOrEqual(2048);
    expect(ex).not.toContain('secret');
  });
});
