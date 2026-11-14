/**
 * Regression tests from the M1 review: job timeouts vs operation deadlines (engine.md §6: "The job's
 * timeout is longer than the longest operation deadline it runs").
 *
 *  R-TIMEOUT-1  A native-scheduling commit used to run inside a PREPARE job (1 h expiry) with the commit
 *               deadline (up to ~3 h for a large upload). It now runs in a COMMIT-phase job (see
 *               review-dispatch.test.ts R-CAP-1), whose timeout outlives the commit deadline.
 *  R-TIMEOUT-2  A `native_key` reconcile resends the commit with the commit deadline. Its timer lease and
 *               the reconcile job's expiry now outlive that resend, so the timer cannot fire a second
 *               resend while the first still runs.
 */
import { describe, expect, it } from 'vitest';
import { commitDeadlineMs, defaultEngineOptions } from '../../src/engine/config';
import { reconcileLeaseSeconds } from '../../src/engine/progress';
import { QUEUE_DEFINITIONS, QUEUE_NAMES } from '../../src/engine/queues';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

describe('job timeout vs operation deadline', () => {
  const opts = defaultEngineOptions();

  it('R-TIMEOUT-1: the commit job (which also runs native-scheduling commits) outlives the longest commit deadline', () => {
    const commitJobMs = (QUEUE_DEFINITIONS[QUEUE_NAMES.commit].expireInSeconds ?? 0) * 1000;
    for (const bytes of [0, 10 * MiB, 200 * MiB, 1 * GiB, 20 * GiB]) {
      const deadline = commitDeadlineMs(opts, bytes);
      expect(deadline, `${bytes} bytes`).toBeLessThan(commitJobMs);
      expect(deadline, `${bytes} bytes`).toBeLessThan(opts.commitJobTimeoutSeconds * 1000);
    }
  });

  it('R-TIMEOUT-2: a native_key reconcile resend never outlives its timer lease or its reconcile job', () => {
    const reconcileJobMs = (QUEUE_DEFINITIONS[QUEUE_NAMES.reconcile].expireInSeconds ?? 0) * 1000;
    for (const bytes of [0, 10 * MiB, 200 * MiB, 1 * GiB]) {
      const deadline = commitDeadlineMs(opts, bytes);
      const leaseMs = reconcileLeaseSeconds(opts, 'native_key', bytes) * 1000;
      expect(deadline, `${bytes} bytes`).toBeLessThan(leaseMs);
      expect(deadline, `${bytes} bytes`).toBeLessThan(reconcileJobMs);
    }
    // Strategies that only read keep the default lease.
    expect(reconcileLeaseSeconds(opts, 'lookup', 1 * GiB)).toBe(opts.timerLeaseSeconds);
    expect(reconcileLeaseSeconds(opts, 'container', 1 * GiB)).toBe(opts.timerLeaseSeconds);
  });

  it('every engine queue keeps queue-level retries off (engine.md §6)', () => {
    for (const [name, def] of Object.entries(QUEUE_DEFINITIONS)) expect(def.retryLimit, name).toBe(0);
  });
});
