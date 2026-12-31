/**
 * UI data per connector. connectors.md says the UI must not branch on platform names, so every
 * platform-specific label, form hint, preview style and schedule note lives here, as data, next to the
 * shared platform data (packages/shared/src/platforms). Screens look things up by connector id.
 */
import {
  FACEBOOK_LIMITS,
  INSTAGRAM_LIMITS,
  LINKEDIN_LIMITS,
  PLATFORMS,
  SANDBOX_FAULTS,
  YOUTUBE_LIMITS,
  youtubeLikelyShort,
  youtubeUsesNativeSchedule,
  type ConnectorId,
  type VideoProbe,
  type YoutubePrivacy,
} from '@cloudclipp/shared';

export type FieldWidget = 'radio-cards' | 'switch' | 'text' | 'textarea' | 'tags' | 'select' | 'yes-no' | 'per-image-text' | 'image-picker' | 'milliseconds' | 'multi-chips' | 'place-search' | 'audio-search' | 'hidden';

export interface FieldOption {
  value: string;
  label: string;
  description?: string;
}

export interface FieldHint {
  label: string;
  help?: string;
  widget?: FieldWidget;
  options?: readonly FieldOption[];
  /** Shown only when another settings key has one of these values. */
  showWhen?: { key: string; equals: readonly unknown[] };
  placeholder?: string;
  /** Message when a required value is missing. */
  requiredMessage?: string;
  /** For yes-no: labels of the two answers. */
  yesLabel?: string;
  noLabel?: string;
}

/** The pretend platform (the Sandbox): the only one that connects without any sign-in. Its posts are in the Sandbox feed. */
export function isPretendPlatform(id: ConnectorId): boolean {
  return PLATFORMS[id].connect === 'none';
}

export type PreviewKind = 'square-feed' | 'video-card' | 'text-feed';

export interface ComposeNote {
  tone: 'info' | 'warning';
  text: string;
}

/** What the composer knows when asking for notes. */
export interface NoteContext {
  settings: Record<string, unknown>;
  scheduleMode: 'now' | 'at' | 'draft';
  videos: readonly VideoProbe[];
}

export interface ConnectorUi {
  /** Short label for counters ("IG 1,980/2,200"). */
  short: string;
  /** Brand-neutral accent for the glyph tile. */
  color: string;
  /** Label of the text-override box in the per-channel tab. */
  overrideLabel: string;
  previewKind: PreviewKind;
  /** Character cutoff for "…more" in previews when the platform data gives none. */
  previewCutoff: number;
  fieldHints: Readonly<Record<string, FieldHint>>;
  /** Read-only "publish mode" line for the per-channel tab. */
  publishMode?: (ctx: NoteContext) => string | null;
  /** Notes shown in the tab, schedule bar and issues panel (never blocking). */
  notes?: (ctx: NoteContext) => ComposeNote[];
  /** Small badges on the preview card (e.g. "Short"). */
  previewBadges?: (ctx: NoteContext) => string[];
  connect: {
    blurb: string;
    /** "Before you start" checklist (token paste flows). */
    checklist?: readonly string[];
    /** Guide shown in the help drawer. */
    guide?: GuideId;
    /** Where to find the token (token paste flows). */
    tokenHelp?: string;
    /** Where to find how long the token lasts (token paste flows). */
    expiryHelp?: string;
    /** Button text that starts an OAuth flow. */
    oauthLabel?: string;
    /** OAuth flows: what to do when the owner's platform app is not saved yet. */
    appHelp?: string;
    /** OAuth flows: what happens after pressing the sign-in button. */
    signInHelp?: string;
    /** OAuth flows: what a client ID of this platform looks like. */
    clientIdPlaceholder?: string;
    /**
     * Token paste flows: `lifetime` asks how long the token lasts (Instagram, platforms/instagram.md §3);
     * `pick-page` lets the person pick one of the token's Pages, and the server reads the expiry
     * (Facebook, platforms/facebook.md §2). Default: `lifetime`.
     */
    tokenFlow?: 'lifetime' | 'pick-page';
  };
  /** Words for the channel card quota line. */
  quotaNoun: string;
}

export type GuideId = 'connect-instagram' | 'connect-facebook' | 'connect-youtube' | 'connect-linkedin' | 'public-media-tunnel';

/** YouTube video categories (YouTube Data API videoCategories, assignable ids). */
export const YOUTUBE_CATEGORIES: readonly FieldOption[] = [
  { value: '1', label: 'Film & Animation' },
  { value: '2', label: 'Autos & Vehicles' },
  { value: '10', label: 'Music' },
  { value: '15', label: 'Pets & Animals' },
  { value: '17', label: 'Sports' },
  { value: '19', label: 'Travel & Events' },
  { value: '20', label: 'Gaming' },
  { value: '22', label: 'People & Blogs' },
  { value: '23', label: 'Comedy' },
  { value: '24', label: 'Entertainment' },
  { value: '25', label: 'News & Politics' },
  { value: '26', label: 'Howto & Style' },
  { value: '27', label: 'Education' },
  { value: '28', label: 'Science & Technology' },
  { value: '29', label: 'Nonprofits & Activism' },
];

const FAULT_LABEL: Record<(typeof SANDBOX_FAULTS)[number], string> = {
  reject_validation: 'Reject (validation)',
  reject_policy: 'Reject (policy)',
  rate_limit: '429 rate limit',
  server_error_before_create: '5xx before create',
  server_error_after_create: '5xx after create',
  commit_then_hang: 'Create, then hang',
  slow: 'Slow answer',
  read_after_write_delay: 'Lookup delay',
};

function youtubePrivacy(settings: Record<string, unknown>): YoutubePrivacy | undefined {
  const p = settings.privacy;
  return p === 'public' || p === 'unlisted' || p === 'private' ? p : undefined;
}

export const CONNECTOR_UI: Readonly<Record<ConnectorId, ConnectorUi>> = {
  instagram: {
    short: 'IG',
    color: '#d946ef',
    overrideLabel: 'Caption for this channel',
    previewKind: 'square-feed',
    previewCutoff: 125,
    quotaNoun: 'posts left (24 h)',
    fieldHints: {
      postType: {
        label: 'Post type',
        widget: 'radio-cards',
        options: [
          { value: 'image', label: 'Image', description: 'One photo (JPEG).' },
          { value: 'carousel', label: 'Carousel', description: `${INSTAGRAM_LIMITS.carouselMinItems}–${INSTAGRAM_LIMITS.carouselMaxItems} photos or videos.` },
          { value: 'reel', label: 'Reel', description: 'One video, 3 s to 15 min.' },
        ],
        requiredMessage: 'Choose a post type',
      },
      altTexts: {
        label: 'Alt text',
        widget: 'per-image-text',
        help: `Describes each image for people using screen readers (up to ${INSTAGRAM_LIMITS.altTextMaxChars} characters).`,
        showWhen: { key: 'postType', equals: ['image', 'carousel'] },
      },
      shareToFeed: { label: 'Also share to the main feed', widget: 'switch', showWhen: { key: 'postType', equals: ['reel'] } },
      coverAssetId: {
        label: 'Cover image',
        widget: 'image-picker',
        help: 'Optional. Takes precedence over the cover frame.',
        showWhen: { key: 'postType', equals: ['reel'] },
      },
      thumbOffsetMs: {
        label: 'Cover frame (seconds into the video)',
        widget: 'milliseconds',
        showWhen: { key: 'postType', equals: ['reel'] },
      },
      location: {
        label: 'Location',
        widget: 'place-search',
        help: "Optional. Choose a quick pick, type the place's name, or paste its Instagram location link (or its Facebook Page link).",
      },
      audio: {
        label: 'Audio',
        widget: 'audio-search',
        help: "Optional. Music or an original sound from Instagram's own library; Instagram adds it when the reel is posted.",
        showWhen: { key: 'postType', equals: ['reel'] },
      },
    },
    connect: {
      blurb: 'Paste a token from your own Meta app (Unified login, development mode, no review needed).',
      checklist: [
        'Your Instagram account is Professional (Business or Creator).',
        'Your Meta app is owned by your business portfolio and stays in Development mode.',
        'Its Unified login configuration has instagram_basic and instagram_content_publish.',
        'Your account is an Instagram Tester on the app, and you accepted the invite.',
        'You generated a token for this account and copied it (Meta shows it only once).',
        'You know how long the token lasts (the configuration preview shows it).',
      ],
      guide: 'connect-instagram',
      tokenHelp: 'App dashboard → Use cases → Instagram API → Customize → API setup with Unified login → Generate access tokens → Generate token.',
      expiryHelp: "Your Meta app's login configuration shows it (API setup with Unified login → the configuration preview).",
    },
  },
  youtube: {
    short: 'YT',
    color: '#ef4444',
    overrideLabel: 'Description',
    previewKind: 'video-card',
    previewCutoff: 160,
    quotaNoun: 'uploads left today',
    fieldHints: {
      title: { label: 'Title', widget: 'text', placeholder: 'What is this video about?', requiredMessage: 'Add a title' },
      // The description is the text override above (one place to write it).
      description: { label: 'Description', widget: 'hidden' },
      tags: { label: 'Tags', widget: 'tags', help: `Press Enter or comma to add. Total up to ${YOUTUBE_LIMITS.tagsMaxLength} characters.` },
      categoryId: { label: 'Category', widget: 'select', options: YOUTUBE_CATEGORIES },
      privacy: {
        label: 'Privacy',
        widget: 'radio-cards',
        options: [
          { value: 'public', label: 'Public', description: 'Everyone can watch.' },
          { value: 'unlisted', label: 'Unlisted', description: 'Anyone with the link.' },
          { value: 'private', label: 'Private', description: 'Only you.' },
        ],
        requiredMessage: 'Choose who can watch',
      },
      madeForKids: {
        label: 'Is this video made for kids?',
        widget: 'yes-no',
        help: 'Required on every video by law (COPPA). CloudClipp never pre-selects it.',
        yesLabel: "Yes, it's made for kids",
        noLabel: "No, it's not made for kids",
        requiredMessage: 'Choose whether this video is made for kids',
      },
    },
    publishMode: ({ settings, scheduleMode }) => {
      const privacy = youtubePrivacy(settings);
      if (scheduleMode === 'now') return 'Uploads now.';
      if (scheduleMode === 'draft') return 'Draft: nothing is uploaded.';
      if (!privacy) return 'Choose a privacy setting to see how it publishes.';
      return youtubeUsesNativeSchedule(privacy, scheduleMode)
        ? 'Uploads early and YouTube publishes it at the exact time.'
        : 'Uploads at the scheduled time (CloudClipp must be running then).';
    },
    notes: ({ settings, scheduleMode, videos }) => {
      const out: ComposeNote[] = [];
      const privacy = youtubePrivacy(settings);
      if (privacy && youtubeUsesNativeSchedule(privacy, scheduleMode)) {
        out.push({ tone: 'info', text: 'Uploads early and YouTube publishes it at the exact time.' });
      }
      for (const v of videos) {
        const w = v.rotation % 180 === 0 ? v.width : v.height;
        const h = v.rotation % 180 === 0 ? v.height : v.width;
        if (youtubeLikelyShort({ durationSec: v.durationSec, width: w, height: h })) {
          out.push({ tone: 'info', text: 'Will appear as a Short.' });
          if (v.durationSec > YOUTUBE_LIMITS.shortsWarnDurationSec) {
            out.push({ tone: 'warning', text: 'Close to 3:00: it may end up as a regular video instead of a Short.' });
          }
        }
        if (v.durationSec > YOUTUBE_LIMITS.unverifiedWarnDurationSec) {
          out.push({ tone: 'warning', text: 'Longer than 15 minutes: unverified channels may be refused. Verify your channel first.' });
        }
      }
      return out;
    },
    previewBadges: ({ videos }) =>
      videos.some((v) => youtubeLikelyShort({ durationSec: v.durationSec, width: v.rotation % 180 === 0 ? v.width : v.height, height: v.rotation % 180 === 0 ? v.height : v.width })) ? ['Short'] : [],
    connect: {
      blurb: 'Sign in with Google through your own Google Cloud OAuth client.',
      guide: 'connect-youtube',
      oauthLabel: 'Continue with Google',
      appHelp: 'First, add your own YouTube app: create an OAuth client of type Web application in Google Cloud and paste its ID and secret here.',
      signInHelp: "You'll pick your Google account and channel. Google may say it hasn't verified this app: that's expected for your own app. Choose Advanced → Go to CloudClipp, then allow access.",
      clientIdPlaceholder: '1234567890-abc.apps.googleusercontent.com',
    },
  },
  linkedin: {
    short: 'LI',
    color: '#2563eb',
    overrideLabel: 'Text for this channel',
    previewKind: 'text-feed',
    previewCutoff: 210,
    quotaNoun: 'posts left today',
    fieldHints: {
      postType: {
        label: 'Post type',
        widget: 'radio-cards',
        options: [
          { value: 'text', label: 'Text', description: 'Words only.' },
          { value: 'image', label: 'Image', description: 'One photo.' },
          { value: 'images', label: 'Images', description: `${LINKEDIN_LIMITS.multiImageMin}–${LINKEDIN_LIMITS.multiImageMax} photos.` },
          { value: 'video', label: 'Video', description: 'One MP4, 3 s to 30 min.' },
        ],
        requiredMessage: 'Choose a post type',
      },
      visibility: {
        label: 'Who can see it',
        widget: 'radio-cards',
        options: [
          { value: 'PUBLIC', label: 'Anyone', description: 'On and off LinkedIn.' },
          { value: 'CONNECTIONS', label: 'Connections only', description: 'People you are connected to.' },
        ],
      },
      altTexts: {
        label: 'Alt text',
        widget: 'per-image-text',
        help: `Describes each image for people using screen readers. Under ${LINKEDIN_LIMITS.altTextRecommendedChars} characters reads best.`,
        showWhen: { key: 'postType', equals: ['image', 'images'] },
      },
      videoTitle: { label: 'Video title', widget: 'text', placeholder: 'Optional', showWhen: { key: 'postType', equals: ['video'] } },
    },
    publishMode: ({ scheduleMode }) => {
      if (scheduleMode === 'now') return 'Posts now.';
      if (scheduleMode === 'draft') return 'Draft: nothing is posted.';
      return 'Posts at the scheduled time. Photos and video upload a few minutes ahead.';
    },
    notes: ({ videos }) => {
      const out: ComposeNote[] = [];
      if (videos.some((v) => v.durationSec > LINKEDIN_LIMITS.videoWarnDurationSec)) {
        out.push({ tone: 'warning', text: 'Longer than 15 minutes: LinkedIn may refuse it on a personal profile.' });
      }
      return out;
    },
    connect: {
      blurb: 'Sign in with LinkedIn through your own LinkedIn app. Posts go to your personal profile.',
      guide: 'connect-linkedin',
      oauthLabel: 'Continue with LinkedIn',
      appHelp: 'First, add your own LinkedIn app: create one in the LinkedIn Developer Portal, add the products "Share on LinkedIn" and "Sign In with LinkedIn using OpenID Connect", and paste its client ID and secret here.',
      signInHelp: "You'll sign in to LinkedIn and allow your app to post for you. LinkedIn ends that permission after 60 days, so you reconnect about every two months.",
      clientIdPlaceholder: '86abcd1efgh2ij',
    },
  },
  facebook: {
    short: 'FB',
    color: '#0284c7',
    overrideLabel: 'Text for this Page',
    previewKind: 'square-feed',
    previewCutoff: 125,
    quotaNoun: 'posts left (24 h)',
    fieldHints: {
      postType: {
        label: 'Post type',
        widget: 'radio-cards',
        options: [
          { value: 'text', label: 'Text', description: 'Words only.' },
          { value: 'image', label: 'Photo', description: 'One photo (JPEG, PNG or GIF, up to 10 MB).' },
          { value: 'reel', label: 'Reel', description: `One vertical video, ${FACEBOOK_LIMITS.reelMinDurationSec} to ${FACEBOOK_LIMITS.reelMaxDurationSec} seconds.` },
        ],
        requiredMessage: 'Choose a post type',
      },
      title: { label: 'Reel title', widget: 'text', placeholder: 'Optional', showWhen: { key: 'postType', equals: ['reel'] } },
      altTexts: {
        label: 'Alt text',
        widget: 'per-image-text',
        help: `Describes the photo for people using screen readers (up to ${FACEBOOK_LIMITS.altTextMaxChars} characters).`,
        showWhen: { key: 'postType', equals: ['image'] },
      },
    },
    publishMode: ({ scheduleMode, settings }) => {
      if (scheduleMode === 'now') return 'Posts now.';
      if (scheduleMode === 'draft') return 'Draft: nothing is posted.';
      return settings.postType === 'reel' ? 'Uploads 20 minutes ahead and goes live at the scheduled time.' : 'Posts at the scheduled time.';
    },
    notes: ({ settings, videos }) => {
      const out: ComposeNote[] = [];
      if (settings.postType === 'reel' && videos.some((v) => v.durationSec > FACEBOOK_LIMITS.reelMaxDurationSec)) {
        out.push({ tone: 'warning', text: `Facebook reels can be at most ${FACEBOOK_LIMITS.reelMaxDurationSec} seconds.` });
      }
      return out;
    },
    connect: {
      blurb: 'Paste a token from your own Meta app (the same app as Instagram). Posts go to a Facebook Page.',
      checklist: [
        'You manage a Facebook Page (posts go to the Page, not to a personal profile).',
        'Your Facebook account has a role on your Meta app (you are its admin), and the app stays in Development mode.',
        'The app has the Page permissions: pages_show_list, pages_read_engagement, pages_manage_posts, pages_read_user_content.',
        'In Graph API Explorer you generated a User token with those permissions and ticked your Page.',
        'You extended it to a long-lived token in the Access Token Debugger and copied it.',
      ],
      guide: 'connect-facebook',
      tokenHelp: 'Graph API Explorer → User Token with the four Page permissions → Access Token Debugger → Extend Access Token. Paste the long-lived token.',
      tokenFlow: 'pick-page',
    },
  },
  sandbox: {
    short: 'SB',
    color: '#7c3aed',
    overrideLabel: 'Text for this channel',
    previewKind: 'text-feed',
    previewCutoff: 280,
    quotaNoun: 'posts left',
    fieldHints: {
      thread: { label: 'Thread', widget: 'hidden' },
      firstComment: { label: 'First comment', widget: 'hidden' },
      faults: {
        label: 'Inject faults (testing)',
        widget: 'multi-chips',
        help: 'Applied to this post, in order, on top of the channel’s behaviour profile.',
        options: SANDBOX_FAULTS.map((f) => ({ value: f, label: FAULT_LABEL[f] })),
      },
    },
    connect: {
      blurb: 'A built-in fake platform for demos and testing. No account needed.',
    },
  },
};

export function connectorUi(id: ConnectorId): ConnectorUi {
  return CONNECTOR_UI[id];
}

/** OAuth start URL for a connector that signs in on its platform (GET /api/connect/:id/start). */
export function oauthStartUrl(id: ConnectorId, reconnectChannelId?: string): string {
  return `/api/connect/${encodeURIComponent(id)}/start${reconnectChannelId ? `?reconnectChannelId=${encodeURIComponent(reconnectChannelId)}` : ''}`;
}

/** Redirect URIs to register when the server list is unavailable (see the connector's guide). */
export function defaultRedirectUris(id: ConnectorId): string[] {
  return [`http://localhost:5173/api/connect/${id}/callback`, `http://localhost:8787/api/connect/${id}/callback`];
}
