import { z } from 'zod';
import { countText, countHashtags, countMentions, counterStatus, hasAngleBrackets, youtubeTagsLength, type CounterStatus } from '../text';
import { facebookPlatform } from './facebook';
import { instagramPlatform } from './instagram';
import { linkedinPlatform } from './linkedin';
import { sandboxPlatform } from './sandbox';
import { CONNECTOR_IDS, type ConnectorId, type PlatformData, type TextFieldDef } from './types';
import { youtubePlatform } from './youtube';

export * from './types';
export * from './instagram';
export * from './youtube';
export * from './linkedin';
export * from './facebook';
export * from './sandbox';

export const PLATFORMS = {
  instagram: instagramPlatform,
  youtube: youtubePlatform,
  linkedin: linkedinPlatform,
  facebook: facebookPlatform,
  sandbox: sandboxPlatform,
} as const satisfies Record<ConnectorId, PlatformData>;

export const connectorIdSchema = z.enum(CONNECTOR_IDS);

export function getPlatform(id: ConnectorId): PlatformData {
  return PLATFORMS[id];
}

export function isConnectorId(v: unknown): v is ConnectorId {
  return typeof v === 'string' && (CONNECTOR_IDS as readonly string[]).includes(v);
}

/** Settings schema emitted as JSON Schema (for GET /api/connectors and generated forms). */
export function settingsJsonSchema(id: ConnectorId): Record<string, unknown> {
  return z.toJSONSchema(PLATFORMS[id].settingsSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
}

export interface FieldCounter {
  field: TextFieldDef['id'];
  label: string;
  used: number;
  max: number;
  min: number;
  status: CounterStatus;
  /** Extra problems (hashtag / mention limits, angle brackets). */
  problems: string[];
}

/**
 * Live counters for the composer (ui.md §3.3, e.g. "IG 1,980/2,200"). `text` is the piece text or the
 * channel's override; `settings` is the (possibly partial) post settings object.
 */
export function measureFields(id: ConnectorId, text: string, settings: Record<string, unknown> = {}): FieldCounter[] {
  const platform = PLATFORMS[id];
  const out: FieldCounter[] = [];
  for (const f of platform.text.fields as readonly TextFieldDef[]) {
    let used = 0;
    const problems: string[] = [];
    if (f.source === 'piece_text') {
      used = f.counting === 'youtube_tags' ? 0 : countText(text, f.counting);
      if (f.forbidAngleBrackets && hasAngleBrackets(text)) problems.push(`${f.label} must not contain < or >`);
      if (f.maxHashtags !== undefined && countHashtags(text) > f.maxHashtags) problems.push(`At most ${f.maxHashtags} hashtags`);
      if (f.maxMentions !== undefined && countMentions(text) > f.maxMentions) problems.push(`At most ${f.maxMentions} @mentions`);
    } else {
      const value = f.settingsKey ? settings[f.settingsKey] : undefined;
      if (f.counting === 'youtube_tags') {
        used = Array.isArray(value) ? youtubeTagsLength(value.filter((v): v is string => typeof v === 'string')) : 0;
      } else if (typeof value === 'string') {
        used = countText(value, f.counting);
        if (f.forbidAngleBrackets && hasAngleBrackets(value)) problems.push(`${f.label} must not contain < or >`);
      } else if (value && typeof value === 'object') {
        // e.g. altTexts: the longest entry counts
        const counting = f.counting;
        used = Math.max(0, ...Object.values(value).filter((v): v is string => typeof v === 'string').map((v) => countText(v, counting)));
      }
    }
    const min = f.min ?? 0;
    const status = problems.length ? 'over' : f.required || used > 0 ? counterStatus(used, f.max, min) : counterStatus(used, f.max, 0);
    out.push({ field: f.id, label: f.label, used, max: f.max, min, status, problems });
  }
  return out;
}
