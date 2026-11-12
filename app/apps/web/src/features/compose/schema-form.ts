/**
 * Settings forms generated from the connector's settings schema (ui.md §3.3): the shared zod schema
 * is emitted as JSON Schema (settingsJsonSchema) and each property becomes a field. connector-ui.ts
 * adds labels and widget hints as data, so no screen code branches on a platform.
 */
import { PLATFORMS, settingsJsonSchema, type ConnectorId } from '@cloudclipp/shared';
import { CONNECTOR_UI, type FieldHint, type FieldOption, type FieldWidget } from '../../lib/connector-ui';
import { humanize } from '../../lib/states';

interface JsonProp {
  type?: string | string[];
  enum?: unknown[];
  default?: unknown;
  items?: JsonProp;
  additionalProperties?: JsonProp | boolean;
  anyOf?: JsonProp[];
  minimum?: number;
  maximum?: number;
}

export interface FieldSpec {
  key: string;
  widget: Exclude<FieldWidget, 'hidden'> | 'number';
  label: string;
  required: boolean;
  options: readonly FieldOption[];
  hint: FieldHint | undefined;
  defaultValue: unknown;
}

const cache = new Map<ConnectorId, { props: [string, JsonProp][]; required: string[] }>();

function schemaOf(id: ConnectorId): { props: [string, JsonProp][]; required: string[] } {
  const hit = cache.get(id);
  if (hit) return hit;
  let out: { props: [string, JsonProp][]; required: string[] } = { props: [], required: [] };
  try {
    const js = settingsJsonSchema(id) as { properties?: Record<string, JsonProp>; required?: string[] };
    out = { props: Object.entries(js.properties ?? {}), required: js.required ?? [] };
  } catch {
    // Unrepresentable schema: fall back to the hints alone.
    out = { props: Object.keys(CONNECTOR_UI[id].fieldHints).map((k) => [k, {}]), required: [] };
  }
  cache.set(id, out);
  return out;
}

function unwrap(p: JsonProp): JsonProp {
  if (p.anyOf?.length) return p.anyOf.find((x) => x.type !== 'null') ?? p;
  return p;
}

function inferWidget(p: JsonProp): FieldSpec['widget'] | null {
  const t = unwrap(p);
  const type = Array.isArray(t.type) ? t.type.find((x) => x !== 'null') : t.type;
  if (t.enum?.length) return t.enum.length <= 4 ? 'radio-cards' : 'select';
  if (type === 'boolean') return 'switch';
  if (type === 'string') return 'text';
  if (type === 'integer' || type === 'number') return 'number';
  if (type === 'array') return unwrap(t.items ?? {}).enum?.length ? 'multi-chips' : 'tags';
  if (type === 'object' && t.additionalProperties && typeof t.additionalProperties === 'object') return 'per-image-text';
  return null;
}

/** Visible fields of a connector's settings form, in schema order. */
export function settingsFields(id: ConnectorId): FieldSpec[] {
  const { props, required } = schemaOf(id);
  const hints = CONNECTOR_UI[id].fieldHints;
  const out: FieldSpec[] = [];
  for (const [key, raw] of props) {
    const hint = hints[key];
    if (hint?.widget === 'hidden') continue;
    const p = unwrap(raw);
    const widget = (hint?.widget as FieldSpec['widget'] | undefined) ?? inferWidget(p);
    if (!widget) continue;
    const enumValues = (p.enum ?? unwrap(p.items ?? {}).enum ?? []).map(String);
    const options = hint?.options ?? enumValues.map((v) => ({ value: v, label: humanize(v) }));
    out.push({ key, widget, label: hint?.label ?? humanize(key), required: required.includes(key), options, hint, defaultValue: p.default });
  }
  return out;
}

/** Whether a field is shown for the current settings (showWhen hints). */
export function isFieldVisible(f: FieldSpec, settings: Record<string, unknown>): boolean {
  const w = f.hint?.showWhen;
  return !w || w.equals.includes(settings[w.key]);
}

/** Defaults from the schema (e.g. tags [], categoryId "22", shareToFeed true). Required choices stay unset. */
export function defaultSettings(id: ConnectorId): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, raw] of schemaOf(id).props) {
    const d = unwrap(raw).default;
    if (d !== undefined) out[key] = structuredClone(d);
  }
  return out;
}

/**
 * Drops empty optional values before validation / sending: undefined, '' and empty records. Arrays
 * are kept (an empty tag list is a valid value).
 */
export function cleanSettings(settings: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(settings)) {
    if (v === undefined || v === null || v === '') continue;
    if (typeof v === 'object' && !Array.isArray(v)) {
      const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined && x !== null && x !== '');
      if (entries.length === 0) continue;
      out[k] = Object.fromEntries(entries);
      continue;
    }
    out[k] = v;
  }
  return out;
}

/** Field errors from the shared zod settings schema, keyed by top-level settings key. */
export function validateSettings(id: ConnectorId, settings: Record<string, unknown>): Record<string, string> {
  const hints = CONNECTOR_UI[id].fieldHints;
  const parsed = PLATFORMS[id].settingsSchema.safeParse(cleanSettings(settings));
  if (parsed.success) return {};
  const out: Record<string, string> = {};
  for (const issue of parsed.error.issues) {
    const key = String(issue.path[0] ?? '_');
    if (out[key]) continue;
    const missing = settings[key] === undefined || settings[key] === '';
    const hint = hints[key];
    out[key] = missing ? (hint?.requiredMessage ?? `${hint?.label ?? humanize(key)} is required`) : issue.message;
  }
  return out;
}

/** DOM id of a settings field, so the issues panel can jump to it. */
export function settingsFieldId(channelId: string, key: string): string {
  return `field-${channelId}-${key}`;
}
