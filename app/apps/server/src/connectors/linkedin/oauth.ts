/**
 * LinkedIn OAuth 2.0 authorization code flow (platforms/linkedin.md §2): the authorize URL and the
 * flow description used by api/routes/connect.ts. LinkedIn documents no PKCE for this flow, so no
 * challenge is sent; the client secret protects the code exchange.
 */
import { LINKEDIN_OAUTH_SCOPES } from '@cloudclipp/shared';
import type { OAuthFlow } from '../oauth-state';
import { LINKEDIN_AUTHORIZE_URL, linkedinRedirectUri } from './api';

/**
 * `https://www.linkedin.com/oauth/v2/authorization?response_type=code&…`. LinkedIn asks for the
 * scopes "URL-encoded, space-delimited", so spaces are written as %20 (not +).
 */
export function buildLinkedinAuthorizeUrl(input: { clientId: string; redirectUri: string; state: string; scopes?: readonly string[] }): string {
  const url = new URL(LINKEDIN_AUTHORIZE_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('state', input.state);
  url.searchParams.set('scope', (input.scopes ?? LINKEDIN_OAUTH_SCOPES).join(' '));
  return url.toString().replace(/\+/g, '%20');
}

export const linkedinOAuthFlow: OAuthFlow = {
  connectorId: 'linkedin',
  provider: 'LinkedIn',
  pkce: false,
  redirectUri: linkedinRedirectUri,
  authorizeUrl: (input) => buildLinkedinAuthorizeUrl(input),
  cancelledErrors: ['user_cancelled_login', 'user_cancelled_authorize'],
};
