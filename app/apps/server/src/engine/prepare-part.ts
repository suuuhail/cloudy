/**
 * Prepare one part (engine.md §7): safe to repeat. A still-valid `prepared_ref` is handed back to the
 * connector so it can reuse (or resume) what it created; the result is stored per part before
 * anything else happens, so a crash never loses a container or upload session.
 *
 * The result is stored only while it can still be the reference that gets sent: under the delivery
 * lock, with the delivery in the state this job found it in and no open attempt on the part. Once
 * an attempt is open (`dispatching` or `unknown`), `prepared_ref` is what was sent and what
 * reconcile reads as its proof (engine.md §10, `container`): a prepare that comes back late (a
 * second worker ran the same job, a slow platform call) must not replace it. Such a result is
 * dropped and reported as `superseded`; whoever opened the attempt owns the part (I5).
 */
import type { Logger } from 'pino';
import { toJson } from '../db/index';
import { HttpTransportError } from '../connectors/http';
import { ConnectorError, NotImplementedError, type PrepareOutcome, type PreparedRef } from '../connectors/sdk';
import { prepareDeadlineMs } from './config';
import type { EngineCore } from './core';
import { engineCtx } from './ctx';
import { engineTx } from './db';
import { rethrowCrash } from './hooks';
import { mediaBytes, partInput, type DeliveryBundle, type PartBundle } from './load';
import { lockDelivery } from './transition';

export type PrepareFailure = Extract<PrepareOutcome, { status: 'failed' }>;
export type PrepareStepResult =
  | { status: 'prepared'; preparedRef: PreparedRef; expiresAt: Date | null }
  /** Prepared, but not stored: the delivery moved on or the part has an open attempt. Nothing to do. */
  | { status: 'superseded' }
  | PrepareFailure;

export async function prepareOnePart(core: EngineCore, b: DeliveryBundle, part: PartBundle, log: Logger, opts: { reuse: boolean }): Promise<PrepareStepResult> {
  if (b.settingsError) return { status: 'failed', kind: 'validation', message: `Post settings are invalid: ${b.settingsError}` };
  if (part.mediaProblem) return { status: 'failed', kind: 'media_rejected', message: part.mediaProblem, rule: 'media.missing' };
  const deadlineMs = prepareDeadlineMs(core.opts, mediaBytes(part));
  const { ctx } = await engineCtx(core, b, deadlineMs, log);
  const prev = opts.reuse ? ((part.row.prepared_ref ?? null) as PreparedRef | null) : null;
  let r: PrepareOutcome;
  try {
    r = await b.connector.prepare(ctx, partInput(b, part), b.settings, prev);
  } catch (err) {
    rethrowCrash(err);
    if (err instanceof HttpTransportError) return { status: 'failed', kind: 'transient', message: `Could not reach the platform while preparing (${err.code ?? err.phase}).` };
    if (err instanceof ConnectorError) {
      return {
        status: 'failed',
        kind: err.kind === 'outcome_unknown' ? 'transient' : err.kind,
        message: err.userMessage,
        ...(err.platformCode ? { platformCode: err.platformCode } : {}),
        ...(err.retryAt ? { retryAt: err.retryAt } : {}),
        ...(err.rule ? { rule: err.rule } : {}),
      };
    }
    if (err instanceof NotImplementedError) return { status: 'failed', kind: 'transient', message: err.message };
    log.error({ err }, 'connector prepare threw');
    return { status: 'failed', kind: 'transient', message: 'Preparing failed unexpectedly.' };
  }
  if (r.status === 'failed') return r;
  const expiresAt = r.expiresAt ?? null;
  const workspaceId = b.delivery.workspace_id;
  const json = toJson(r.preparedRef);
  // Database work only, before anything is sent: run again after a lost deadlock or lock wait.
  const stored = await engineTx(core.db, async (trx) => {
    const d = await lockDelivery(trx, b.delivery.id, workspaceId);
    if (!d || d.state !== b.delivery.state) return false;
    const open = await trx
      .selectFrom('attempt')
      .select(['id'])
      .where('workspace_id', '=', workspaceId)
      .where('part_id', '=', part.row.id)
      .where('outcome', 'in', ['dispatching', 'unknown'])
      .executeTakeFirst();
    if (open) return false;
    const res = await trx
      .updateTable('part')
      .set({ prepared_ref: json, prepared_expires_at: expiresAt })
      .where('id', '=', part.row.id)
      .where('workspace_id', '=', workspaceId)
      .where('state', '<>', 'live')
      .executeTakeFirst();
    return Number(res.numUpdatedRows) === 1;
  });
  if (!stored) {
    log.warn('prepared, but the delivery moved on or the part is being sent; the result was not stored');
    return { status: 'superseded' };
  }
  part.row.prepared_ref = r.preparedRef;
  part.row.prepared_expires_at = expiresAt;
  return { status: 'prepared', preparedRef: r.preparedRef, expiresAt };
}
