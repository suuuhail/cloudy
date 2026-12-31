/**
 * Every JSON endpoint of first-run.md §8, with its request and response schemas. The web api client
 * (apps/web/src/lib/api.ts) is typed from this table and the server routes validate with the same
 * schemas. Non-JSON endpoints (Better Auth, the YouTube redirects, multipart upload, media bytes,
 * signed /m/:token on MEDIA_PORT) are listed in RAW_ENDPOINTS for reference.
 */
import { z } from 'zod';
import { createApiKeyBodySchema, createApiKeyResponseSchema, listApiKeysResponseSchema, type ApiKeyScope } from './api-keys';
import {
  createInviteBodySchema,
  createInviteResponseSchema,
  listUsersResponseSchema,
  passwordResetBodySchema,
  resetLinkResponseSchema,
  userCampaignToolsBodySchema,
  userStorageLimitBodySchema,
} from './users';
import { campaignDetailResponseSchema, listCampaignDetailsResponseSchema, putCampaignDetailsBodySchema, setCampaignActiveBodySchema } from './campaign-details';
import {
  clipSubmissionResponseSchema,
  createClipSubmissionBodySchema,
  listClipSubmissionsResponseSchema,
  marketplaceSessionResponseSchema,
  putMarketplaceSessionBodySchema,
  setAutoSubmitBodySchema,
} from './clip-submissions';
import {
  campaignCleanUpPreviewSchema,
  cancelPostsResultSchema,
  createCampaignBodySchema,
  createCampaignResponseSchema,
  listCampaignsResponseSchema,
  removeCampaignFilesResultSchema,
  setPieceCampaignBodySchema,
  setPieceCampaignResponseSchema,
} from './campaigns';
import {
  channelCheckResponseSchema,
  placeSearchQuerySchema,
  placeSearchResponseSchema,
  audioSearchQuerySchema,
  audioSearchResponseSchema,
  channelResponseSchema,
  connectFacebookTokenBodySchema,
  connectFacebookTokenResponseSchema,
  connectInstagramTokenBodySchema,
  connectInstagramTokenResponseSchema,
  connectSandboxBodySchema,
  connectSandboxResponseSchema,
  listAppCredentialsResponseSchema,
  listChannelsResponseSchema,
  listConnectorsResponseSchema,
  putAppCredentialBodySchema,
  putAppCredentialResponseSchema,
} from './channels';
import {
  createPieceRequestSchema,
  createPieceResponseSchema,
  deliveryActionBodySchema,
  deliveryActionResponseSchema,
  deliveryDetailResponseSchema,
  listDeliveriesQuerySchema,
  listDeliveriesResponseSchema,
  patchPieceBodySchema,
  pieceDetailResponseSchema,
} from './deliveries';
import { listMediaResponseSchema, mediaAssetResponseSchema, mediaFixBodySchema, mediaFixResponseSchema, mediaSettingsSchema } from './media';
import { meResponseSchema, workspacePatchResponseSchema, workspacePatchSchema } from './me';
import {
  doctorResponseSchema,
  healthResponseSchema,
  healthzResponseSchema,
  installStatusResponseSchema,
  listNotificationsQuerySchema,
  listNotificationsResponseSchema,
  markNotificationsReadBodySchema,
  markNotificationsReadResponseSchema,
  sandboxFeedQuerySchema,
  sandboxFeedResponseSchema,
} from './system';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface EndpointDef {
  method: HttpMethod;
  /** Hono-style path with `:param` segments. */
  path: string;
  query?: z.ZodType;
  body?: z.ZodType;
  /** `null` for 204 No Content. */
  response: z.ZodType | null;
  /** Success status. */
  status: number;
  /** Public (no session). */
  public?: boolean;
  /**
   * The scope an API key needs for this endpoint (ADR 0011). Without one, the endpoint refuses
   * every key: it needs the signed-in browser.
   */
  keyScope?: ApiKeyScope;
  /**
   * A guest of the demo may use this endpoint (ADR 0023 §4). Without it, a guest gets 403: an
   * endpoint added later is closed to guests until someone decides otherwise.
   */
  guest?: true;
}

export const endpoints = {
  // me.ts
  getMe: { method: 'GET', path: '/api/me', response: meResponseSchema, status: 200, keyScope: 'read', guest: true },
  patchWorkspace: { method: 'PATCH', path: '/api/workspace', body: workspacePatchSchema, response: workspacePatchResponseSchema, status: 200 },

  // users.ts (the owner only) and the public password reset
  listUsers: { method: 'GET', path: '/api/users', response: listUsersResponseSchema, status: 200 },
  createInvite: { method: 'POST', path: '/api/invites', body: createInviteBodySchema, response: createInviteResponseSchema, status: 201 },
  revokeInvite: { method: 'DELETE', path: '/api/invites/:id', response: null, status: 204 },
  disableUser: { method: 'POST', path: '/api/users/:id/disable', response: null, status: 204 },
  enableUser: { method: 'POST', path: '/api/users/:id/enable', response: null, status: 204 },
  setUserStorageLimit: { method: 'PUT', path: '/api/users/:id/storage-limit', body: userStorageLimitBodySchema, response: null, status: 204 },
  setUserCampaignTools: { method: 'PUT', path: '/api/users/:id/campaign-tools', body: userCampaignToolsBodySchema, response: null, status: 204 },
  createResetLink: { method: 'POST', path: '/api/users/:id/reset-link', response: resetLinkResponseSchema, status: 201 },
  deleteUser: { method: 'DELETE', path: '/api/users/:id', response: null, status: 204 },
  resetPassword: { method: 'POST', path: '/api/password-reset', body: passwordResetBodySchema, response: null, status: 204, public: true },

  // app-credentials.ts (the owner only)
  listAppCredentials: { method: 'GET', path: '/api/app-credentials', response: listAppCredentialsResponseSchema, status: 200 },
  putAppCredential: { method: 'PUT', path: '/api/app-credentials/:platform', body: putAppCredentialBodySchema, response: putAppCredentialResponseSchema, status: 200 },
  deleteAppCredential: { method: 'DELETE', path: '/api/app-credentials/:platform', response: null, status: 204 },

  // channels.ts
  listConnectors: { method: 'GET', path: '/api/connectors', response: listConnectorsResponseSchema, status: 200, keyScope: 'read', guest: true },
  listChannels: { method: 'GET', path: '/api/channels', response: listChannelsResponseSchema, status: 200, keyScope: 'read', guest: true },
  deleteChannel: { method: 'DELETE', path: '/api/channels/:id', response: null, status: 204 },
  refreshChannel: { method: 'POST', path: '/api/channels/:id/refresh', response: channelResponseSchema, status: 200 },
  checkChannel: { method: 'POST', path: '/api/channels/:id/check', response: channelCheckResponseSchema, status: 200 },
  searchPlaces: { method: 'GET', path: '/api/channels/:id/places', query: placeSearchQuerySchema, response: placeSearchResponseSchema, status: 200 },
  searchAudio: { method: 'GET', path: '/api/channels/:id/audio', query: audioSearchQuerySchema, response: audioSearchResponseSchema, status: 200 },

  // connect.ts
  connectInstagramToken: {
    method: 'POST',
    path: '/api/connect/instagram/token',
    body: connectInstagramTokenBodySchema,
    response: connectInstagramTokenResponseSchema,
    status: 200,
  },
  connectFacebookToken: {
    method: 'POST',
    path: '/api/connect/facebook/token',
    body: connectFacebookTokenBodySchema,
    response: connectFacebookTokenResponseSchema,
    status: 200,
  },
  connectSandbox: { method: 'POST', path: '/api/connect/sandbox', body: connectSandboxBodySchema, response: connectSandboxResponseSchema, status: 201 },

  // media.ts
  listMedia: { method: 'GET', path: '/api/media', response: listMediaResponseSchema, status: 200, keyScope: 'read' },
  getMedia: { method: 'GET', path: '/api/media/:id', response: mediaAssetResponseSchema, status: 200, keyScope: 'read' },
  deleteMedia: { method: 'DELETE', path: '/api/media/:id', response: null, status: 204, keyScope: 'media' },
  fixMedia: { method: 'POST', path: '/api/media/:id/fix', body: mediaFixBodySchema, response: mediaFixResponseSchema, status: 202, keyScope: 'media' },
  // ADR 0018: remove the bytes of a file whose posts are all finished; the posts keep their record.
  freeMedia: { method: 'POST', path: '/api/media/:id/free', response: null, status: 204, keyScope: 'media' },
  // ADR 0019 §3: how long files stay. Session only.
  putMediaSettings: { method: 'PUT', path: '/api/media/settings', body: mediaSettingsSchema, response: mediaSettingsSchema, status: 200 },

  // pieces.ts
  // A key needs `drafts`, and `schedule` as well for a post with a time (routes/pieces.ts).
  createPiece: { method: 'POST', path: '/api/pieces', body: createPieceRequestSchema, response: createPieceResponseSchema, status: 201, keyScope: 'drafts', guest: true },
  getPiece: { method: 'GET', path: '/api/pieces/:id', response: pieceDetailResponseSchema, status: 200, keyScope: 'read', guest: true },
  // Without `schedule`, a key may only edit a post that is still a draft, and keep it one (routes/pieces.ts).
  patchPiece: { method: 'PATCH', path: '/api/pieces/:id', body: patchPieceBodySchema, response: pieceDetailResponseSchema, status: 200, keyScope: 'drafts', guest: true },
  // Guests of the demo only (ADR 0023 §5). Cloudy never deletes the record of a real post: 404 for everyone else.
  deletePiece: { method: 'DELETE', path: '/api/pieces/:id', response: null, status: 204, guest: true },
  setPieceCampaign: {
    method: 'PUT',
    path: '/api/pieces/:id/campaign',
    body: setPieceCampaignBodySchema,
    response: setPieceCampaignResponseSchema,
    status: 200,
    keyScope: 'drafts',
  },

  // campaigns.ts
  listCampaigns: { method: 'GET', path: '/api/campaigns', response: listCampaignsResponseSchema, status: 200, keyScope: 'read' },
  createCampaign: { method: 'POST', path: '/api/campaigns', body: createCampaignBodySchema, response: createCampaignResponseSchema, status: 201, keyScope: 'drafts' },
  deleteCampaign: { method: 'DELETE', path: '/api/campaigns/:id', response: null, status: 204 },
  // ADR 0019 §1, §2: cleaning a campaign up. Session only (removed campaigns included).
  campaignCleanUp: { method: 'GET', path: '/api/campaigns/:id/clean-up', response: campaignCleanUpPreviewSchema, status: 200 },
  cancelCampaignPosts: { method: 'POST', path: '/api/campaigns/:id/cancel-posts', response: cancelPostsResultSchema, status: 200 },
  removeCampaignFiles: { method: 'POST', path: '/api/campaigns/:id/remove-files', response: removeCampaignFilesResultSchema, status: 200 },

  // campaign-details.ts (ADR 0012): users with Campaign tools only; 404 for anyone else. A key
  // reads them with `read` and saves them, or flips Active, with `campaigns` (2026-11-26).
  listCampaignDetails: { method: 'GET', path: '/api/campaign-details', response: listCampaignDetailsResponseSchema, status: 200, keyScope: 'read' },
  getCampaignDetails: { method: 'GET', path: '/api/campaign-details/:id', response: campaignDetailResponseSchema, status: 200, keyScope: 'read' },
  putCampaignDetails: { method: 'PUT', path: '/api/campaign-details/:id', body: putCampaignDetailsBodySchema, response: campaignDetailResponseSchema, status: 200, keyScope: 'campaigns' },
  setCampaignActive: { method: 'PUT', path: '/api/campaign-details/:id/active', body: setCampaignActiveBodySchema, response: campaignDetailResponseSchema, status: 200, keyScope: 'campaigns' },
  setCampaignAutoSubmit: { method: 'PUT', path: '/api/campaign-details/:id/auto-submit', body: setAutoSubmitBodySchema, response: campaignDetailResponseSchema, status: 200 },

  // clip-submissions.ts (ADR 0013): Content Rewards submissions, users with Campaign tools only. A
  // key lists them with `read`; with `submissions` it sends the Content Rewards session (never read
  // back) and tries a submission again. Submit now, the switch and removing the session need the app.
  listClipSubmissions: { method: 'GET', path: '/api/clip-submissions', response: listClipSubmissionsResponseSchema, status: 200, keyScope: 'read' },
  createClipSubmission: { method: 'POST', path: '/api/clip-submissions', body: createClipSubmissionBodySchema, response: clipSubmissionResponseSchema, status: 201 },
  retryClipSubmission: { method: 'POST', path: '/api/clip-submissions/:id/retry', response: clipSubmissionResponseSchema, status: 200, keyScope: 'submissions' },
  putMarketplaceSession: { method: 'PUT', path: '/api/marketplace-session', body: putMarketplaceSessionBodySchema, response: marketplaceSessionResponseSchema, status: 200, keyScope: 'submissions' },
  deleteMarketplaceSession: { method: 'DELETE', path: '/api/marketplace-session', response: null, status: 204 },

  // deliveries.ts
  listDeliveries: {
    method: 'GET',
    path: '/api/deliveries',
    query: listDeliveriesQuerySchema,
    response: listDeliveriesResponseSchema,
    status: 200,
    keyScope: 'read',
    guest: true,
  },
  getDelivery: { method: 'GET', path: '/api/deliveries/:id', response: deliveryDetailResponseSchema, status: 200, keyScope: 'read', guest: true },
  // A key may publish now, reschedule, unschedule and cancel. The decisions the engine leaves to a
  // person (resolve an unclear post, resume, skip the rest) need the signed-in user (routes/deliveries.ts).
  // A guest may publish now, reschedule and cancel (GUEST_DELIVERY_ACTIONS).
  deliveryAction: {
    method: 'POST',
    path: '/api/deliveries/:id/actions',
    body: deliveryActionBodySchema,
    response: deliveryActionResponseSchema,
    status: 200,
    keyScope: 'schedule',
    guest: true,
  },

  // notifications.ts
  listNotifications: {
    method: 'GET',
    path: '/api/notifications',
    query: listNotificationsQuerySchema,
    response: listNotificationsResponseSchema,
    status: 200,
    keyScope: 'read',
    guest: true,
  },
  markNotificationsRead: {
    method: 'POST',
    path: '/api/notifications/read',
    body: markNotificationsReadBodySchema,
    response: markNotificationsReadResponseSchema,
    status: 200,
    guest: true,
  },

  // api-keys.ts (the signed-in browser only: a key never manages keys)
  listApiKeys: { method: 'GET', path: '/api/api-keys', response: listApiKeysResponseSchema, status: 200 },
  createApiKey: { method: 'POST', path: '/api/api-keys', body: createApiKeyBodySchema, response: createApiKeyResponseSchema, status: 201 },
  revokeApiKey: { method: 'DELETE', path: '/api/api-keys/:id', response: null, status: 204 },

  // system.ts
  health: { method: 'GET', path: '/api/health', response: healthResponseSchema, status: 200, public: true },
  healthz: { method: 'GET', path: '/api/healthz', response: healthzResponseSchema, status: 200, public: true },
  doctor: { method: 'GET', path: '/api/doctor', response: doctorResponseSchema, status: 200 },
  installStatus: { method: 'GET', path: '/api/install', response: installStatusResponseSchema, status: 200, public: true },

  // sandbox.ts (ENABLE_SANDBOX only)
  sandboxFeed: { method: 'GET', path: '/api/sandbox/feed', query: sandboxFeedQuerySchema, response: sandboxFeedResponseSchema, status: 200, keyScope: 'read', guest: true },
} as const satisfies Record<string, EndpointDef>;

export type Endpoints = typeof endpoints;
export type EndpointName = keyof Endpoints;

/** Non-JSON endpoints (documented here so every §8 route has one home). */
export const RAW_ENDPOINTS = {
  auth: { method: 'POST', path: '/api/auth/*', note: 'Better Auth: sign-up/email, sign-in/email, sign-in/anonymous (a guest demo), sign-out, get-session (GET)' },
  youtubeStart: { method: 'GET', path: '/api/connect/youtube/start', note: '302 to Google consent (state + PKCE bound to the session)' },
  youtubeCallback: { method: 'GET', path: '/api/connect/youtube/callback', note: '302 to APP_URL/channels?connected=<channelId> or ?error=<code>' },
  linkedinStart: { method: 'GET', path: '/api/connect/linkedin/start', note: '302 to LinkedIn consent (state bound to the session)' },
  linkedinCallback: { method: 'GET', path: '/api/connect/linkedin/callback', note: '302 to APP_URL/channels?connected=<channelId> or ?error=<code>' },
  uploadMedia: { method: 'POST', path: '/api/media', note: 'multipart/form-data, field "file"; responds 201 mediaAssetResponseSchema', keyScope: 'media' },
  mediaContent: { method: 'GET', path: '/api/media/:id/content', note: 'authenticated bytes for previews; supports Range; ?rendition=<id>' },
  signedMedia: { method: 'GET', path: '/m/:token', note: 'MEDIA_PORT only; GET/HEAD with Range; 404 for everything else' },
  sandboxPlatform: { method: 'POST', path: '/sandbox-platform/*', note: 'only where a test mounts the fake platform, with its access key. The real programs answer it inside the program, at no address (ADR 0023 §7)' },
} as const;

/** Fills `:param` segments. */
export function buildPath(path: string, params: Record<string, string> = {}): string {
  return path.replace(/:([A-Za-z_]+)/g, (_, name: string) => {
    const v = params[name];
    if (v === undefined) throw new Error(`missing path param ${name} for ${path}`);
    return encodeURIComponent(v);
  });
}
