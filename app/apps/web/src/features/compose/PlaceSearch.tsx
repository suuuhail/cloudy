/**
 * The location box of a post's settings (platforms/instagram.md §4a): search a place by name, or
 * paste its Facebook Page link or id. The search runs through the channel's own connection; the
 * chosen place is saved as `{ id, name, address? }`.
 */
import type { Place } from '@cloudclipp/shared';
import { useQuery } from '@tanstack/react-query';
import { MapPin, Search, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button, Input, Spinner } from '../../components/ui';
import { problemText } from '../../components/ui/Toast';
import { api } from '../../lib/api';

export interface PlaceValue {
  id: string;
  name: string;
  address?: string;
}

export function placeValueOf(value: unknown): PlaceValue | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== 'string' || typeof v.name !== 'string') return null;
  return { id: v.id, name: v.name, ...(typeof v.address === 'string' && v.address !== '' ? { address: v.address } : {}) };
}

const SEARCH_DELAY_MS = 500;
const MIN_CHARS = 2;

interface Props {
  fieldId: string;
  channelId: string;
  value: unknown;
  onChange: (v: PlaceValue | undefined) => void;
  describedBy: string | undefined;
  labelledBy: string;
}

export function PlaceSearch({ fieldId, channelId, value, onChange, describedBy, labelledBy }: Props) {
  const chosen = placeValueOf(value);
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');

  useEffect(() => {
    const t = setTimeout(() => setQuery(text.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(t);
  }, [text]);

  const enabled = !chosen && query.length >= MIN_CHARS;
  const q = useQuery({
    queryKey: ['places', channelId, query],
    queryFn: () => api.searchPlaces({ params: { id: channelId }, query: { q: query } }),
    enabled,
    retry: false,
    staleTime: 5 * 60_000,
  });

  if (chosen) {
    return (
      <div id={fieldId} tabIndex={-1} aria-labelledby={labelledBy} aria-describedby={describedBy} className="flex items-center gap-2.5 rounded-xl border border-hairline bg-white/55 px-3 py-2">
        <MapPin size={16} className="shrink-0 text-tone-rose" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-ink">{chosen.name}</p>
          {chosen.address ? <p className="truncate text-xs text-muted-strong">{chosen.address}</p> : null}
        </div>
        <Button size="sm" variant="ghost" icon={<X size={14} />} onClick={() => onChange(undefined)} aria-label={`Remove the location ${chosen.name}`}>
          Remove
        </Button>
      </div>
    );
  }

  const items: Place[] = q.data?.items ?? [];
  const waiting = enabled && q.isFetching;
  const error = enabled && q.isError ? problemText(q.error, 'Search failed') : null;

  return (
    <div className="space-y-2">
      <Input
        id={fieldId}
        type="search"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Search a place, or paste its Facebook Page link"
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        leading={<Search size={15} />}
        trailing={waiting ? <Spinner size={14} /> : undefined}
        autoComplete="off"
      />
      {error ? (
        <p className="text-xs font-semibold text-tone-rose" role="alert">
          {error.detail ?? error.title}
        </p>
      ) : null}
      {enabled && q.isSuccess && items.length === 0 ? <p className="text-xs text-muted-strong">No places with a location matched. Try another name, or paste the place's Facebook Page link.</p> : null}
      {items.length > 0 ? (
        <ul className="space-y-1" aria-label="Places">
          {items.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left hover:bg-white/70 focus-visible:bg-white/70"
                onClick={() => {
                  onChange({ id: p.id, name: p.name, ...(p.address ? { address: p.address } : {}) });
                  setText('');
                  setQuery('');
                }}
              >
                <MapPin size={15} className="shrink-0 text-muted-strong" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold text-ink">{p.name}</span>
                  <span className="block truncate text-xs text-muted-strong">
                    {p.address ?? (p.checked ? 'Facebook Page' : 'Cloudy could not check this Page; Instagram checks it when the post is prepared.')}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
