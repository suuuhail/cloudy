/**
 * Prepare one part (engine.md §7): safe to repeat. A still-valid `prepared_ref` is handed back to the
 * connector so it can reuse (or resume) what it created; the result is stored per part before
 * anything else happens, so a crash never loses a container or upload session.
 */
import type { Logger } from 'pino';
import { toJson } from '../db/index';
import { HttpTransportError } from '../connectors/http';
import { ConnectorError, NotImplementedError, type PrepareOutcome, type PreparedRef } from '../connectors/sdk';
import { prepareDeadlineMs } from './config';
import type { EngineCore } from './core';
import { engineCtx } from './ctx';
import { rethrowCrash } from './hooks';
import { mediaBytes, partInput, type DeliveryBundle, type PartBundle } from './load';

export type PrepareFailure = Extract<PrepareOutcome, { status: 'failed' }>;
export type PrepareStepResult = { status: 'prepared'; preparedRef: PreparedRef; expiresAt: Date | null } | PrepareFailure;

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
  await core.db
    .updateTable('part')
    .set({ prepared_ref: toJson(r.preparedRef), prepared_expires_at: expiresAt })
    .where('id', '=', part.row.id)
    .where('workspace_id', '=', b.delivery.workspace_id)
    .where('state', '<>', 'live')
    .execute();
  part.row.prepared_ref = r.preparedRef;
  part.row.prepared_expires_at = expiresAt;
  return { status: 'prepared', preparedRef: r.preparedRef, expiresAt };
}
