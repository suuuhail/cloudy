/**
 * Verification (engine.md §12 and §5).
 *
 * After publishing: reads at +2 min and +24 h after acceptance (manifest verifyDelays). Missing ->
 * verification = vanished + delivery.vanished (state stays published: we did publish it); live ->
 * verified (and a missing permalink is filled in). Connectors without read-back -> unverifiable.
 *
 * Native scheduling: at due + delay a read confirms the platform published the scheduled post
 * (ready -> publishing -> published). If it is not live -> needs_review.
 */
import type { Logger } from 'pino';
import { ConnectorError, type VerifyResult } from '../connectors/sdk';
import type { Trx } from '../db/index';
import { emitEvent } from '../events/index';
import { addSeconds, backoffSeconds } from './config';
import type { EngineCore } from './core';
import { engineCtx } from './ctx';
import { engineTx, type EngineTimerRow } from './db';
import { rethrowCrash } from './hooks';
import { loadBundle, partIsLive, type DeliveryBundle } from './load';
import { cleanMessage, cleanPermalink } from './progress';
import { clearTimer, payloadNumber, payloadString, setTimer, claimMatches } from './timers';
import { lockDelivery, transition } from './transition';

export interface VerifyJob {
  deliveryId: string;
  /** The delivery's workspace (the timer row carries it): every statement names it. */
  workspaceId: string;
  timerId?: string;
  /** Claim token of the timer firing (from the dispatcher). */
  claim?: string;
}

export async function runVerify(core: EngineCore, job: VerifyJob): Promise<void> {
  const log = core.log.child({ delivery_id: job.deliveryId, phase: 'verify' });
  const timer = await core.db
    .selectFrom('engine_timer')
    .selectAll()
    .where('workspace_id', '=', job.workspaceId)
    .where('delivery_id', '=', job.deliveryId)
    .where('kind', '=', 'verify')
    .$if(job.timerId !== undefined, (q) => q.where('id', '=', job.timerId as string))
    .executeTakeFirst();
  if (!timer || !claimMatches(timer, job.claim)) return;
  const b = await loadBundle(core, job.workspaceId, job.deliveryId);
  if (!b) return;
  if (payloadString(timer.payload, 'mode') === 'native') await verifyNative(core, b, timer, log);
  else await verifyPublished(core, b, timer, log);
}

async function readPost(core: EngineCore, b: DeliveryBundle, platformId: string, log: Logger): Promise<VerifyResult | { status: 'error'; reason: string }> {
  if (!b.connector.verify) return { status: 'error', reason: 'no read-back' };
  try {
    const { ctx } = await engineCtx(core, b, core.opts.deadlines.statusReadMs, log);
    return await b.connector.verify(ctx, platformId);
  } catch (err) {
    rethrowCrash(err);
    return { status: 'error', reason: err instanceof ConnectorError ? err.userMessage : err instanceof Error ? err.message : 'error' };
  }
}

async function verifyNative(core: EngineCore, b: DeliveryBundle, timer: EngineTimerRow, log: Logger): Promise<void> {
  const now = core.now();
  const root = b.parts[0];
  if (b.delivery.state !== 'ready' || !b.delivery.platform_scheduled || !root || !partIsLive(root)) {
    await clearTimer(core.db, b.delivery.workspace_id, b.delivery.id, 'verify', timer.id);
    return;
  }
  const platformId = root.row.platform_id ?? root.attempts.find((a) => a.platform_id)?.platform_id ?? null;
  const read = platformId ? await readPost(core, b, platformId, log) : ({ status: 'missing', reason: 'no platform id recorded' } as const);
  // A natively scheduled post must be publicly visible at due + delay (platforms/youtube.md §3 step
  // 4: privacyStatus == "public", otherwise needs_review). One that exists but is private (with no
  // scheduled publish time any more) or unlisted is NOT published: a person decides now. One that is
  // still scheduled (`processing`) is read again a bounded number of times first.
  const notPublic = read.status === 'live' && 'public' in read && read.public === false;
  const r: VerifyResult | { status: 'error'; reason: string } = notPublic ? { status: 'missing', reason: read.reason ?? 'The post exists on the platform but is not public.' } : read;
  const retries = payloadNumber(timer.payload, 'retries');
  if (r.status === 'processing' || r.status === 'error') {
    if (retries < core.opts.nativeVerifyRetrySeconds.length) {
      await setTimer(core.db, {
        workspaceId: b.delivery.workspace_id,
        deliveryId: b.delivery.id,
        kind: 'verify',
        runAt: addSeconds(now, backoffSeconds(core.opts, core.opts.nativeVerifyRetrySeconds, retries)),
        payload: { ...timer.payload, retries: retries + 1 },
      });
      return;
    }
  }
  // Database work only (the platform read is done): run again after a lost deadlock or lock wait.
  await engineTx(core.db, async (trx) => {
    const d = await lockDelivery(trx, b.delivery.id, b.delivery.workspace_id);
    if (!d || d.state !== 'ready') return;
    await clearTimer(trx, d.workspace_id, d.id, 'verify', timer.id);
    await transition(trx, { delivery: d, to: 'publishing', trigger: 'claim_commit', actor: 'engine', reason: 'Due: confirming the post the platform scheduled.', anyPartLive: true, at: now, event: null });
    if (r.status === 'live') {
      const link = cleanPermalink(r.permalink);
      if (link && !root.row.permalink) {
        await trx.updateTable('part').set({ permalink: link }).where('workspace_id', '=', d.workspace_id).where('id', '=', root.row.id).execute();
        await trx.updateTable('attempt').set({ permalink: link }).where('workspace_id', '=', d.workspace_id).where('part_id', '=', root.row.id).where('outcome', 'in', ['accepted', 'reconciled_found']).where('permalink', 'is', null).execute();
      }
      await transition(trx, {
        delivery: d,
        to: 'published',
        trigger: 'all_parts_live',
        actor: 'engine',
        reason: 'The platform published the scheduled post.',
        anyPartLive: true,
        at: now,
        set: { published_at: now, verification: 'verified', retry_at: null },
        eventPayload: { platformId, permalink: link ?? root.row.permalink ?? null },
      });
      const delays = b.connector.manifest.verifyDelays.length ? b.connector.manifest.verifyDelays : core.opts.defaultVerifyDelaysSeconds;
      if (delays.length > 1) {
        await setTimer(trx, {
          workspaceId: d.workspace_id,
          deliveryId: d.id,
          kind: 'verify',
          runAt: addSeconds(d.due_at, delays[1] ?? 86_400),
          payload: { index: 1, mode: 'published', base: d.due_at.toISOString(), retries: 0 },
        });
      }
    } else {
      const reason =
        cleanMessage(
          notPublic
            ? `The scheduled post exists on the platform but is not public at the due time (${'reason' in r && r.reason ? r.reason : 'not public'}). Check it there and tell us.`
            : `The platform did not publish the scheduled post at the due time (${r.status}${'reason' in r && r.reason ? `: ${r.reason}` : ''}).`,
        ) ?? 'The scheduled post is not live.';
      await transition(trx, { delivery: d, to: 'needs_review', trigger: 'outcome_undeterminable', actor: 'engine', reason, anyPartLive: true, at: now, set: { retry_at: null }, eventPayload: { platformId } });
    }
  });
}

async function verifyPublished(core: EngineCore, b: DeliveryBundle, timer: EngineTimerRow, log: Logger): Promise<void> {
  const now = core.now();
  const d0 = b.delivery;
  if ((d0.state !== 'published' && d0.state !== 'partially_published') || !b.connector.verify) {
    if (!b.connector.verify && d0.state === 'published' && d0.verification === 'pending') {
      await core.db.updateTable('delivery').set({ verification: 'unverifiable' }).where('workspace_id', '=', d0.workspace_id).where('id', '=', d0.id).execute();
    }
    await clearTimer(core.db, d0.workspace_id, d0.id, 'verify', timer.id);
    return;
  }
  const index = payloadNumber(timer.payload, 'index');
  const retries = payloadNumber(timer.payload, 'retries');
  const live = b.parts.filter((p) => partIsLive(p));
  const results: { partId: string; seq: number; platformId: string | null; r: VerifyResult | { status: 'error'; reason: string } }[] = [];
  for (const p of live) {
    const pid = p.row.platform_id ?? p.attempts.find((a) => a.platform_id)?.platform_id ?? null;
    if (!pid) continue;
    results.push({ partId: p.row.id, seq: p.row.seq, platformId: pid, r: await readPost(core, b, pid, log) });
  }
  const missing = results.filter((x) => x.r.status === 'missing');
  const waiting = results.filter((x) => x.r.status === 'processing' || x.r.status === 'error');

  if (!missing.length && waiting.length && retries < 3) {
    await setTimer(core.db, {
      workspaceId: d0.workspace_id,
      deliveryId: d0.id,
      kind: 'verify',
      runAt: addSeconds(now, backoffSeconds(core.opts, core.opts.nativeVerifyRetrySeconds, retries)),
      payload: { ...timer.payload, retries: retries + 1 },
    });
    return;
  }

  const delays = b.connector.manifest.verifyDelays.length ? b.connector.manifest.verifyDelays : core.opts.defaultVerifyDelaysSeconds;
  const baseRaw = payloadString(timer.payload, 'base');
  const base = baseRaw ? new Date(baseRaw) : (d0.published_at ?? now);
  // Database work only (the platform reads are done): run again after a lost deadlock or lock wait.
  await engineTx(core.db, async (trx) => {
    const d = await lockDelivery(trx, d0.id, d0.workspace_id);
    if (!d) return;
    for (const x of results) {
      if (x.r.status === 'live' && cleanPermalink(x.r.permalink)) {
        await trx.updateTable('part').set({ permalink: cleanPermalink(x.r.permalink) }).where('workspace_id', '=', d.workspace_id).where('id', '=', x.partId).where('permalink', 'is', null).execute();
        await trx.updateTable('attempt').set({ permalink: cleanPermalink(x.r.permalink) }).where('workspace_id', '=', d.workspace_id).where('part_id', '=', x.partId).where('outcome', 'in', ['accepted', 'reconciled_found']).where('permalink', 'is', null).execute();
      }
    }
    if (missing.length) {
      if (d.verification !== 'vanished') {
        await trx.updateTable('delivery').set({ verification: 'vanished' }).where('workspace_id', '=', d.workspace_id).where('id', '=', d.id).execute();
        const first = missing[0];
        await emitEvent(trx as unknown as Trx, {
          type: 'delivery.vanished',
          subjectKind: 'delivery',
          subjectId: d.id,
          workspaceId: d.workspace_id,
          payload: {
            deliveryId: d.id,
            channelId: d.channel_id,
            partSeq: first?.seq ?? 1,
            platformId: first?.platformId ?? null,
            reason: cleanMessage(first && 'reason' in first.r ? (first.r.reason ?? 'not found') : 'not found'),
            at: now.toISOString(),
          },
        });
      }
    } else if (!waiting.length && d.verification === 'pending') {
      await trx.updateTable('delivery').set({ verification: 'verified' }).where('workspace_id', '=', d.workspace_id).where('id', '=', d.id).execute();
      await emitEvent(trx as unknown as Trx, {
        type: 'delivery.verified',
        subjectKind: 'delivery',
        subjectId: d.id,
        workspaceId: d.workspace_id,
        payload: { deliveryId: d.id, channelId: d.channel_id, at: now.toISOString() },
      });
    }
    const next = delays[index + 1];
    if (next !== undefined && d.verification !== 'vanished' && !missing.length) {
      await setTimer(trx, { workspaceId: d.workspace_id, deliveryId: d.id, kind: 'verify', runAt: addSeconds(base, next), payload: { index: index + 1, mode: 'published', base: base.toISOString(), retries: 0 } });
    } else {
      await clearTimer(trx, d.workspace_id, d.id, 'verify', timer.id);
    }
  });
}
