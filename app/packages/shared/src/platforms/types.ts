/**
 * Platform data types (connectors.md §2). The data itself lives in `<id>.ts` next to this file so
 * the server (manifests, media rules, validation) and the web composer (counters, forms,
 * pre-flight) use the same numbers.
 */
import type { z } from 'zod';
import type { AssetKind, IdempotencyStrategy } from '../ledger';
import type { TextCounting } from '../text';

export const CONNECTOR_IDS = ['instagram', 'youtube', 'linkedin', 'facebook', 'sandbox'] as const;
export type ConnectorId = (typeof CONNECTOR_IDS)[number];

/**
 * How a channel is connected. `oauth2_pkce` and `oauth2` are both the OAuth authorization code flow
 * through the owner's own platform app; `oauth2` is for platforms that document no PKCE (LinkedIn).
 */
export type ConnectKind = 'token_paste' | 'oauth2_pkce' | 'oauth2' | 'none';

/** True for the connect kinds that sign in on the platform's own consent screen. */
export function isOAuthConnect(kind: ConnectKind): boolean {
  return kind === 'oauth2_pkce' || kind === 'oauth2';
}
export type AppCredentialRequirement = 'none' | 'required';

export interface PostTypeDef {
  id: string;
  label: string;
  media: { min: number; max: number; kinds: readonly AssetKind[] };
}

export interface Capabilities {
  nativeSchedule: boolean;
  readBack: boolean;
  delete: boolean;
  metrics: boolean;
  altText: boolean;
  firstComment: boolean;
  threads: boolean;
}

/** Where a text field's value comes from in the composer. */
export type TextFieldSource = 'piece_text' | 'settings';

export interface TextFieldDef {
  id: 'caption' | 'title' | 'description' | 'tags' | 'alt_text' | 'text' | 'reply' | 'comment';
  label: string;
  /** Maximum in `counting` units (for `youtube_tags`: the tag budget). */
  max: number;
  min?: number;
  counting: TextCounting | 'youtube_tags';
  source: TextFieldSource;
  /** For `source: 'settings'`, the key in the post settings object. */
  settingsKey?: string;
  required?: boolean;
  forbidAngleBrackets?: boolean;
  maxHashtags?: number;
  maxMentions?: number;
}

export interface TextRules {
  /** Limit of the main text (the piece text or its override) in `counting` units. */
  maxChars: number;
  counting: TextCounting;
  fields: readonly TextFieldDef[];
}

export type ImageFormat = 'jpeg' | 'png' | 'webp' | 'heic' | 'gif';
export type VideoContainer = 'mp4' | 'mov' | 'webm' | 'mkv' | 'avi' | 'other';
export type VideoCodec = 'h264' | 'hevc' | 'vp9' | 'av1' | 'other';
export type AudioCodec = 'aac' | 'opus' | 'mp3' | 'other';

/** How the media fixer handles a rule that fails (first-run.md §10). */
export type FixPolicy = 'pass' | 'fixable' | 'blocking';

export interface ImageRules {
  /** Accepted as-is. */
  formats: readonly ImageFormat[];
  /** Not accepted but fixable by converting (to the first of `formats`). */
  convertible: readonly ImageFormat[];
  maxBytes?: number;
  minWidth?: number;
  maxWidth?: number;
  /** What to do when wider than `maxWidth`. */
  overMaxWidth?: FixPolicy;
  /** What to do when narrower than `minWidth`. */
  underMinWidth?: FixPolicy;
  /** Allowed width / height range. */
  aspect?: { min: number; max: number };
  /** What to do when outside `aspect` (pad to the nearest allowed ratio when the user picks "fit"). */
  outsideAspect?: FixPolicy;
  /** Rendition profile produced by fixes, e.g. `ig_image_jpeg`. */
  fixProfile?: string;
}

export interface VideoRules {
  /** Containers accepted as-is. */
  containers: readonly VideoContainer[];
  /** Containers outside `containers`: fixable (transcode/remux to MP4) or blocking. */
  otherContainers: FixPolicy;
  /** Video codecs accepted as-is. Others: `otherCodecs`. */
  videoCodecs: readonly VideoCodec[];
  otherCodecs: FixPolicy;
  /** Audio codecs accepted as-is (empty = any). */
  audioCodecs?: readonly AudioCodec[];
  maxAudioSampleRate?: number;
  maxFps?: number;
  /** What to do when fps is above `maxFps`. */
  overMaxFps?: FixPolicy;
  maxWidth?: number;
  overMaxWidth?: FixPolicy;
  minDurationSec?: number;
  maxDurationSec?: number;
  /** Show a warning (not blocking) above this duration. */
  warnDurationSec?: number;
  maxBytes?: number;
  /** Bits per second. */
  maxVideoBitrate?: number;
  /** width / height, e.g. 9/16 for Reels. Advisory only. */
  recommendedAspect?: number;
  /** HDR (smpte2084 / arib-std-b67 transfer). */
  hdr: FixPolicy;
  /** No audio track. */
  noAudio: FixPolicy;
  fixProfile?: string;
}

export interface MediaRules {
  image?: ImageRules;
  video?: VideoRules;
}

export interface RateBucketDef {
  scope: 'channel' | 'app' | 'ip';
  op: string;
  kind: 'bucket' | 'rolling' | 'calendar';
  capacity: number;
  windowSeconds?: number;
  /** IANA zone whose midnight resets a `calendar` window. */
  resetTz?: string;
}

export interface TokenPolicy {
  lifetimeSeconds?: number;
  refresh: 'oauth_refresh' | 'exchange' | 'none';
  /** First refresh may happen this long after connect. */
  refreshAfterSeconds?: number;
  /** Refresh when fewer than this many seconds of validity remain. */
  refreshWhenRemainingSeconds?: number;
  /** Warn this many seconds before expiry. */
  warnBeforeExpirySeconds?: readonly number[];
  skewSeconds: number;
}

/** connectors.md §2 `prepareLead` input. */
export interface PrepareLeadInput {
  postTypeId: string;
  media: readonly { kind: AssetKind; bytes: number }[];
  /** True when the commit happens during prepare with the platform's schedule parameter. */
  nativeSchedule: boolean;
}

/** Per-connector data shared by server and web. Operations live in apps/server/src/connectors/<id>/. */
export interface PlatformData<TSettings extends z.ZodType = z.ZodType, TChannelSettings extends z.ZodType = z.ZodType> {
  id: ConnectorId;
  name: string;
  /** Increments when settings or limits change meaning. */
  version: string;
  connect: ConnectKind;
  appCredential: AppCredentialRequirement;
  scopes: readonly string[];
  postTypes: readonly PostTypeDef[];
  capabilities: Capabilities;
  text: TextRules;
  /** Keyed by post type id. */
  mediaRules: Readonly<Record<string, MediaRules>>;
  /** Per-variant post settings. */
  settingsSchema: TSettings;
  /** Per-channel settings stored in `channel.settings`. */
  channelSettingsSchema?: TChannelSettings;
  idempotency: IdempotencyStrategy;
  /** Secondary strategy (e.g. `container` then `lookup` for the id). */
  secondaryIdempotency?: IdempotencyStrategy;
  /** Seconds before due_at that prepare starts (engine.md §5). */
  prepareLeadSeconds(input: PrepareLeadInput): number;
  rate: readonly RateBucketDef[];
  token: TokenPolicy;
  /** Seconds after acceptance for verify reads (default [120, 86400] when readBack). */
  verifyDelays: readonly number[];
  apiVersion: { value: string; sunset?: string };
  /**
   * I6 permalink policy: `required` (accepted must carry one), `deferred` (accepted may lack it;
   * verify fills it), `none` (platform has no permalinks).
   */
  permalink: 'required' | 'deferred' | 'none';
  /** UI-only hints for previews. */
  preview?: { truncateAtChars?: number };
}
