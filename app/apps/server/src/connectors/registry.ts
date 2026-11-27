/**
 * Connector registry (connectors.md §1). `GET /api/connectors` serves these manifests.
 * Adding a platform means adding a folder and one line here.
 */
import type { ConnectorId } from '@cloudclipp/shared';
import { facebookConnector } from './facebook/index';
import { instagramConnector } from './instagram/index';
import { linkedinConnector } from './linkedin/index';
import { sandboxConnector } from './sandbox/index';
import type { Connector } from './sdk';
import { youtubeConnector } from './youtube/index';

export const CONNECTORS: Readonly<Record<ConnectorId, Connector>> = {
  instagram: instagramConnector,
  youtube: youtubeConnector,
  linkedin: linkedinConnector,
  facebook: facebookConnector,
  sandbox: sandboxConnector,
};

export class UnknownConnectorError extends Error {
  constructor(id: string) {
    super(`unknown connector ${id}`);
    this.name = 'UnknownConnectorError';
  }
}

export function isKnownConnector(id: string): id is ConnectorId {
  return Object.hasOwn(CONNECTORS, id);
}

export function getConnector(id: string): Connector {
  if (!isKnownConnector(id)) throw new UnknownConnectorError(id);
  return CONNECTORS[id];
}

/** Connectors shown to the owner (the Sandbox only when ENABLE_SANDBOX). */
export function listConnectors(opts: { sandboxEnabled: boolean }): Connector[] {
  return Object.values(CONNECTORS).filter((c) => c.manifest.id !== 'sandbox' || opts.sandboxEnabled);
}
