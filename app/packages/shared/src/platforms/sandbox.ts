/**
 * Sandbox platform data (connectors.md §7, first-run.md §9): a built-in fake platform for demos and
 * engine tests. Its behaviour profile and idempotency strategy are chosen per channel.
 */
import { z } from 'zod';
import { IDEMPOTENCY_STRATEGIES } from '../ledger';
import type { PlatformData } from './types';

const MB = 1024 * 1024;

export const SANDBOX_PROFILES = ['reliable', 'flaky', 'slow', 'rate_limited', 'chaos'] as const;
export type SandboxProfile = (typeof SANDBOX_PROFILES)[number];

export const SANDBOX_PROFILE_INFO: Readonly<Record<SandboxProfile, { label: string; description: string }>> = {
  reliable: { label: 'Reliable', description: 'Accepts every post quickly.' },
  flaky: { label: 'Flaky', description: 'Sometimes fails with server errors, before or after creating the post.' },
  slow: { label: 'Slow', description: 'Answers slowly; sometimes past the deadline after creating the post.' },
  rate_limited: { label: 'Rate limited', description: 'Often answers 429 with Retry-After.' },
  chaos: { label: 'Chaos', description: 'All of the above, at random.' },
};

export const SANDBOX_IDEMPOTENCY_INFO: Readonly<Record<(typeof IDEMPOTENCY_STRATEGIES)[number], string>> = {
  native_key: 'The platform honours an idempotency header and replays the original result.',
  record_key: 'CloudClipp chooses the record id before sending and reads it back.',
  container: 'Create a container during prepare, then publish it once.',
  lookup: 'Search recent posts by fingerprint (two absent reads before concluding).',
  none: 'No way to check: uncertain outcomes go to review.',
};

/** Fault injection for a single post (tests and demos), on top of the channel profile. */
export const SANDBOX_FAULTS = [
  'reject_validation',
  'reject_policy',
  'rate_limit',
  'server_error_before_create',
  'server_error_after_create',
  'commit_then_hang',
  'slow',
  'read_after_write_delay',
] as const;
export type SandboxFault = (typeof SANDBOX_FAULTS)[number];

export const SANDBOX_TEXT_MAX = 500;
/** What the pretend platform's post addresses start with. They lead nowhere: its posts are in the Sandbox feed. */
export const SANDBOX_PERMALINK = 'https://sandbox.invalid/p/';

export const sandboxChannelSettingsSchema = z.object({
  profile: z.enum(SANDBOX_PROFILES).default('reliable'),
  idempotency: z.enum(IDEMPOTENCY_STRATEGIES).default('native_key'),
  /**
   * The profile shows what it is known for on the first request of every post, and only there, in
   * place of the dice: a guest demo then always shows a lost reply (ADR 0023 §7). Set by Cloudy on
   * a guest's channels; not offered when a channel is connected by hand.
   */
  scripted: z.boolean().optional(),
});
export type SandboxChannelSettings = z.output<typeof sandboxChannelSettingsSchema>;

export const sandboxSettingsSchema = z.object({
  /** Extra parts after the root (engine multi-part support; not exposed in the M1 composer). */
  thread: z
    .array(
      z.object({
        text: z.string().max(SANDBOX_TEXT_MAX),
        delayAfterPrevSeconds: z.number().int().min(0).max(86_400).default(0),
      }),
    )
    .max(10)
    .optional(),
  firstComment: z.string().max(SANDBOX_TEXT_MAX).optional(),
  /** Faults to inject for this post's parts, in order of use. */
  faults: z.array(z.enum(SANDBOX_FAULTS)).max(20).optional(),
});
export type SandboxSettings = z.output<typeof sandboxSettingsSchema>;

const SANDBOX_IMAGE_RULES = {
  formats: ['jpeg', 'png', 'webp', 'heic', 'gif'],
  convertible: [],
  maxBytes: 30 * MB,
} as const;

const SANDBOX_VIDEO_RULES = {
  containers: ['mp4', 'mov', 'webm'],
  otherContainers: 'fixable',
  videoCodecs: ['h264', 'hevc', 'vp9', 'av1'],
  otherCodecs: 'pass',
  maxBytes: 2 * 1024 * MB,
  hdr: 'pass',
  noAudio: 'pass',
  fixProfile: 'sandbox_mp4',
} as const;

export const sandboxPlatform = {
  id: 'sandbox',
  name: 'Sandbox',
  version: '1',
  connect: 'none',
  appCredential: 'none',
  scopes: [],
  postTypes: [{ id: 'post', label: 'Post', media: { min: 0, max: 4, kinds: ['image', 'video'] } }],
  capabilities: {
    nativeSchedule: false,
    readBack: true,
    delete: false,
    metrics: false,
    altText: true,
    firstComment: true,
    threads: true,
  },
  text: {
    maxChars: SANDBOX_TEXT_MAX,
    counting: 'graphemes',
    fields: [
      { id: 'text', label: 'Text', max: SANDBOX_TEXT_MAX, counting: 'graphemes', source: 'piece_text' },
      { id: 'comment', label: 'First comment', max: SANDBOX_TEXT_MAX, counting: 'graphemes', source: 'settings', settingsKey: 'firstComment' },
    ],
  },
  mediaRules: {
    post: { image: SANDBOX_IMAGE_RULES, video: SANDBOX_VIDEO_RULES },
  },
  settingsSchema: sandboxSettingsSchema,
  channelSettingsSchema: sandboxChannelSettingsSchema,
  // Default only: the channel's `idempotency` setting chooses the strategy actually used.
  idempotency: 'native_key',
  // engine.md §16: 0 for text-only, 2 min with media.
  prepareLeadSeconds: ({ media }) => (media.length === 0 ? 0 : 120),
  rate: [{ scope: 'channel', op: 'publish', kind: 'bucket', capacity: 30, windowSeconds: 60 }],
  token: { refresh: 'none', skewSeconds: 0 },
  verifyDelays: [120, 86_400],
  apiVersion: { value: 'sandbox-1' },
  permalink: 'required',
} as const satisfies PlatformData<typeof sandboxSettingsSchema, typeof sandboxChannelSettingsSchema>;
