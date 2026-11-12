import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from './api';

afterEach(() => vi.unstubAllGlobals());

function stubFetch(res: Response | Error) {
  const fn = vi.fn(async () => {
    if (res instanceof Error) throw res;
    return res;
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

describe('api client', () => {
  it('builds paths and query strings and validates the response', async () => {
    const fetchMock = stubFetch(new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const res = await api.listDeliveries({ query: { state: ['scheduled', 'ready'], channelId: undefined } });
    expect(res.items).toEqual([]);
    expect(fetchMock).toHaveBeenCalledWith('/api/deliveries?state=scheduled%2Cready', expect.objectContaining({ method: 'GET' }));
  });

  it('normalises problem+json errors', async () => {
    stubFetch(
      new Response(JSON.stringify({ type: 'about:blank', title: 'Invalid request', status: 400, errors: [{ path: 'timezone', message: 'Unknown IANA time zone' }] }), {
        status: 400,
        headers: { 'content-type': 'application/problem+json' },
      }),
    );
    const err = await api.patchWorkspace({ body: { timezone: 'Mars/Olympus' } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).fieldError('timezone')).toBe('Unknown IANA time zone');
  });

  it('normalises non-problem failures and network errors', async () => {
    stubFetch(new Response('<html>Bad gateway</html>', { status: 502, statusText: 'Bad Gateway', headers: { 'content-type': 'text/html' } }));
    const e1 = await api.getMe().catch((e: unknown) => e);
    expect(e1).toMatchObject({ status: 502, title: 'Bad Gateway' });

    stubFetch(new TypeError('Failed to fetch'));
    const e2 = await api.getMe().catch((e: unknown) => e);
    expect(e2).toMatchObject({ status: 0, title: 'Network error' });
  });

  it('rejects responses that do not match the schema', async () => {
    stubFetch(new Response(JSON.stringify({ nope: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
    await expect(api.getMe()).rejects.toMatchObject({ code: 'response_shape' });
  });
});
