/**
 * Optional per-post connector decisions the engine reads (declared on `Connector` in
 * connectors/sdk.ts), wrapped so a missing or throwing hook falls back to the safe default:
 *
 * - `nativeScheduleApplies(part, settings, { dueAt, now })`: whether this post should be committed
 *   during prepare with the platform's own schedule parameter (engine.md §5). Only consulted when
 *   `manifest.capabilities.nativeSchedule` is true and `nativeSchedule()` exists. Default: false
 *   (commit at due time), which is always safe. YouTube: true for scheduled public uploads.
 * - `needsPublicMediaUrl`: the platform downloads media from `MEDIA_PUBLIC_URL` (Instagram), so
 *   pre-due checks HEAD the signed public URL and block while it is unreachable (first-run.md §10).
 *   Default: false.
 */
import type { Connector, PartInput } from '../connectors/sdk';

export type ConnectorEngineExtras = Pick<Connector, 'nativeScheduleApplies' | 'needsPublicMediaUrl'>;

export type EngineConnector = Connector;

export function connectorExtras(c: Connector): ConnectorEngineExtras {
  return c;
}

export function usesNativeSchedule(c: Connector, part: PartInput, settings: unknown, when: { dueAt: Date; now: Date }): boolean {
  if (!c.manifest.capabilities.nativeSchedule || typeof c.nativeSchedule !== 'function') return false;
  const decide = c.nativeScheduleApplies;
  if (typeof decide !== 'function') return false;
  try {
    return decide.call(c, part, settings, when) === true;
  } catch {
    return false;
  }
}

export function needsPublicMediaUrl(c: Connector, postTypeId: string): boolean {
  const v = c.needsPublicMediaUrl;
  if (typeof v === 'function') return v(postTypeId) === true;
  return v === true;
}
