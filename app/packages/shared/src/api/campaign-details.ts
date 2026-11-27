/**
 * Campaign details (ADR 0012, docs/spec/campaigns.md "Campaign details"): the Campaigns section
 * of users with **Campaign tools** (the owner, and invited users the owner switched it on for).
 *
 * The details are the posting rules of a campaign: where its clips go and through which channels,
 * how titles and captions are written, what the marketplace asks, and an Active switch. They are
 * the `post` block of the clipping skill's `campaign.profile.json`, kept in Cloudy so they can be
 * edited from the dashboard. Programs on the user's PC read them with an API key.
 *
 * Like the campaign itself they are **labels for the engine**: nothing here changes what is
 * published or when. Active = No stops the PC's hand-offs and runs, never posts already
 * scheduled in Cloudy (the owner's choice, 2026-11-25).
 */
import { z } from 'zod';
import { autoSubmitViewSchema } from './clip-submissions';
import { isoDateTimeSchema, uuidSchema } from './common';
import { CONNECTOR_IDS } from '../platforms/types';

/** Platforms a clipping campaign posts on (Facebook Pages since ADR 0015, for the campaigns that want it). */
export const CAMPAIGN_PLATFORMS = ['instagram', 'youtube', 'facebook', 'tiktok', 'x'] as const;
export type CampaignPlatform = (typeof CAMPAIGN_PLATFORMS)[number];
/** Of those, the ones Cloudy can post itself. TikTok and X are posted by hand (no connector). */
export const CLOUDY_POSTED_PLATFORMS = ['instagram', 'youtube', 'facebook'] as const satisfies readonly CampaignPlatform[];

/** How a marketplace takes a clip: approved before posting, or the live link submitted after. */
export const CAMPAIGN_GATES = ['none', 'approve-before-post', 'submit-after-post'] as const;
export type CampaignGate = (typeof CAMPAIGN_GATES)[number];

/** The kinds of line a caption is built from, in order. */
export const CAPTION_PARTS = ['disclosure', 'hook', 'tease', 'question', 'cta', 'mentions', 'hashtags'] as const;
export type CaptionPart = (typeof CAPTION_PARTS)[number];
export const EMOJI_RULES = ['none', 'cta-only', 'some'] as const;
export const AUDIO_RULES = ['clip-only', 'track-ok'] as const;

/** YouTube refuses a title longer than this. */
export const TITLE_MAX_LIMIT = 100;
/** Instagram refuses a caption longer than this. */
export const CAPTION_MAX_LIMIT = 2200;
/** Instagram takes at most this many hashtags in a post. */
export const HASHTAG_MAX_LIMIT = 5;
/** The longest brief kept with a campaign. */
export const BRIEF_MAX = 20_000;
/** Most channels one campaign may post to. */
export const CAMPAIGN_CHANNELS_MAX = 20;
/** The next-batch reminder of a new campaign: when this many clips are left to post. */
export const DEFAULT_REMIND_AT_CLIPS_LEFT = 3;
/** The highest reminder level. */
export const REMIND_AT_CLIPS_LEFT_MAX = 100;

const text = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((v) => (v === null || v === '' ? null : v));
const lines = (max: number, count: number) => z.array(text(max)).max(count);
const handleSchema = z.string().trim().regex(/^@[A-Za-z0-9._]{1,60}$/, 'A handle starts with @ (letters, digits, dots and underscores).');
const hashtagSchema = z.string().trim().regex(/^#[\p{L}\p{N}_]{1,80}$/u, 'A hashtag starts with # and has no spaces.');
/** The longest link kept. */
export const CAMPAIGN_LINK_MAX = 2048;
const httpsUrlSchema = z
  .string()
  .trim()
  .max(CAMPAIGN_LINK_MAX, `Keep the link to ${CAMPAIGN_LINK_MAX} characters.`)
  .pipe(z.url({ protocol: /^https$/, message: 'Paste the full https:// link.' }));
/** An https link; an empty string means none. */
const httpsLink = z.union([z.literal('').transform(() => null), z.null(), httpsUrlSchema]);

/**
 * The campaign's folder inside the PC's clips folder (`clips/<folder>`): one folder name, never a
 * path, so no drive letter or account name is ever stored in Cloudy.
 */
export const pcFolderSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^\\/:*?"<>|]+$/, 'One folder name inside your clips folder, without \\ / : * ? " < > |.')
  .refine((v) => v !== '.' && v !== '..' && !v.endsWith('.'), 'One folder name inside your clips folder.');

const routeSchema = z.enum(['cloudy', 'manual']);

/** The posting rules of one campaign. Every key is always present; an unset value is null or empty. */
export const campaignDetailsSchema = z
  .object({
    /** Where clips are submitted for pay, e.g. Content Rewards. */
    marketplace: optionalText(80),
    /** The marketplace's own id for the campaign. */
    marketplaceRef: optionalText(120),
    /** The campaign's page on the marketplace (https). */
    submitUrl: httpsLink,
    /** null: not known yet. */
    gate: z.enum(CAMPAIGN_GATES).nullable(),
    /** The deadline of `submit-after-post`; null: none stated. */
    submitWithinMinutes: z.number().int().min(1).max(10_080).nullable(),
    /** The last day a post may go out (YYYY-MM-DD); null: none stated. */
    endsOn: z.iso.date().nullable(),
    /** Each platform the campaign pays on: Cloudy posts it, or the user posts it by hand. A platform not listed is not posted. */
    platforms: z
      .object({
        instagram: routeSchema.optional(),
        youtube: routeSchema.optional(),
        /** A Facebook Page (ADR 0015). Never submitted to a marketplace: Cloudy submits Instagram and YouTube links only. */
        facebook: routeSchema.optional(),
        tiktok: z.literal('manual').optional(),
        x: z.literal('manual').optional(),
      })
      .strict(),
    /** The channels Cloudy posts the campaign to: connected channels of the user's own workspace. */
    channelIds: z.array(uuidSchema).max(CAMPAIGN_CHANNELS_MAX),
    /** A clip goes to one account per platform at most (briefs that ban reposts). */
    onePerPlatform: z.boolean(),
    /** Instagram location, as a short name the PC knows (e.g. houston). */
    place: optionalText(60),
    audio: z.enum(AUDIO_RULES),
    /** The YouTube title; null when the campaign posts no YouTube. */
    title: z.object({ maxChars: z.number().int().min(1).max(TITLE_MAX_LIMIT), style: z.string().trim().max(500) }).nullable(),
    caption: z.object({
      parts: z
        .array(z.enum(CAPTION_PARTS))
        .max(CAPTION_PARTS.length)
        .refine((p) => new Set(p).size === p.length, 'Each part once.'),
      maxChars: z.number().int().min(1).max(CAPTION_MAX_LIMIT),
      emoji: z.enum(EMOJI_RULES),
      style: z.string().trim().max(1000),
    }),
    requiredLines: lines(500, 20),
    /** Handles that must appear; a list inside the list means "any one of these". */
    requiredMentions: z.array(z.union([handleSchema, z.array(handleSchema).min(2).max(5)])).max(10),
    requiredWords: lines(80, 20),
    requiredHashtags: z.array(hashtagSchema).max(HASHTAG_MAX_LIMIT),
    /** [fewest, most] hashtags per post, the required ones included. */
    hashtagCount: z.tuple([z.number().int().min(0).max(HASHTAG_MAX_LIMIT), z.number().int().min(0).max(HASHTAG_MAX_LIMIT)]),
    /** `inCaption`: the text the caption starts with (e.g. #ad), or false for none. `platformLabel`: turn on the platform's paid-partnership label. null: not decided. */
    disclosure: z.object({ inCaption: z.union([z.literal(false), text(60)]).nullable(), platformLabel: z.boolean().nullable() }),
    /** Words that must never appear in a title or caption. */
    bannedWords: lines(80, 50),
    /** Words a person looks at before posting. */
    cautionWords: lines(80, 50),
    linkInBio: httpsLink,
    /** No links in the post text. */
    noUrlsInPost: z.boolean(),
    /** What the user does by hand for each post. */
    byHand: lines(500, 20),
    /** Questions still open. While there is one, the PC's hand-off stops and asks. */
    open: lines(500, 20),
    /** The campaign's folder inside the PC's clips folder. */
    pcFolder: z.union([z.literal('').transform(() => null), z.null(), pcFolderSchema]),
    /**
     * The next-batch reminder: when the clips left to post (`clipsLeft.total`) fall to this many,
     * Cloudy notifies the user to make the next batch. 0: no reminder.
     */
    remindAtClipsLeft: z.number().int().min(0).max(REMIND_AT_CLIPS_LEFT_MAX),
    /** The brief, as text and links, for setting a new campaign up on the PC. */
    brief: z
      .string()
      .max(BRIEF_MAX)
      .nullable()
      .transform((v) => (v === null || v.trim() === '' ? null : v)),
    notes: optionalText(4000),
  })
  .superRefine((d, ctx) => {
    if (d.submitWithinMinutes !== null && d.gate !== 'submit-after-post') {
      ctx.addIssue({ code: 'custom', path: ['submitWithinMinutes'], message: 'A submission deadline goes with "link submitted after posting".' });
    }
    const [fewest, most] = d.hashtagCount;
    if (fewest > most) ctx.addIssue({ code: 'custom', path: ['hashtagCount'], message: 'The fewest hashtags cannot be more than the most.' });
    if (d.requiredHashtags.length > most) ctx.addIssue({ code: 'custom', path: ['hashtagCount'], message: 'Leave room for the required hashtags.' });
  });
export type CampaignDetails = z.output<typeof campaignDetailsSchema>;
export type CampaignDetailsInput = z.input<typeof campaignDetailsSchema>;

/** The details of a campaign nobody has filled in yet. */
export function emptyCampaignDetails(): CampaignDetails {
  return {
    marketplace: null,
    marketplaceRef: null,
    submitUrl: null,
    gate: null,
    submitWithinMinutes: null,
    endsOn: null,
    platforms: {},
    channelIds: [],
    onePerPlatform: true,
    place: null,
    audio: 'clip-only',
    title: null,
    caption: { parts: ['hook', 'tease', 'question', 'hashtags'], maxChars: CAPTION_MAX_LIMIT, emoji: 'some', style: '' },
    requiredLines: [],
    requiredMentions: [],
    requiredWords: [],
    requiredHashtags: [],
    hashtagCount: [3, HASHTAG_MAX_LIMIT],
    disclosure: { inCaption: null, platformLabel: null },
    bannedWords: [],
    cautionWords: [],
    linkInBio: null,
    noUrlsInPost: true,
    byHand: [],
    open: [],
    pcFolder: null,
    remindAtClipsLeft: DEFAULT_REMIND_AT_CLIPS_LEFT,
    brief: null,
    notes: null,
  };
}

/** A channel the campaign posts to, as the Campaigns page shows it. `removed`: no longer connected. */
export const campaignChannelSchema = z.object({
  id: uuidSchema,
  connectorId: z.enum(CONNECTOR_IDS).nullable(),
  displayName: z.string(),
  handle: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  removed: z.boolean(),
});
export type CampaignChannel = z.infer<typeof campaignChannelSchema>;

/**
 * The campaign's clips that have not gone out yet: videos of its posts with a delivery still to
 * publish (a draft, or scheduled and on its way). A clip posted to Instagram and YouTube counts
 * once, until both are out. `drafts`: those of them with no time yet.
 */
export const clipsLeftSchema = z.object({ total: z.number().int().min(0), drafts: z.number().int().min(0) });
export type ClipsLeft = z.infer<typeof clipsLeftSchema>;

/** One campaign with its details. */
export const campaignDetailViewSchema = z.object({
  id: uuidSchema,
  name: z.string(),
  active: z.boolean(),
  /** When Active last changed; null: never changed. */
  activeChangedAt: isoDateTimeSchema.nullable(),
  details: campaignDetailsSchema,
  /** null: never saved (the details shown are the empty ones). */
  detailsUpdatedAt: isoDateTimeSchema.nullable(),
  channels: z.array(campaignChannelSchema),
  clipsLeft: clipsLeftSchema,
  /** "Submit automatically" to Content Rewards (ADR 0013). Older servers send none. */
  autoSubmit: autoSubmitViewSchema.default({ on: false, since: null, dryRun: false, possible: false }),
  createdAt: isoDateTimeSchema,
});
export type CampaignDetailView = z.infer<typeof campaignDetailViewSchema>;

/** GET /api/campaign-details */
export const listCampaignDetailsResponseSchema = z.object({ items: z.array(campaignDetailViewSchema) });
export type ListCampaignDetailsResponse = z.infer<typeof listCampaignDetailsResponseSchema>;

/** GET /api/campaign-details/:id, PUT /api/campaign-details/:id, PUT /api/campaign-details/:id/active */
export const campaignDetailResponseSchema = z.object({ campaign: campaignDetailViewSchema });
export type CampaignDetailResponse = z.infer<typeof campaignDetailResponseSchema>;

/** PUT /api/campaign-details/:id: the whole set of details, replacing the stored one. */
export const putCampaignDetailsBodySchema = z.object({ details: campaignDetailsSchema });
export type PutCampaignDetailsBody = z.input<typeof putCampaignDetailsBodySchema>;

/** PUT /api/campaign-details/:id/active */
export const setCampaignActiveBodySchema = z.object({ active: z.boolean() });
export type SetCampaignActiveBody = z.input<typeof setCampaignActiveBodySchema>;
