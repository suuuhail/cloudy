/**
 * Per-connector setup requirements (data, keyed by connector id), used by GET /api/connectors to
 * report setup status without platform branches outside connectors/ (connectors.md §1). The web
 * connect wizard can show the same hints.
 *
 * NEW FILE (connectors builder). Candidate for folding into PlatformData later.
 */
import type { ConnectorId } from '../platforms/types';

export interface ConnectorSetupRequirements {
  /**
   * The platform downloads media from public https URLs (MEDIA_PUBLIC_URL + /m/:token), so the
   * public media tunnel must be configured (platforms/instagram.md §4, §7).
   */
  mediaPublicUrl: boolean;
  /** Config variable that pins the platform API version at runtime (shown instead of the manifest default). */
  apiVersionConfigKey?: 'INSTAGRAM_GRAPH_VERSION' | 'LINKEDIN_API_VERSION';
  /** Path of the step-by-step guide for the owner. */
  guide?: string;
}

export const CONNECTOR_SETUP: Readonly<Record<ConnectorId, ConnectorSetupRequirements>> = {
  instagram: { mediaPublicUrl: true, apiVersionConfigKey: 'INSTAGRAM_GRAPH_VERSION', guide: 'docs/guides/connect-instagram.md' },
  youtube: { mediaPublicUrl: false, guide: 'docs/guides/connect-youtube.md' },
  linkedin: { mediaPublicUrl: false, apiVersionConfigKey: 'LINKEDIN_API_VERSION', guide: 'docs/guides/connect-linkedin.md' },
  // Photos and reels are downloaded by Meta from the signed link; one Meta Graph pin (ADR 0015 §4).
  facebook: { mediaPublicUrl: true, apiVersionConfigKey: 'INSTAGRAM_GRAPH_VERSION', guide: 'docs/guides/connect-facebook.md' },
  sandbox: { mediaPublicUrl: false },
};

/** Path of the OAuth callback for a connector, relative to APP_URL. */
export function oauthCallbackPath(connectorId: ConnectorId): string {
  return `/api/connect/${connectorId}/callback`;
}
