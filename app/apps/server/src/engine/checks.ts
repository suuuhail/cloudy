/**
 * Pre-due checks (engine.md §5, first-run.md §10): channel and token health, validation and media,
 * prepared media present, quota forecast and public media URL reachability. Prepare runs the
 * subset that applies before anything is prepared; prechecks (T-24 h, T-1 h warn; T-30 min gate;
 * blocked re-checks) run all of them.
 */
import type { Logger } from 'pino';
import { worstValidationStatus, type ValidationResult } from '@cloudclipp/shared';
import { HttpTransportError } from '../connectors/http';
import { NotImplementedError } from '../connectors/sdk';
import { addSeconds } from './config';
import { MEDIA_LISTENER_HEADER } from '../media/reachability';
import { needsPublicMediaUrl } from './connector-extras';
import type { EngineCore } from './core';
import { refreshCredential } from './credentials';
import { rethrowCrash } from './hooks';
import { partInput, partIsLive, type DeliveryBundle } from './load';
import { bucketsFor, forecastAvailable } from './rate';

export type CheckId = 'channel' | 'settings' | 'validation' | 'media' | 'token' | 'prepared' | 'quota' | 'media_url';

export interface CheckFailure {
  check: CheckId;
  message: string;
}

export interface CheckReport {
  ok: boolean;
  failures: CheckFailure[];
}

export interface CheckOptions {
  /** Token validity, prepared refs and quota forecast (prechecks only). */
  full: boolean;
}

export function summarize(failures: readonly CheckFailure[]): string {
  return failures.map((f) => f.message).join(' ');
}

export async function runChecks(core: EngineCore, b: DeliveryBundle, opts: CheckOptions, log: Logger): Promise<CheckReport> {
  const failures: CheckFailure[] = [];
  const now = core.now();
  const ch = b.channel;
  if (ch.deleted_at) failures.push({ check: 'channel', message: 'The channel was removed.' });
  else if (ch.health === 'needs_reconnect' || ch.health === 'revoked') {
    failures.push({ check: 'channel', message: `Reconnect ${ch.display_name}${ch.health_reason ? `: ${ch.health_reason}` : '.'}` });
  }
  if (b.settingsError) failures.push({ check: 'settings', message: `Post settings are invalid: ${b.settingsError}` });

  const pending = b.parts.filter((p) => !partIsLive(p) && p.row.state !== 'skipped');

  // Validation (pure connector rules) and media problems.
  for (const p of pending) {
    if (p.mediaProblem) failures.push({ check: 'media', message: p.mediaProblem });
    if (b.settingsError) continue;
    let results: ValidationResult[] = [];
    try {
      results = b.connector.validate(
        partInput(b, p),
        b.settings,
        p.media.map((m) => ({ assetId: m.assetId, kind: m.kind, mime: m.mime, bytes: m.bytes, probe: m.probe })),
      );
    } catch (err) {
      rethrowCrash(err);
      if (!(err instanceof NotImplementedError)) log.warn({ err }, 'connector validate threw');
    }
    const bad = results.filter((r) => r.status === 'blocking' || r.status === 'fixable');
    if (bad.length) failures.push({ check: 'validation', message: bad.map((r) => r.message).join(' ') });
  }

  // Media rules from the media service (original assets; a ready fix rendition clears "fixable").
  const root = pending.find((p) => p.row.kind === 'root');
  if (root && root.media.length) {
    try {
      const v = await core.deps.media.validateForChannel(
        ch.workspace_id,
        root.media.map((m) => m.assetId),
        { id: ch.id, connector_id: ch.connector_id, settings: ch.settings },
        b.postTypeId,
        b.settings,
      );
      for (const av of v) {
        const status = av.status ?? worstValidationStatus(av.results);
        const usingRendition = root.media.find((m) => m.assetId === av.assetId)?.renditionId != null || (av.renditionId ?? null) !== null;
        if (status === 'blocking' || (status === 'fixable' && !usingRendition)) {
          failures.push({ check: 'media', message: av.results.filter((r) => r.status !== 'pass').map((r) => r.message).join(' ') || 'Media does not meet the platform rules.' });
        }
      }
    } catch (err) {
      rethrowCrash(err);
      if (!(err instanceof NotImplementedError)) log.warn({ err }, 'media validation failed');
    }
  }

  if (opts.full) {
    // Token validity must reach 24 h past due (engine.md §5).
    const policy = b.connector.manifest.token;
    if (ch.credential_id && policy.refresh !== 'oauth_refresh') {
      const cred = await core.db.selectFrom('credential').select(['expires_at', 'version']).where('id', '=', ch.credential_id).where('workspace_id', '=', ch.workspace_id).executeTakeFirst();
      const needUntil = addSeconds(b.delivery.due_at, core.opts.tokenValidityPastDueSeconds);
      if (!cred) failures.push({ check: 'token', message: 'The channel credential is missing. Reconnect it.' });
      else if (cred.expires_at && cred.expires_at.getTime() < needUntil.getTime()) {
        let fixed = false;
        if (policy.refresh === 'exchange') {
          try {
            const fresh = await refreshCredential(core, ch, b.connector, { expectedVersion: cred.version });
            fixed = fresh.expiresAt === null || fresh.expiresAt.getTime() >= needUntil.getTime();
          } catch (err) {
            rethrowCrash(err);
          }
        }
        if (!fixed) failures.push({ check: 'token', message: `The access token expires ${cred.expires_at.toISOString()}, before the post is safely out. Reconnect or refresh the channel.` });
      }
    }

    // Prepared media present (ready deliveries).
    if (b.delivery.state === 'ready' && !b.delivery.platform_scheduled) {
      for (const p of pending) {
        if (p.row.prepared_ref === null) failures.push({ check: 'prepared', message: `Part ${p.row.seq} is not prepared.` });
        else if (p.row.prepared_expires_at && p.row.prepared_expires_at.getTime() <= b.delivery.due_at.getTime()) {
          failures.push({ check: 'prepared', message: `Prepared media of part ${p.row.seq} expires before the due time.` });
        }
      }
    }

    // Quota forecast: tokens at due time minus other deliveries of this channel due first.
    const buckets = bucketsFor(b.connector, ch);
    if (buckets.length) {
      const ahead = await core.db
        .selectFrom('delivery')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('workspace_id', '=', ch.workspace_id)
        .where('channel_id', '=', ch.id)
        .where('id', '<>', b.delivery.id)
        .where('state', 'in', ['scheduled', 'preparing', 'ready', 'retry_wait', 'blocked'])
        .where('due_at', '>=', now)
        .where('due_at', '<=', b.delivery.due_at)
        .executeTakeFirst();
      const queued = Number(ahead?.n ?? 0);
      for (const ref of buckets) {
        const available = await forecastAvailable(core.db, ref, now, b.delivery.due_at);
        if (available - queued < 1) {
          failures.push({ check: 'quota', message: `The ${ref.def.op} limit (${ref.def.capacity} per ${ref.def.kind} window) is forecast to be used up at the due time.` });
        }
      }
    }
  }

  // Public media URL reachable (platforms that download media from MEDIA_PUBLIC_URL).
  if (root && root.media.length && needsPublicMediaUrl(b.connector, b.postTypeId)) {
    const helpers = core.deps.media;
    for (const m of root.media) {
      let url: string;
      try {
        url = helpers.publicUrl(ch.workspace_id, { assetId: m.assetId, renditionId: m.renditionId }, 3600);
      } catch (err) {
        rethrowCrash(err);
        failures.push({ check: 'media_url', message: 'MEDIA_PUBLIC_URL is not set: this platform downloads media from a public https URL.' });
        break;
      }
      try {
        const res = await core.deps.http.head(url, { deadlineMs: core.opts.deadlines.reachabilityMs, guard: 'public', op: 'precheck.media_url' });
        if (!res.ok) failures.push({ check: 'media_url', message: `The public media URL answered ${res.status}. Check the tunnel to the media port.` });
        else if (res.headers.get(MEDIA_LISTENER_HEADER) !== '1') failures.push({ check: 'media_url', message: 'The public media URL did not answer from the CloudClipp media listener. Point the tunnel at the media port.' });
      } catch (err) {
        rethrowCrash(err);
        const detail = err instanceof HttpTransportError ? (err.code ?? err.phase) : 'error';
        failures.push({ check: 'media_url', message: `The public media URL is unreachable (${detail}). Check the tunnel to the media port.` });
      }
      if (failures.some((f) => f.check === 'media_url')) break;
    }
  }

  return { ok: failures.length === 0, failures };
}
