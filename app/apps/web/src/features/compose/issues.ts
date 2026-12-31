/**
 * The composer's issues panel (ui.md §3.3): every problem across the selected channels, each with
 * where to jump. "Launch" stays disabled while any blocking issue remains.
 */
import { getPlatform, GUEST_MESSAGES, GUEST_TEXT_MAX, measureFields, type Channel, type ChannelMediaValidation, type TargetResult, type VideoProbe } from '@cloudclipp/shared';
import { connectorUi } from '../../lib/connector-ui';
import { healthNeedsReconnect } from '../../lib/states';
import { effectiveText, mediaFitProblems, postTypeOf, type AssetBrief, type ComposeDraft } from './draft';
import { isFieldVisible, settingsFieldId, settingsFields, validateSettings } from './schema-form';

export type IssueSeverity = 'blocking' | 'warning' | 'info';

export interface Issue {
  id: string;
  severity: IssueSeverity;
  message: string;
  channelId?: string;
  /** DOM id to focus when the issue is clicked. */
  focusId?: string;
  /** A fix the media service can make (asset × channel). */
  fix?: { assetId: string; channelId: string; label: string };
}

export interface MediaInfo extends AssetBrief {
  name: string;
  /** Pre-flight rows from the server (GET /api/media/:id). */
  validation: readonly ChannelMediaValidation[];
  video: VideoProbe | null;
}

export interface IssueInput {
  draft: ComposeDraft;
  channels: readonly Channel[];
  media: readonly MediaInfo[];
  /** Assets still uploading. */
  uploading: number;
  /** UTC instant of the scheduled time, or null when invalid; ignored for "now". */
  scheduledAt: Date | null;
  now: number;
  /** Per-target results from the last server answer (422 on launch). */
  serverResults?: readonly TargetResult[];
  /** A guest of the demo (ADR 0023 §5): text only, with a limit, and before the demo ends. */
  guest?: { endsAt: number } | null;
}

export const EDITOR_ID = 'compose-editor';
export const PICKER_ID = 'compose-channels';
export const SCHEDULE_ID = 'compose-schedule-date';
export const overrideId = (channelId: string) => `override-${channelId}`;

export function collectIssues(input: IssueInput): Issue[] {
  const { draft, channels, media, uploading, scheduledAt, now, guest } = input;
  const out: Issue[] = [];
  const selected = draft.channelIds.map((id) => channels.find((c) => c.id === id)).filter((c): c is Channel => Boolean(c));

  if (selected.length === 0) out.push({ id: 'no-channels', severity: 'blocking', message: 'Pick at least one channel.', focusId: PICKER_ID });
  if (!draft.text.trim() && draft.assetIds.length === 0) out.push({ id: 'empty', severity: 'blocking', message: guest ? 'Write something.' : 'Write something or add media.', focusId: EDITOR_ID });
  if (guest && draft.text.length > GUEST_TEXT_MAX) out.push({ id: 'guest-text', severity: 'blocking', message: GUEST_MESSAGES.textLimit, focusId: EDITOR_ID });
  if (uploading > 0) out.push({ id: 'uploading', severity: 'blocking', message: `Waiting for ${uploading} upload${uploading === 1 ? '' : 's'} to finish.` });

  for (const ch of selected) {
    const t = draft.targets[ch.id];
    const settings = t?.settings ?? {};
    const ui = connectorUi(ch.connectorId);
    const platform = getPlatform(ch.connectorId);
    const who = `${ui.short} · ${ch.displayName}`;
    const text = effectiveText(draft, t);
    const textFocus = t?.overrideOn ? overrideId(ch.id) : EDITOR_ID;

    const settingsErrors = validateSettings(ch.connectorId, settings);
    if (guest && t?.overrideOn && t.overrideText.length > GUEST_TEXT_MAX) out.push({ id: `guest-text-${ch.id}`, severity: 'blocking', channelId: ch.id, focusId: textFocus, message: `${who}: ${GUEST_MESSAGES.textLimit}` });

    // Text counters and text rules. Settings-backed fields that the schema already rejects are
    // reported once, through the settings validation below.
    for (const c of measureFields(ch.connectorId, text, settings)) {
      const field = platform.text.fields.find((f) => f.id === c.field);
      const fromSettings = field?.source === 'settings' && field.settingsKey !== undefined;
      if (fromSettings && field?.settingsKey && settingsErrors[field.settingsKey]) continue;
      const focusId = fromSettings && field?.settingsKey ? settingsFieldId(ch.id, field.settingsKey) : textFocus;
      if (c.status === 'over' && c.problems.length === 0) {
        const tooShort = c.used < c.min;
        out.push({ id: `count-${ch.id}-${c.field}`, severity: 'blocking', channelId: ch.id, focusId, message: `${who}: ${c.label} ${tooShort ? `needs at least ${c.min}` : `is ${c.used.toLocaleString('en-US')}/${c.max.toLocaleString('en-US')}`}.` });
      }
      c.problems.forEach((p, i) => out.push({ id: `rule-${ch.id}-${c.field}-${i}`, severity: 'blocking', channelId: ch.id, focusId, message: `${who}: ${p}.` }));
    }

    // Settings from the shared schema.
    const visible = new Set(settingsFields(ch.connectorId).filter((f) => isFieldVisible(f, settings)).map((f) => f.key));
    for (const [key, msg] of Object.entries(settingsErrors)) {
      out.push({ id: `set-${ch.id}-${key}`, severity: 'blocking', channelId: ch.id, ...(visible.has(key) ? { focusId: settingsFieldId(ch.id, key) } : {}), message: `${who}: ${msg}` });
    }

    // Media count and kinds for the post type.
    const pt = postTypeOf(ch.connectorId, settings);
    const ready = media.filter((m) => draft.assetIds.includes(m.id));
    mediaFitProblems(pt, ready, platform.name).forEach((m, i) => out.push({ id: `fit-${ch.id}-${i}`, severity: 'blocking', channelId: ch.id, message: m, ...(visible.has('postType') ? { focusId: settingsFieldId(ch.id, 'postType') } : {}) }));

    // Media pre-flight from the server.
    for (const m of ready) {
      const row = m.validation.find((v) => v.channelId === ch.id);
      if (!row) continue;
      row.results.forEach((r, i) => {
        if (r.status === 'blocking') out.push({ id: `mb-${ch.id}-${m.id}-${i}`, severity: 'blocking', channelId: ch.id, message: `${who}: ${m.name}: ${r.message}` });
        else if (r.status === 'fixable')
          out.push({
            id: `mf-${ch.id}-${m.id}-${i}`,
            severity: 'warning',
            channelId: ch.id,
            message: `${who}: ${m.name}: ${r.message}`,
            fix: { assetId: m.id, channelId: ch.id, label: r.fix?.label ?? `Fix for ${platform.name}` },
          });
        else if (r.severity === 'warning' || r.severity === 'info') out.push({ id: `mi-${ch.id}-${m.id}-${i}`, severity: r.severity, channelId: ch.id, message: `${who}: ${r.message}` });
      });
    }

    // Platform notes (never blocking).
    const videos = ready.map((m) => m.video).filter((v): v is VideoProbe => v !== null);
    (ui.notes?.({ settings, scheduleMode: draft.schedule.mode, videos }) ?? []).forEach((n, i) => out.push({ id: `note-${ch.id}-${i}`, severity: n.tone, channelId: ch.id, message: `${who}: ${n.text}` }));

    if (healthNeedsReconnect(ch.health)) out.push({ id: `health-${ch.id}`, severity: 'warning', channelId: ch.id, message: `${who}: needs reconnecting before it can publish.` });
  }

  // Schedule.
  if (draft.schedule.mode === 'at') {
    if (!scheduledAt) out.push({ id: 'when', severity: 'blocking', message: 'Pick a valid date and time.', focusId: SCHEDULE_ID });
    else if (scheduledAt.getTime() < now - 60_000) out.push({ id: 'past', severity: 'blocking', message: 'That time has passed. Pick a later time or choose Post now.', focusId: SCHEDULE_ID });
    else if (guest && scheduledAt.getTime() >= guest.endsAt) out.push({ id: 'guest-time', severity: 'blocking', message: GUEST_MESSAGES.timeLimit, focusId: SCHEDULE_ID });
  }

  // What the server said last time.
  for (const r of input.serverResults ?? []) {
    r.validation.forEach((v, i) => {
      if (v.status === 'pass') return;
      const ch = channels.find((c) => c.id === r.channelId);
      out.push({ id: `srv-${r.channelId}-${i}`, severity: v.status === 'blocking' ? 'blocking' : 'warning', channelId: r.channelId, message: `${ch ? connectorUi(ch.connectorId).short + ' · ' + ch.displayName : 'Channel'}: ${v.message}` });
    });
  }

  return out;
}

export function hasBlocking(issues: readonly Issue[]): boolean {
  return issues.some((i) => i.severity === 'blocking');
}
