/**
 * HTTP serving of media bytes, shared by the media listener (`GET`/`HEAD /m/:token`) and the
 * authenticated preview route (`GET /api/media/:id/content`): single byte ranges (RFC 9110 §14),
 * HEAD without a body, correct Content-Type / Content-Length, ETag.
 */
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { MediaRef } from '../connectors/sdk';
import { RangeNotSatisfiableError } from './errors';

export type ParsedRange = { kind: 'none' } | { kind: 'range'; start: number; end: number } | { kind: 'unsatisfiable' };

/**
 * Parses a `Range` header against a file size. Malformed headers and multi-range requests are
 * ignored (the full file is served, which RFC 9110 allows).
 */
export function parseRangeHeader(header: string | null | undefined, size: number): ParsedRange {
  if (!header) return { kind: 'none' };
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!m) return { kind: 'none' };
  const [, a = '', b = ''] = m;
  if (a === '' && b === '') return { kind: 'none' };
  if (a === '') {
    const suffix = Number(b);
    if (!Number.isSafeInteger(suffix)) return { kind: 'none' };
    if (suffix === 0 || size === 0) return { kind: 'unsatisfiable' };
    return { kind: 'range', start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(a);
  const end = b === '' ? size - 1 : Number(b);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return { kind: 'none' };
  if (start >= size) return { kind: 'unsatisfiable' };
  // "last-pos < first-pos" makes the range invalid: ignore the header (RFC 9110 §14.1.1).
  if (b !== '' && end < start) return { kind: 'none' };
  return { kind: 'range', start, end: Math.min(end, size - 1) };
}

/** Clamps an inclusive range for a stream request; throws RangeNotSatisfiableError. */
export function normalizeRange(range: { start: number; end?: number }, size: number): { start: number; end: number } {
  if (!Number.isSafeInteger(range.start) || range.start < 0 || range.start >= size) throw new RangeNotSatisfiableError(size);
  const end = range.end === undefined ? size - 1 : Math.min(range.end, size - 1);
  if (!Number.isSafeInteger(end) || end < range.start) throw new RangeNotSatisfiableError(size);
  return { start: range.start, end };
}

export interface MediaStat {
  size: number;
  mime: string;
  etag: string;
}

export interface MediaSource {
  stat(): Promise<MediaStat>;
  open(range?: { start: number; end: number }): Promise<Readable>;
}

export interface ServeOptions {
  method: string;
  rangeHeader: string | null | undefined;
  cacheControl: string;
  extraHeaders?: Record<string, string>;
}

/** Builds the HTTP response for one media file (200, 206, 416 or a HEAD of those). */
export async function serveMedia(source: MediaSource, opts: ServeOptions): Promise<Response> {
  const st = await source.stat();
  const base: Record<string, string> = {
    'accept-ranges': 'bytes',
    'cache-control': opts.cacheControl,
    etag: st.etag,
    'x-content-type-options': 'nosniff',
    ...(opts.extraHeaders ?? {}),
  };
  const range = parseRangeHeader(opts.rangeHeader, st.size);
  if (range.kind === 'unsatisfiable') {
    return new Response(null, { status: 416, headers: { ...base, 'content-range': `bytes */${st.size}` } });
  }
  const isHead = opts.method.toUpperCase() === 'HEAD';
  const headers: Record<string, string> = { ...base, 'content-type': st.mime };
  let status = 200;
  let r: { start: number; end: number } | undefined;
  if (range.kind === 'range') {
    r = { start: range.start, end: range.end };
    status = 206;
    headers['content-range'] = `bytes ${r.start}-${r.end}/${st.size}`;
    headers['content-length'] = String(r.end - r.start + 1);
  } else {
    headers['content-length'] = String(st.size);
  }
  if (isHead || st.size === 0) return new Response(null, { status, headers });
  const stream = await source.open(r);
  const body = Readable.toWeb(stream) as unknown as WebReadableStream<Uint8Array>;
  return new Response(body as unknown as ReadableStream<Uint8Array>, { status, headers });
}

/** Strong ETag of an asset or rendition. */
export function mediaEtag(ref: MediaRef, sha256OrVersion: string): string {
  return `"${ref.renditionId ? `r-${ref.renditionId}-${sha256OrVersion}` : sha256OrVersion}"`;
}
