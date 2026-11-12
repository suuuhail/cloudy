/**
 * Access control for the test routes. The app is on the public internet and its checks reveal
 * server details and use CPU, so every /spike/api/* route needs the key from SPIKE_KEY.
 * The key travels only in the Authorization header, never in a URL.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';
import { sleep } from './data';

const MIN_KEY_LENGTH = 24;

/** Null when the key is usable, otherwise what is wrong with it. */
export function spikeKeyProblem(): string | null {
  const key = process.env.SPIKE_KEY ?? '';
  if (!key) return 'SPIKE_KEY is not set';
  if (key.length < MIN_KEY_LENGTH) return `SPIKE_KEY must be at least ${MIN_KEY_LENGTH} characters`;
  return null;
}

function sameSecret(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/** `keyOk` is set once a request has shown the right key. Error details are only given to such a caller. */
export type SpikeEnv = { Variables: { keyOk?: boolean } };

/** Fails closed: with no key configured, nothing behind this middleware is reachable. */
export const requireKey: MiddlewareHandler<SpikeEnv> = async (c, next) => {
  const problem = spikeKeyProblem();
  if (problem) {
    // No reason here: this answer goes to anyone. The reason is in the start-up line of the runtime log.
    return c.json({ error: 'not_configured', message: 'The access key is not set up. See the runtime log.' }, 503);
  }
  const header = c.req.header('authorization') ?? '';
  const given = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
  if (!given || !sameSecret(given, process.env.SPIKE_KEY ?? '')) {
    await sleep(400); // slows down guessing
    return c.json({ error: 'unauthorized', message: 'Send the access key as "Authorization: Bearer <key>".' }, 401);
  }
  c.set('keyOk', true);
  return next();
};
