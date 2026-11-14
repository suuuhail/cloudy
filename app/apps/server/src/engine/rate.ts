/**
 * Rate buckets (engine.md §11.2). Bucket definitions come from the connector manifest; scope keys:
 *   chan:{channel}:{op}   app:{app_credential}:{op}   ip:{egress}:{platform}
 *
 * Window kinds:
 *   bucket    token bucket: `capacity` tokens, refilled evenly over `windowSeconds`;
 *   rolling   at most `capacity` uses in any `windowSeconds` (usage log in rate_usage);
 *   calendar  at most `capacity` uses per calendar window, reset at midnight in `resetTz`.
 *
 * `takeTokens` is all-or-nothing in the caller's transaction (rows locked in scope-key order, so
 * concurrent takers wait for one another instead of deadlocking). A refusal returns the earliest
 * time all buckets could serve. `blocked_until` (from Retry-After or reset headers) refuses until
 * it passes.
 *
 * `rate_bucket` and `rate_usage` hold no workspace: a scope key names a channel, an app credential
 * or the egress address, and an app or egress bucket is shared by every channel that uses it.
 */
import { fromZonedTime, toZonedTime } from 'date-fns-tz';
import type { RateBucketDef } from '@cloudclipp/shared';
import type { ChannelRow } from '../db/types';
import type { Connector } from '../connectors/sdk';
import type { EQueryable } from './db';

export const EGRESS_ID = 'local';

export interface BucketRef {
  scopeKey: string;
  def: RateBucketDef;
}

/** Buckets a commit on this channel takes one token from (every bucket the manifest declares). */
export function bucketsFor(connector: Connector, channel: Pick<ChannelRow, 'id' | 'app_credential_id' | 'connector_id'>): BucketRef[] {
  const out: BucketRef[] = [];
  for (const def of connector.manifest.rate) {
    if (def.scope === 'channel') out.push({ scopeKey: `chan:${channel.id}:${def.op}`, def });
    else if (def.scope === 'app') {
      if (channel.app_credential_id) out.push({ scopeKey: `app:${channel.app_credential_id}:${def.op}`, def });
    } else out.push({ scopeKey: `ip:${EGRESS_ID}:${channel.connector_id}:${def.op}`, def });
  }
  return out.sort((a, b) => (a.scopeKey < b.scopeKey ? -1 : a.scopeKey > b.scopeKey ? 1 : 0));
}

/** Start and end of the calendar window containing `now`. */
export function calendarWindow(now: Date, windowSeconds: number, resetTz: string | undefined): { start: Date; end: Date } {
  if (windowSeconds === 86_400) {
    const tz = resetTz ?? 'UTC';
    const z = toZonedTime(now, tz);
    const start = fromZonedTime(new Date(z.getFullYear(), z.getMonth(), z.getDate(), 0, 0, 0, 0), tz);
    const end = fromZonedTime(new Date(z.getFullYear(), z.getMonth(), z.getDate() + 1, 0, 0, 0, 0), tz);
    return { start, end };
  }
  const w = windowSeconds * 1000;
  const start = Math.floor(now.getTime() / w) * w;
  return { start: new Date(start), end: new Date(start + w) };
}

export type TakeResult = { ok: true } | { ok: false; retryAt: Date; scopeKey: string; reason: string };

interface BucketState {
  ref: BucketRef;
  row: { scope_key: string; capacity: number; tokens: number; refill_per_second: number; window_start: Date | null; used: number; blocked_until: Date | null };
  /** When this bucket could serve one token (now when available). */
  availableAt: Date;
  apply: () => Promise<void>;
}

/**
 * Tokens per second of a token bucket. `refill_per_second` is DECIMAL(20,9), so the rate comes back
 * rounded (2 per 60 s reads 0.033333333, and the next token would be due a millisecond late). When
 * the stored rate is the manifest's rate, as far as nine decimals can say, the exact quotient is
 * used; a stored rate that really differs is used as it is.
 */
function refillRate(stored: number, def: RateBucketDef, capacity: number, window: number): number {
  if (!(stored > 0)) return capacity / window;
  const exact = def.capacity / window;
  return Math.abs(stored - exact) <= 1e-9 ? exact : stored;
}

/**
 * Creates the missing bucket rows. An existing row is left as it is: the no-op
 * `ON DUPLICATE KEY UPDATE` takes the row's exclusive lock at once, where a refused plain insert
 * would leave a shared lock that two takers then both try to upgrade (a deadlock). Never
 * INSERT IGNORE: it would also swallow a failed CHECK and leave the bucket unenforced.
 */
async function ensureRows(db: EQueryable, refs: readonly BucketRef[], now: Date): Promise<void> {
  if (!refs.length) return;
  await db
    .insertInto('rate_bucket')
    .values(
      refs.map((r) => {
        const window = r.def.windowSeconds ?? 86_400;
        return {
          scope_key: r.scopeKey,
          capacity: r.def.capacity,
          tokens: r.def.capacity,
          refill_per_second: r.def.kind === 'bucket' ? r.def.capacity / window : 0,
          window_kind: r.def.kind,
          window_seconds: window,
          window_start: now,
          used: 0,
        };
      }),
    )
    .onDuplicateKeyUpdate((eb) => ({ scope_key: eb.ref('scope_key') }))
    .execute();
}

async function evaluate(db: EQueryable, refs: readonly BucketRef[], now: Date): Promise<BucketState[]> {
  if (!refs.length) return [];
  const keys = refs.map((r) => r.scopeKey);
  // Lock first (through rate_bucket_scope_uq, in key order); insert only on the first use of a
  // bucket, then lock again. The usual take is one locking read plus the token updates.
  const lockRows = () =>
    db
      .selectFrom('rate_bucket')
      .select(['scope_key', 'capacity', 'tokens', 'refill_per_second', 'window_start', 'used', 'blocked_until'])
      .where('scope_key', 'in', keys)
      .orderBy('scope_key')
      .forUpdate()
      .execute();
  let rows = await lockRows();
  if (rows.length < new Set(keys).size) {
    const have = new Set(rows.map((r) => r.scope_key));
    await ensureRows(
      db,
      refs.filter((r) => !have.has(r.scopeKey)),
      now,
    );
    rows = await lockRows();
  }
  const out: BucketState[] = [];
  for (const ref of refs) {
    const row = rows.find((r) => r.scope_key === ref.scopeKey);
    if (!row) continue;
    const capacity = Number(row.capacity);
    const window = ref.def.windowSeconds ?? 86_400;
    let availableAt = now;
    let apply: () => Promise<void>;
    if (ref.def.kind === 'bucket') {
      const rate = refillRate(Number(row.refill_per_second), ref.def, capacity, window);
      const last = row.window_start ?? now;
      const elapsed = Math.max(0, (now.getTime() - last.getTime()) / 1000);
      const tokens = Math.min(capacity, Number(row.tokens) + elapsed * rate);
      if (tokens < 1) availableAt = new Date(now.getTime() + Math.ceil(((1 - tokens) / rate) * 1000));
      apply = async () => {
        await db.updateTable('rate_bucket').set({ tokens: tokens - 1, window_start: now }).where('scope_key', '=', ref.scopeKey).execute();
      };
    } else if (ref.def.kind === 'rolling') {
      const since = new Date(now.getTime() - window * 1000);
      const uses = await db
        .selectFrom('rate_usage')
        .select('at')
        .where('scope_key', '=', ref.scopeKey)
        .where('at', '>', since)
        .orderBy('at')
        .execute();
      if (uses.length >= capacity) {
        const idx = uses.length - capacity;
        const oldest = uses[idx]?.at ?? now;
        availableAt = new Date(oldest.getTime() + window * 1000 + 1);
      }
      apply = async () => {
        await db.insertInto('rate_usage').values({ scope_key: ref.scopeKey, at: now }).execute();
        await db.updateTable('rate_bucket').set({ used: uses.length + 1, window_start: since }).where('scope_key', '=', ref.scopeKey).execute();
      };
    } else {
      const { start, end } = calendarWindow(now, window, ref.def.resetTz);
      const used = row.window_start && row.window_start.getTime() >= start.getTime() ? Number(row.used) : 0;
      if (used >= capacity) availableAt = end;
      apply = async () => {
        await db.updateTable('rate_bucket').set({ used: used + 1, window_start: start }).where('scope_key', '=', ref.scopeKey).execute();
      };
    }
    if (row.blocked_until && row.blocked_until.getTime() > now.getTime() && row.blocked_until.getTime() > availableAt.getTime()) {
      availableAt = row.blocked_until;
    }
    out.push({ ref, row: { ...row, capacity, tokens: Number(row.tokens), refill_per_second: Number(row.refill_per_second), used: Number(row.used) }, availableAt, apply });
  }
  return out;
}

/** Takes one token from every bucket, or none (engine.md §8 step 2). Call inside a transaction. */
export async function takeTokens(db: EQueryable, refs: readonly BucketRef[], now: Date): Promise<TakeResult> {
  const states = await evaluate(db, refs, now);
  const refused = states.filter((s) => s.availableAt.getTime() > now.getTime());
  if (refused.length) {
    const worst = refused.reduce((a, b) => (b.availableAt.getTime() > a.availableAt.getTime() ? b : a));
    const blocked = worst.row.blocked_until && worst.row.blocked_until.getTime() >= worst.availableAt.getTime();
    return {
      ok: false,
      retryAt: worst.availableAt,
      scopeKey: worst.ref.scopeKey,
      reason: blocked ? `The platform asked to wait (rate limit on ${worst.ref.def.op}).` : `Rate limit reached (${worst.ref.def.op}: ${worst.ref.def.capacity} per ${worst.ref.def.kind} window).`,
    };
  }
  for (const s of states) await s.apply();
  return { ok: true };
}

/** Sets `blocked_until` on buckets (Retry-After / reset headers). Never shortens an existing block. */
export async function blockBuckets(db: EQueryable, refs: readonly BucketRef[], until: Date, now: Date): Promise<void> {
  if (!refs.length) return;
  await ensureRows(db, refs, now);
  for (const r of refs) {
    await db
      .updateTable('rate_bucket')
      .set({ blocked_until: until })
      .where('scope_key', '=', r.scopeKey)
      .where((eb) => eb.or([eb('blocked_until', 'is', null), eb('blocked_until', '<', until)]))
      .execute();
  }
}

/** Live capacity from the platform (e.g. a "remaining publishes" endpoint) overrides the manifest. */
export async function applyLiveCapacity(db: EQueryable, ref: BucketRef, capacity: number, now: Date): Promise<void> {
  await ensureRows(db, [ref], now);
  await db.updateTable('rate_bucket').set({ capacity: Math.max(0, Math.floor(capacity)) }).where('scope_key', '=', ref.scopeKey).execute();
}

/** Tokens a bucket could serve at `at` (quota forecast for prechecks). Read-only. */
export async function forecastAvailable(db: EQueryable, ref: BucketRef, now: Date, at: Date): Promise<number> {
  const row = await db.selectFrom('rate_bucket').selectAll().where('scope_key', '=', ref.scopeKey).executeTakeFirst();
  const capacity = row ? Number(row.capacity) : ref.def.capacity;
  const window = ref.def.windowSeconds ?? 86_400;
  if (!row) return capacity;
  if (ref.def.kind === 'bucket') {
    const rate = refillRate(Number(row.refill_per_second), ref.def, capacity, window);
    const last = row.window_start ?? now;
    return Math.min(capacity, Number(row.tokens) + Math.max(0, (at.getTime() - last.getTime()) / 1000) * rate);
  }
  if (ref.def.kind === 'rolling') {
    const since = new Date(at.getTime() - window * 1000);
    const r = await db.selectFrom('rate_usage').select((eb) => eb.fn.countAll<number>().as('n')).where('scope_key', '=', ref.scopeKey).where('at', '>', since).executeTakeFirst();
    return capacity - Number(r?.n ?? 0);
  }
  const { start } = calendarWindow(at, window, ref.def.resetTz);
  const used = row.window_start && row.window_start.getTime() >= start.getTime() ? Number(row.used) : 0;
  return capacity - used;
}
