/**
 * The one address the HTTP client answers inside the program: the Sandbox's (ADR 0023 §7).
 * What must hold:
 *   - it never touches the network, and never the outbound proxy (a Sandbox post must not leave
 *     through the proxy that real posts use);
 *   - it answers that one address only, and never a URL that comes from a user;
 *   - a program that does not run the Sandbox sends nothing at all: the name can never exist.
 */
import { createServer, type AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { HttpClient, HttpTransportError, OutboundAddressError, type FetchLike } from '../../src/connectors/http';
import { SANDBOX_BASE_URL, SANDBOX_ORIGIN } from '../../src/connectors/sandbox/api';

const noSleep = async () => undefined;

/** A Sandbox that only notes what it was asked. */
function local() {
  const seen: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    seen.push(`${init.method} ${url}`);
    return Response.json({ from: 'this program' }) as unknown as Awaited<ReturnType<FetchLike>>;
  };
  return { seen, address: { origin: SANDBOX_ORIGIN, fetch } };
}

/** An address of this machine that nothing listens on. */
async function closedAddress(): Promise<string> {
  const s = createServer();
  const port = await new Promise<number>((resolve) => s.listen(0, '127.0.0.1', () => resolve((s.address() as AddressInfo).port)));
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

const failure = (p: Promise<unknown>): Promise<unknown> => p.then(() => null, (e: unknown) => e);

describe('the Sandbox’s address in the HTTP client', () => {
  it('is answered inside the program, also with a proxy that cannot be reached', async () => {
    const { seen, address } = local();
    // Nothing listens at the proxy's address, so any use of it would fail.
    for (const http of [new HttpClient({ local: address, sleep: noSleep }), new HttpClient({ local: address, proxyUrl: await closedAddress(), sleep: noSleep })]) {
      const res = await http.request({ method: 'POST', url: `${SANDBOX_BASE_URL}/v1/x`, op: 'test', deadlineMs: 2_000, json: { a: 1 } });
      expect(res.json).toEqual({ from: 'this program' });
      await http.close();
    }
    expect(seen).toEqual([`POST ${SANDBOX_BASE_URL}/v1/x`, `POST ${SANDBOX_BASE_URL}/v1/x`]);
  });

  it('is that one address only: another scheme, port or name is not answered here', async () => {
    const { seen, address } = local();
    const http = new HttpClient({ local: address, sleep: noSleep });
    for (const url of ['https://sandbox.invalid/sandbox-platform/v1/x', 'http://sandbox.invalid:8080/v1/x', 'http://other.sandbox.invalid/v1/x', `${await closedAddress()}/sandbox-platform/v1/x`]) {
      const err = await failure(http.request({ method: 'GET', url, op: 'test', deadlineMs: 2_000 }));
      expect(err, url).toBeInstanceOf(HttpTransportError);
      expect((err as HttpTransportError).sent, url).toBe('no');
    }
    expect(seen).toEqual([]);
    await http.close();
  });

  it('is never answered for an address that comes from a user', async () => {
    const { seen, address } = local();
    const http = new HttpClient({ local: address, sleep: noSleep });
    const err = await failure(http.request({ method: 'GET', url: `${SANDBOX_BASE_URL}/v1/x`, op: 'test', deadlineMs: 2_000, guard: 'public' }));
    expect(err instanceof HttpTransportError || err instanceof OutboundAddressError).toBe(true);
    expect(seen).toEqual([]);
    await http.close();
  });

  it('fails at once as "not sent" in a program without the Sandbox, with or without a proxy', async () => {
    for (const http of [new HttpClient({ sleep: noSleep }), new HttpClient({ proxyUrl: await closedAddress(), sleep: noSleep })]) {
      const err = await failure(http.request({ method: 'POST', url: `${SANDBOX_BASE_URL}/v1/x`, op: 'test', deadlineMs: 2_000, json: {} }));
      expect(err).toBeInstanceOf(HttpTransportError);
      // Before the proxy was even asked: the reason is the name, not the proxy.
      expect(err).toMatchObject({ sent: 'no', phase: 'connect', code: 'ENOTFOUND' });
      await http.close();
    }
  });
});
