/** Words the Campaigns pages show for the campaign details' values (ADR 0012). */
import type { CampaignGate, CampaignPlatform, CaptionPart } from '@cloudclipp/shared';

export const PLATFORM_TEXT: Readonly<Record<CampaignPlatform, string>> = {
  instagram: 'Instagram',
  youtube: 'YouTube',
  facebook: 'Facebook',
  tiktok: 'TikTok',
  x: 'X',
};

export const GATE_TEXT: Readonly<Record<CampaignGate, string>> = {
  none: 'No submission',
  'approve-before-post': 'Approved before posting',
  'submit-after-post': 'Link submitted after posting',
};

export const PART_TEXT: Readonly<Record<CaptionPart, string>> = {
  disclosure: 'Disclosure',
  hook: 'Hook',
  tease: 'Tease',
  question: 'Question',
  cta: 'Call to action',
  mentions: 'Mentions',
  hashtags: 'Hashtags',
};
