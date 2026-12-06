/**
 * ADR 0021: the submit job lets Chrome run while a post only waits for its recheck (a delivery
 * `publishing` with an `unknown` attempt), because the recheck of every platform Cloudy posts to only
 * asks the platform. A connector whose recheck sends the post again with the same key (`native_key`,
 * today only the test sandbox) would run that resend beside Chrome: this test fails first, so the
 * rule is looked at again (src/submissions/store.ts, postingBusy).
 */
import { describe, expect, it } from 'vitest';
import { listConnectors } from '../../src/connectors/registry';

describe('a recheck only asks the platform (ADR 0021)', () => {
  it('no platform Cloudy posts to rechecks by sending the post again, and none chooses its recheck per channel', () => {
    const platforms = listConnectors({ sandboxEnabled: false });
    expect(platforms.length).toBeGreaterThan(0);
    for (const c of platforms) {
      expect(c.manifest.idempotency, `${c.manifest.id}: a recheck that sends again would run beside Chrome (ADR 0021)`).not.toBe('native_key');
      expect(c.idempotencyFor, `${c.manifest.id}: a per-channel recheck strategy needs ADR 0021 looked at again`).toBeUndefined();
    }
  });
});
