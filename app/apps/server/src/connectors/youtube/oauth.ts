/**
 * Google OAuth 2.0 for web server apps with PKCE (platforms/youtube.md §2): the authorize URL and
 * the flow description used by api/routes/connect.ts. The state and PKCE helpers are shared with
 * the other OAuth connectors and live in connectors/oauth-state.ts; they are re-exported here.
 */
import { YOUTUBE_OAUTH_SCOPES } from '@cloudclipp/shared';
import type { OAuthFlow } from '../oauth-state';
import { GOOGLE_AUTHORIZE_URL, youtubeRedirectUri } from './api';

export { base64url, createOAuthState, createPkcePair, hashState, isWellFormedState, OAUTH_STATE_BYTES, OAUTH_STATE_TTL_SECONDS, pkceChallenge, sameHash } from '../oauth-state';

/**
 * `https://accounts.google.com/o/oauth2/v2/auth?…` with offline access, forced consent (so Google
 * always returns a refresh token), incremental scopes, the state and the S256 challenge.
 */
export function buildAuthorizeUrl(input: { clientId: string; redirectUri: string; state: string; codeChallenge: string; scopes?: readonly string[] }): string {
  const url = new URL(GOOGLE_AUTHORIZE_URL);
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', (input.scopes ?? YOUTUBE_OAUTH_SCOPES).join(' '));
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('include_granted_scopes', 'true');
  url.searchParams.set('state', input.state);
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export const youtubeOAuthFlow: OAuthFlow = {
  connectorId: 'youtube',
  provider: 'Google',
  pkce: true,
  redirectUri: youtubeRedirectUri,
  authorizeUrl: (input) => buildAuthorizeUrl({ ...input, codeChallenge: input.codeChallenge ?? '' }),
  cancelledErrors: ['access_denied'],
};
