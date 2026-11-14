/**
 * The media listener on MEDIA_PORT (first-run.md §4, §8, §10): a second, separate Hono app that
 * serves ONLY `GET`/`HEAD /m/:token` (signed, expiring media; Range supported). Every other method
 * or path is 404, and so is an invalid, tampered or expired token (nothing is revealed about why).
 * This is the only port a tunnel may expose.
 *
 * Every response carries `x-cloudclipp-media: 1` so reachability checks can tell our listener from
 * a tunnel's own error pages (reachability.ts).
 */
import { Hono, type Context } from 'hono';
import type { Logger } from '../log';
import { isMediaError, MediaError } from './errors';
import { serveMedia, type MediaSource } from './http';
import type { MediaRef, MediaService } from './index';
import { MEDIA_LISTENER_HEADER } from './reachability';

export interface MediaListenerDeps {
  media: MediaService;
  log: Logger;
}

const COMMON_HEADERS: Readonly<Record<string, string>> = {
  [MEDIA_LISTENER_HEADER]: '1',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; sandbox",
  'cross-origin-resource-policy': 'cross-origin',
};

function notFound(): Response {
  return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...COMMON_HEADERS } });
}

/**
 * A MediaSource built from the MediaService interface only (works with any implementation): HEAD
 * and Range need the size and type before opening the file.
 */
export function mediaSourceFor(media: MediaService, workspaceId: string, ref: MediaRef): MediaSource {
  return {
    async stat() {
      const asset = await media.getAsset(workspaceId, ref.assetId);
      if (!asset || asset.status !== 'ready') throw notFoundError();
      if (!ref.renditionId) return { size: asset.bytes, mime: asset.mime, etag: `"${asset.sha256 ?? asset.id}"` };
      const r = (await media.listRenditions(workspaceId, asset.id)).find((x) => x.id === ref.renditionId);
      if (!r || r.status !== 'ready' || r.bytes === null) throw notFoundError();
      return { size: r.bytes, mime: r.mime ?? 'application/octet-stream', etag: `"r-${r.id}-${r.updated_at.getTime()}"` };
    },
    async open(range) {
      return (await media.openStream(workspaceId, ref, range)).stream;
    },
  };
}

function notFoundError(): MediaError {
  return new MediaError('not_found', 'Media not found.');
}

/**
 * The `GET`/`HEAD /m/:token` handler. The media listener mounts it on its own port; on
 * Hostinger the main app mounts it at the same path (one address, docs/PLAN.md §3.4).
 */
export function signedMediaHandler(deps: MediaListenerDeps): (c: Context) => Promise<Response> {
  return async (c) => {
    const claims = deps.media.verifyToken(c.req.param('token') ?? '');
    if (!claims) return notFound();
    const ref: MediaRef = { assetId: claims.assetId, renditionId: claims.renditionId };
    try {
      return await serveMedia(mediaSourceFor(deps.media, claims.workspaceId, ref), {
        method: c.req.method,
        rangeHeader: c.req.header('range'),
        // Signed URLs are short-lived capabilities: never cache them in shared caches.
        cacheControl: 'private, no-store',
        extraHeaders: { ...COMMON_HEADERS, 'content-disposition': 'inline' },
      });
    } catch (err) {
      if (!(isMediaError(err) && err.code === 'not_found')) {
        deps.log.warn({ err, asset_id: claims.assetId }, 'signed media request failed');
      }
      return notFound();
    }
  };
}

export function createMediaListenerApp(deps: MediaListenerDeps): Hono {
  const app = new Hono();

  app.on(['GET', 'HEAD'], '/m/:token', signedMediaHandler(deps));

  // Nothing else exists on this port.
  app.all('*', () => notFound());
  app.notFound(() => notFound());
  app.onError((err) => {
    deps.log.warn({ err }, 'media listener error');
    return notFound();
  });
  return app;
}
