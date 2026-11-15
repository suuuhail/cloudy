import type { ConnectorId } from '@cloudclipp/shared';
import type { ReactNode } from 'react';
import { MediaThumb } from '../../components/MediaThumb';
import { Field, Input, RadioCards, Select, Switch, Textarea, ToggleChip } from '../../components/ui';
import { cn } from '../../lib/cn';
import { PlaceSearch } from './PlaceSearch';
import { isFieldVisible, settingsFieldId, settingsFields, type FieldSpec } from './schema-form';
import { TagInput } from './TagInput';

export interface FormAsset {
  id: string;
  kind: 'image' | 'video';
  name: string;
}

interface Props {
  connectorId: ConnectorId;
  channelId: string;
  settings: Record<string, unknown>;
  onChange: (key: string, value: unknown) => void;
  errors: Record<string, string>;
  assets: readonly FormAsset[];
}

function FieldControl({
  f,
  value,
  onChange,
  error,
  fieldId,
  channelId,
  assets,
}: {
  f: FieldSpec;
  value: unknown;
  onChange: (v: unknown) => void;
  error: string | undefined;
  fieldId: string;
  channelId: string;
  assets: readonly FormAsset[];
}) {
  const labelId = `${fieldId}-label`;
  const errId = `${fieldId}-error`;
  const helpId = `${fieldId}-help`;
  const describedBy = [f.hint?.help ? helpId : '', error ? errId : ''].filter(Boolean).join(' ') || undefined;

  // Group-style widgets get a visible label + aria-labelledby; simple inputs use <Field>.
  const group = (control: ReactNode) => (
    <div className="flex flex-col gap-1.5">
      <p id={labelId} className="text-xs font-bold text-ink-2">
        {f.label}
        {f.required ? (
          <span className="text-tone-rose" aria-hidden="true">
            {' '}
            *
          </span>
        ) : null}
      </p>
      {control}
      {f.hint?.help ? (
        <p id={helpId} className="text-xs text-muted-strong">
          {f.hint.help}
        </p>
      ) : null}
      {error ? (
        <p id={errId} className="text-xs font-semibold text-tone-rose" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );

  switch (f.widget) {
    case 'radio-cards':
      return group(<RadioCards id={fieldId} labelledBy={labelId} describedBy={describedBy} invalid={Boolean(error)} value={typeof value === 'string' ? value : undefined} onValueChange={onChange} options={f.options} columns={f.options.length >= 3 ? 3 : 2} size="sm" />);
    case 'yes-no':
      return group(
        <RadioCards
          id={fieldId}
          labelledBy={labelId}
          describedBy={describedBy}
          invalid={Boolean(error)}
          value={value === true ? 'yes' : value === false ? 'no' : undefined}
          onValueChange={(v) => onChange(v === 'yes')}
          options={[
            { value: 'yes', label: f.hint?.yesLabel ?? 'Yes' },
            { value: 'no', label: f.hint?.noLabel ?? 'No' },
          ]}
          columns={2}
          size="sm"
        />,
      );
    case 'switch':
      return (
        <div>
          <Switch id={fieldId} checked={value === undefined ? f.defaultValue === true : value === true} onCheckedChange={onChange} label={f.label} description={f.hint?.help} />
          {error ? <p className="mt-1 text-xs font-semibold text-tone-rose">{error}</p> : null}
        </div>
      );
    case 'select':
      return (
        <Field id={fieldId} label={f.label} required={f.required} error={error} hint={f.hint?.help}>
          <Select value={typeof value === 'string' ? value : ''} onValueChange={(v) => onChange(v || undefined)} options={f.options} {...(f.required ? {} : { placeholder: 'Choose…' })} />
        </Field>
      );
    case 'tags':
      return (
        <Field id={fieldId} label={f.label} required={f.required} error={error} hint={f.hint?.help}>
          <TagInput id={fieldId} value={Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []} onChange={onChange} placeholder="Add a tag" />
        </Field>
      );
    case 'multi-chips': {
      const list = Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
      return group(
        <div id={fieldId} role="group" aria-labelledby={labelId} aria-describedby={describedBy} className="flex flex-wrap gap-1.5">
          {f.options.map((o) => (
            <ToggleChip key={o.value} selected={list.includes(o.value)} onSelectedChange={(on) => onChange(on ? [...list, o.value] : list.filter((x) => x !== o.value))}>
              {o.label}
            </ToggleChip>
          ))}
        </div>,
      );
    }
    case 'textarea':
      return (
        <Field id={fieldId} label={f.label} required={f.required} error={error} hint={f.hint?.help}>
          <Textarea value={typeof value === 'string' ? value : ''} onChange={(e) => onChange(e.target.value)} placeholder={f.hint?.placeholder} />
        </Field>
      );
    case 'milliseconds':
      return (
        <Field id={fieldId} label={f.label} required={f.required} error={error} hint={f.hint?.help}>
          <Input
            type="number"
            inputMode="decimal"
            min={0}
            step={0.1}
            value={typeof value === 'number' ? String(value / 1000) : ''}
            onChange={(e) => {
              const n = Number.parseFloat(e.target.value);
              onChange(Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) : undefined);
            }}
            wrapperClassName="max-w-40"
          />
        </Field>
      );
    case 'number':
      return (
        <Field id={fieldId} label={f.label} required={f.required} error={error} hint={f.hint?.help}>
          <Input
            type="number"
            value={typeof value === 'number' ? String(value) : ''}
            onChange={(e) => {
              const n = Number.parseFloat(e.target.value);
              onChange(Number.isFinite(n) ? n : undefined);
            }}
            wrapperClassName="max-w-40"
          />
        </Field>
      );
    case 'per-image-text': {
      const record = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
      const images = assets.filter((a) => a.kind === 'image');
      return group(
        images.length === 0 ? (
          <p id={fieldId} className="text-xs text-muted-strong" tabIndex={-1}>
            Add images below to describe them.
          </p>
        ) : (
          <div id={fieldId} role="group" aria-labelledby={labelId} aria-describedby={describedBy} className="space-y-2" tabIndex={-1}>
            {images.map((img, i) => (
              <div key={img.id} className="flex items-start gap-2.5">
                <MediaThumb assetId={img.id} kind="image" className="h-12 w-12 shrink-0 rounded-lg" />
                <Textarea
                  aria-label={`${f.label} for image ${i + 1} (${img.name})`}
                  className="min-h-12"
                  rows={2}
                  value={typeof record[img.id] === 'string' ? (record[img.id] as string) : ''}
                  onChange={(e) => onChange({ ...record, [img.id]: e.target.value })}
                  placeholder={`Describe image ${i + 1}`}
                />
              </div>
            ))}
          </div>
        ),
      );
    }
    case 'image-picker': {
      const images = assets.filter((a) => a.kind === 'image');
      return group(
        <RadioCards
          id={fieldId}
          labelledBy={labelId}
          describedBy={describedBy}
          value={typeof value === 'string' ? value : 'none'}
          onValueChange={(v) => onChange(v === 'none' ? undefined : v)}
          size="sm"
          columns={2}
          options={[
            { value: 'none', label: 'Use a frame from the video' },
            ...images.map((img) => ({ value: img.id, label: img.name, icon: <MediaThumb assetId={img.id} kind="image" className="h-8 w-8 rounded-md" /> })),
          ]}
        />,
      );
    }
    case 'place-search':
      return group(<PlaceSearch fieldId={fieldId} channelId={channelId} value={value} onChange={onChange} labelledBy={labelId} describedBy={describedBy} />);
    case 'text':
    default:
      return (
        <Field id={fieldId} label={f.label} required={f.required} error={error} hint={f.hint?.help}>
          <Input value={typeof value === 'string' ? value : ''} onChange={(e) => onChange(e.target.value)} placeholder={f.hint?.placeholder} />
        </Field>
      );
  }
}

/** Per-channel settings form generated from the connector's settings schema (ui.md §3.3). */
export function SettingsForm({ connectorId, channelId, settings, onChange, errors, assets }: Props) {
  const fields = settingsFields(connectorId).filter((f) => isFieldVisible(f, settings));
  if (fields.length === 0) return null;
  return (
    <div className={cn('space-y-4')}>
      {fields.map((f) => (
        <FieldControl key={f.key} f={f} value={settings[f.key]} onChange={(v) => onChange(f.key, v)} error={errors[f.key]} fieldId={settingsFieldId(channelId, f.key)} channelId={channelId} assets={assets} />
      ))}
    </div>
  );
}
