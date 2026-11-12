/**
 * Regression test from the M1 review (F1): platforms/youtube.md §3 ("Scheduled + public -> native scheduling", step 4):
 *   "At due_at + 120 s, verify checks status.privacyStatus == "public". If so -> published;
 *    otherwise -> needs_review."
 *
 * The YouTube connector's verify() used to map a video that is still `private` (no publishAt any
 * more, e.g. YouTube kept an unverified project's upload private) to a plain `{ status: 'live' }`,
 * and the engine's native verify turned that into `published`. verify() now reports `public: false`
 * for a video that exists but is not public, and the native verify (engine/verify.ts) only accepts a
 * publicly visible post: otherwise it retries a few times, then needs_review.
 *
 * Engine path: a Sandbox variant that schedules natively, whose read-back is the real YouTube
 * connector's verify() against a fake Google API (googleapis.com routed to a FakePlatform).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sandboxConnector } from '../../src/connectors/sandbox/index';
import type { Connector } from '../../src/connectors/sdk';
import { youtubeConnector } from '../../src/connectors/youtube/index';
import type { FetchLike } from '../../src/connectors/http';
import type { ConnectorEngineExtras } from '../../src/engine/connector-extras';
import { FakePlatform, testCtx } from '../connectors/fake-platform';
import { useTestDatabase } from '../helpers/db';
import { createHarness, deliveryRow, newPiece, ownerWorkspace, runFor, sandboxChannel, target, type Harness } from '../engine/harness';

const google = new FakePlatform();
// Long after due time the video is still private and YouTube no longer reports a publishAt.
google.on('GET', '/youtube/v3/videos', (call) => ({
  json: { items: [{ id: call.url.searchParams.get('id'), status: { uploadStatus: 'processed', privacyStatus: 'private' }, processingDetails: { processingStatus: 'succeeded' } }] },
}));

describe('youtube verify (connector level)', () => {
  it('a still-private video exists but is reported as not public', async () => {
    const ctx = testCtx({ fp: google, connectorId: 'youtube', externalId: 'UCx' });
    const r = await youtubeConnector.verify?.(ctx, 'vid-1');
    // For a natively scheduled (public) upload this must not count as published.
    expect(r).toMatchObject({ public: false });
  });
});

describe('native scheduling end to end with the YouTube read-back', () => {
  const tdb = useTestDatabase({ queues: true, workerMax: 8, appMax: 4 });
  let h: Harness;
  const nativeWithYoutubeVerify = {
    ...sandboxConnector,
    manifest: { ...sandboxConnector.manifest, capabilities: { ...sandboxConnector.manifest.capabilities, nativeSchedule: true }, prepareLeadSeconds: () => 600 },
    nativeScheduleApplies: () => true,
    verify: (ctx: Parameters<NonNullable<Connector['verify']>>[0], id: string) => (youtubeConnector.verify as NonNullable<Connector['verify']>)(ctx, id),
  } as unknown as Connector & ConnectorEngineExtras;

  beforeAll(async () => {
    h = await createHarness(tdb(), {
      connectors: { sandbox: nativeWithYoutubeVerify as Connector },
      wrapFetch: (inner: FetchLike): FetchLike => (url, init) => (url.startsWith('https://www.googleapis.com/') ? google.fetch(url, init) : inner(url, init)),
    });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('a natively scheduled post that is still private at due + 2 min ends in needs_review, not published', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'native_key' });
    const due = new Date(h.clock.t + 30 * 60_000);
    const { deliveryIds } = await newPiece(h, owner, { targets: [target(ch)], schedule: { mode: 'at', at: due.toISOString() } });
    const id = deliveryIds[0] as string;
    await runFor(h, 21 * 60_000, 60_000);
    expect((await deliveryRow(h, id)).platform_scheduled).toBe(true);
    await runFor(h, 12 * 60_000, 60_000);
    const d = await deliveryRow(h, id);
    expect(google.callsTo('GET', '/youtube/v3/videos').length).toBeGreaterThan(0);
    expect({ state: d.state, verification: d.verification }).toEqual({ state: 'needs_review', verification: 'pending' });
  });
});
