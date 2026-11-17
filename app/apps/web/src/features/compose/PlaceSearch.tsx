/**
 * The location box of a post's settings (platforms/instagram.md §4a). Quick picks (the presets,
 * such as Houston, Texas, and the places used on earlier posts) need no typing. Typing a name finds
 * them at once and adds Meta's search when Meta allows it. A pasted Instagram location link,
 * Facebook Page link or Page ID is looked up; when Cloudy cannot learn the place's name, the user
 * names it. The chosen place is saved as `{ id, name, address? }`.
 */
import type { Place } from '@cloudclipp/shared';
import { useQuery } from '@tanstack/react-query';
import { Check, MapPin, Search, X } from 'lucide-react';
import { useEffect, useState, type KeyboardEvent } from 'react';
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

const SEARCH_DELAY_MS = 400;
const MIN_CHARS = 2;
const NAME_MAX = 200;

/** Lower case, no accents, words only: "Hou, TX" → ["hou", "tx"]. */
function words(s: string): string[] {
  const n = s
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  return n === '' ? [] : n.split(' ');
}

/** The quick picks matching what is typed, shown before the server answers. */
function matching(text: string, places: readonly Place[]): Place[] {
  const wanted = words(text);
  if (wanted.length === 0) return [];
  return places.filter((p) => {
    const have = [...words(p.name), ...words(p.address ?? '')];
    return wanted.every((w) => have.some((h) => h.startsWith(w)));
  });
}

function eachOnce(list: readonly Place[]): Place[] {
  const seen = new Set<string>();
  return list.filter((p) => (seen.has(p.id) ? false : (seen.add(p.id), true)));
}

/** The second line of a place in the list. */
function placeDetail(p: Place): string {
  if (p.address) return p.address;
  if (p.source === 'preset') return 'Preset';
  if (p.source === 'recent') return 'Used on an earlier post';
  return p.checked ? 'Facebook Page' : 'Instagram checks this place when the post is prepared.';
}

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
  /** A place found by its link whose name the user confirms or types before it is used. */
  const [naming, setNaming] = useState<{ place: Place; name: string } | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setQuery(text.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(t);
  }, [text]);

  const suggestions = useQuery({
    queryKey: ['places', channelId, ''],
    queryFn: () => api.searchPlaces({ params: { id: channelId } }),
    enabled: !chosen,
    retry: false,
    staleTime: 60_000,
  });
  const searching = !chosen && !naming && query.length >= MIN_CHARS;
  const search = useQuery({
    queryKey: ['places', channelId, query],
    queryFn: () => api.searchPlaces({ params: { id: channelId }, query: { q: query } }),
    enabled: searching,
    retry: false,
    staleTime: 5 * 60_000,
  });

  function reset(): void {
    setText('');
    setQuery('');
    setNaming(null);
  }

  function choose(p: Place): void {
    if (p.nameIsGuess || p.name.trim() === '') {
      setNaming({ place: p, name: p.name });
      return;
    }
    onChange({ id: p.id, name: p.name, ...(p.address ? { address: p.address } : {}) });
    reset();
  }

  function confirmName(): void {
    if (!naming) return;
    const name = naming.name.trim().slice(0, NAME_MAX);
    if (name === '') return;
    onChange({ id: naming.place.id, name, ...(naming.place.address ? { address: naming.place.address } : {}) });
    reset();
  }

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

  if (naming) {
    const unnamed = naming.place.name.trim() === '';
    return (
      <div id={fieldId} tabIndex={-1} role="group" aria-labelledby={labelledBy} aria-describedby={describedBy} className="space-y-2 rounded-xl border border-hairline bg-white/55 p-3">
        <p className="text-xs font-semibold text-ink-2">{unnamed ? 'Cloudy found this place but not its name. What is it called?' : 'Check the name of this place.'}</p>
        <Input
          value={naming.name}
          onChange={(e) => setNaming({ ...naming, name: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              confirmName();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setNaming(null);
            }
          }}
          placeholder="For example: Houston, Texas"
          aria-label="Place name"
          maxLength={NAME_MAX}
          leading={<MapPin size={15} />}
          autoComplete="off"
          // The box was just replaced by this question: the cursor belongs in it.
          autoFocus
        />
        {naming.place.checked ? null : <p className="text-xs text-muted-strong">Instagram checks this place (number {naming.place.id}) when the post is prepared, before it is due.</p>}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="primary" icon={<Check size={14} />} onClick={confirmName} disabled={naming.name.trim() === ''}>
            Use this place
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setNaming(null)}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  const typed = text.trim();
  const quick = suggestions.data?.items ?? [];
  // The server's answer once it is for what is typed now; until then, the quick picks that match.
  const answered = searching && query === typed && search.isSuccess ? search.data : null;
  const results = typed === '' ? [] : eachOnce([...matching(typed, quick), ...(answered?.items ?? [])]);
  const waiting = searching && search.isFetching;
  const error = searching && search.isError ? problemText(search.error, 'Search failed') : null;
  const note = answered && results.length === 0 ? (answered.note ?? "No places matched. Try another name, or paste the place's Instagram location link.") : null;

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>): void {
    if (e.key === 'Enter') {
      const first = results[0];
      if (first) {
        e.preventDefault();
        choose(first);
      }
    } else if (e.key === 'Escape' && text !== '') {
      e.preventDefault();
      reset();
    }
  }

  return (
    <div className="space-y-2">
      <Input
        id={fieldId}
        type="search"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Type a place, or paste its Instagram location link"
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        leading={<Search size={15} />}
        trailing={waiting ? <Spinner size={14} /> : undefined}
        autoComplete="off"
      />
      {typed === '' && quick.length > 0 ? (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Quick picks">
          {quick.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => choose(p)}
              title={p.address ?? undefined}
              aria-label={`Use ${p.name}`}
              className="cc-focus cc-press inline-flex h-8 items-center gap-1.5 rounded-pill border border-hairline bg-white/60 px-3 text-xs font-semibold whitespace-nowrap text-ink-2 [--cc-focus-radius:999px] hover:bg-white"
            >
              <MapPin size={13} className="shrink-0 text-tone-rose" aria-hidden="true" />
              {p.name}
            </button>
          ))}
        </div>
      ) : null}
      {error ? (
        <p className="text-xs font-semibold text-tone-rose" role="alert">
          {error.detail ?? error.title}
        </p>
      ) : null}
      {note ? (
        <p className="text-xs text-muted-strong" role="status">
          {note}
        </p>
      ) : null}
      {results.length > 0 ? (
        <ul className="space-y-1" aria-label="Places">
          {results.map((p) => (
            <li key={p.id}>
              <button type="button" className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left hover:bg-white/70 focus-visible:bg-white/70" onClick={() => choose(p)}>
                <MapPin size={15} className="shrink-0 text-muted-strong" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold text-ink">{p.name || 'Unnamed place'}</span>
                  <span className="block truncate text-xs text-muted-strong">{placeDetail(p)}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
