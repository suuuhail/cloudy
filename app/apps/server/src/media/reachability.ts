/**
 * Public media URL reachability (first-run.md §10, §12; engine.md §5 pre-due checks): the server
 * checks, through the public base (`MEDIA_PUBLIC_URL`, usually a tunnel), that the media listener
 * answers. Every listener response carries `x-cloudclipp-media: 1`, so a tunnel that answers on its
 * own (502/530 pages, another app) is not mistaken for ours.
 */
export const MEDIA_LISTENER_HEADER = 'x-cloudclipp-media';

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface ReachabilityResult {
  ok: boolean;
  /** HTTP status, or null when nothing answered. */
  status: number | null;
  detail: string;
}

function describeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'the public media URL';
  }
}

async function head(url: string, fetchImpl: FetchLike, timeoutMs: number): Promise<Response> {
  return fetchImpl(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
}

/**
 * HEAD on a signed media URL (`MEDIA_PUBLIC_URL/m/:token`): reachable when our listener answers
 * 200/206. The URL itself is never logged or returned (it carries a token).
 */
export async function checkSignedMediaUrl(url: string, opts: { fetch?: FetchLike; timeoutMs?: number } = {}): Promise<ReachabilityResult> {
  const host = describeHost(url);
  try {
    const res = await head(url, opts.fetch ?? fetch, opts.timeoutMs ?? 10_000);
    await res.body?.cancel().catch(() => undefined);
    const ours = res.headers.get(MEDIA_LISTENER_HEADER) === '1';
    if ((res.status === 200 || res.status === 206) && ours) return { ok: true, status: res.status, detail: `${host} serves the media file.` };
    if (!ours) return { ok: false, status: res.status, detail: `${host} answered ${res.status}, but not from the CloudClipp media listener. Is the tunnel pointing at MEDIA_PORT?` };
    return { ok: false, status: res.status, detail: `The media listener answered ${res.status} through ${host}.` };
  } catch {
    return { ok: false, status: null, detail: `${host} is not reachable. Is the tunnel running?` };
  }
}

/**
 * Checks that the public base reaches our media listener (no token needed): a HEAD on a path that
 * cannot exist must come back 404 with our marker header. For the doctor and Settings "Test public
 * access".
 */
export async function checkMediaListenerReachable(publicBase: string, opts: { fetch?: FetchLike; timeoutMs?: number } = {}): Promise<ReachabilityResult> {
  const host = describeHost(publicBase);
  try {
    const res = await head(`${publicBase.replace(/\/+$/, '')}/m/reachability-check`, opts.fetch ?? fetch, opts.timeoutMs ?? 10_000);
    await res.body?.cancel().catch(() => undefined);
    if (res.headers.get(MEDIA_LISTENER_HEADER) === '1') return { ok: true, status: res.status, detail: `${host} reaches the media listener.` };
    return { ok: false, status: res.status, detail: `${host} answered ${res.status}, but not from the CloudClipp media listener. Is the tunnel pointing at MEDIA_PORT?` };
  } catch {
    return { ok: false, status: null, detail: `${host} is not reachable. Is the tunnel running?` };
  }
}
