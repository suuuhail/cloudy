/**
 * The audio box of a reel's settings (platforms/instagram.md §4b). Two tabs, Music and Original
 * sounds, list what Instagram offers as trending; typing searches Instagram's audio library after a
 * pause. Each track can be previewed, and one click picks it. The picked track has a volume for
 * itself and one for the reel's own sound. Saved as `{ id, type, title, artist?, audioVolume,
 * videoVolume }`; covers and previews are shown straight from Meta and never saved.
 */
import { INSTAGRAM_AUDIO_VOLUME, type AudioTrack, type AudioTrackType } from '@cloudclipp/shared';
import { useQuery } from '@tanstack/react-query';
import { Mic, Music, Pause, Play, Search, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Button, IconButton, Input, Segmented, Spinner } from '../../components/ui';
import { problemText } from '../../components/ui/Toast';
import { api } from '../../lib/api';

export interface AudioValue {
  id: string;
  type: AudioTrackType;
  title: string;
  artist?: string;
  audioVolume: number;
  videoVolume: number;
}

function volumeOf(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= INSTAGRAM_AUDIO_VOLUME.min && v <= INSTAGRAM_AUDIO_VOLUME.max ? v : INSTAGRAM_AUDIO_VOLUME.default;
}

export function audioValueOf(value: unknown): AudioValue | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== 'string' || typeof v.title !== 'string') return null;
  if (v.type !== 'music' && v.type !== 'original_sound') return null;
  return {
    id: v.id,
    type: v.type,
    title: v.title,
    ...(typeof v.artist === 'string' && v.artist !== '' ? { artist: v.artist } : {}),
    audioVolume: volumeOf(v.audioVolume),
    videoVolume: volumeOf(v.videoVolume),
  };
}

const SEARCH_DELAY_MS = 400;
const MIN_CHARS = 2;
const TITLE_MAX = 300;

const TYPE_OPTIONS = [
  { value: 'music', label: 'Music', icon: <Music size={13} aria-hidden="true" /> },
  { value: 'original_sound', label: 'Original sounds', icon: <Mic size={13} aria-hidden="true" /> },
] as const;

/** 83 000 ms → "1:23". */
export function formatDuration(ms: number | null): string | null {
  if (ms === null || ms < 0) return null;
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** The second line of a track: artist (or @account) and length. */
function trackDetail(t: AudioTrack): string {
  const who = t.type === 'music' ? t.artist : t.username ? `@${t.username}` : null;
  return [who, formatDuration(t.durationMs)].filter(Boolean).join(' · ') || (t.type === 'music' ? 'Music' : 'Original sound');
}

function TrackIcon({ type, className }: { type: AudioTrackType; className?: string }) {
  return type === 'music' ? <Music size={15} className={className} aria-hidden="true" /> : <Mic size={15} className={className} aria-hidden="true" />;
}

function Cover({ track }: { track: AudioTrack }) {
  const [broken, setBroken] = useState(false);
  if (!track.coverUrl || broken) {
    return (
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-white/70">
        <TrackIcon type={track.type} className="text-muted-strong" />
      </span>
    );
  }
  return <img src={track.coverUrl} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(true)} className="h-10 w-10 shrink-0 rounded-lg object-cover" />;
}

function VolumeSlider({ label, value, onChange }: { label: string; value: number; onChange: (v: number) => void }) {
  const id = useId();
  return (
    <div className="flex items-center gap-3">
      <label htmlFor={id} className="w-40 shrink-0 text-xs font-semibold text-ink-2">
        {label}
      </label>
      <input
        id={id}
        type="range"
        min={INSTAGRAM_AUDIO_VOLUME.min}
        max={INSTAGRAM_AUDIO_VOLUME.max}
        step={1}
        value={value}
        onChange={(e) => {
          const n = Number.parseInt(e.target.value, 10);
          if (Number.isInteger(n)) onChange(Math.min(INSTAGRAM_AUDIO_VOLUME.max, Math.max(INSTAGRAM_AUDIO_VOLUME.min, n)));
        }}
        className="h-2 min-w-0 flex-1 cursor-pointer accent-tone-violet"
      />
      <output htmlFor={id} className="w-8 text-right text-xs font-semibold text-ink tabular-nums">
        {value}
      </output>
    </div>
  );
}

interface Props {
  fieldId: string;
  channelId: string;
  value: unknown;
  onChange: (v: AudioValue | undefined) => void;
  describedBy: string | undefined;
  labelledBy: string;
}

export function AudioSearch({ fieldId, channelId, value, onChange, describedBy, labelledBy }: Props) {
  const chosen = audioValueOf(value);
  const [type, setType] = useState<AudioTrackType>('music');
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [playing, setPlaying] = useState<string | null>(null);
  const player = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setQuery(text.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(t);
  }, [text]);

  // Stop the preview when the box goes away.
  useEffect(() => () => player.current?.pause(), []);

  const searching = query.length >= MIN_CHARS;
  const q = searching ? query : '';
  const list = useQuery({
    queryKey: ['audio', channelId, type, q],
    queryFn: () => api.searchAudio({ params: { id: channelId }, query: q === '' ? { type } : { type, q } }),
    enabled: !chosen,
    retry: false,
    staleTime: q === '' ? 10 * 60_000 : 5 * 60_000,
  });

  function stopPreview(): void {
    player.current?.pause();
    setPlaying(null);
  }

  function togglePreview(t: AudioTrack): void {
    const el = player.current;
    if (!el || !t.previewUrl) return;
    if (playing === t.id) {
      stopPreview();
      return;
    }
    el.pause();
    el.src = t.previewUrl;
    setPlaying(t.id);
    try {
      const started = el.play() as Promise<void> | undefined;
      if (started && typeof started.catch === 'function') started.catch(() => setPlaying(null));
    } catch {
      setPlaying(null);
    }
  }

  function choose(t: AudioTrack): void {
    stopPreview();
    onChange({
      id: t.id,
      type: t.type,
      title: t.title.slice(0, TITLE_MAX),
      ...(t.artist ? { artist: t.artist.slice(0, TITLE_MAX) } : t.username ? { artist: `@${t.username}`.slice(0, TITLE_MAX) } : {}),
      audioVolume: INSTAGRAM_AUDIO_VOLUME.default,
      videoVolume: INSTAGRAM_AUDIO_VOLUME.default,
    });
    setText('');
    setQuery('');
  }

  const audioEl = <audio ref={player} preload="none" onEnded={() => setPlaying(null)} onError={() => setPlaying(null)} className="hidden" />;

  if (chosen) {
    return (
      <div id={fieldId} tabIndex={-1} role="group" aria-labelledby={labelledBy} aria-describedby={describedBy} className="space-y-3 rounded-xl border border-hairline bg-white/55 p-3">
        <div className="flex items-center gap-2.5">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-white/70">
            <TrackIcon type={chosen.type} className="text-tone-violet" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold text-ink">{chosen.title}</p>
            <p className="truncate text-xs text-muted-strong">{[chosen.artist, chosen.type === 'music' ? 'Music' : 'Original sound'].filter(Boolean).join(' · ')}</p>
          </div>
          <Button size="sm" variant="ghost" icon={<X size={14} />} onClick={() => onChange(undefined)} aria-label={`Remove the audio ${chosen.title}`}>
            Remove
          </Button>
        </div>
        <VolumeSlider label={chosen.type === 'music' ? 'Music volume' : 'Added sound volume'} value={chosen.audioVolume} onChange={(v) => onChange({ ...chosen, audioVolume: v })} />
        <VolumeSlider label="Original sound volume" value={chosen.videoVolume} onChange={(v) => onChange({ ...chosen, videoVolume: v })} />
        <p className="text-xs text-muted-strong">1 is almost silent; Instagram does not allow 0. Instagram adds the track when the reel is posted.</p>
        {audioEl}
      </div>
    );
  }

  const typed = text.trim();
  const showing = list.data ?? null;
  const items = showing?.items ?? [];
  const waiting = list.isFetching;
  const error = list.isError ? problemText(list.error, 'Audio search failed') : null;
  const stale = typed.length >= MIN_CHARS && typed !== query;
  const note = showing && items.length === 0 ? (showing.note ?? (q === '' ? 'Instagram offered no trending tracks. Type a name to search.' : 'No tracks matched. Try another name.')) : null;

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>): void {
    if (e.key === 'Enter') {
      const first = stale ? undefined : items[0];
      if (first) {
        e.preventDefault();
        choose(first);
      }
    } else if (e.key === 'Escape' && text !== '') {
      e.preventDefault();
      setText('');
      setQuery('');
    }
  }

  return (
    <div className="space-y-2">
      <Segmented
        size="sm"
        label="Kind of audio"
        value={type}
        onValueChange={(v) => {
          stopPreview();
          setType(v);
        }}
        options={TYPE_OPTIONS}
      />
      <Input
        id={fieldId}
        type="search"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={type === 'music' ? 'Search songs or artists on Instagram' : 'Search original sounds on Instagram'}
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        leading={<Search size={15} />}
        trailing={waiting ? <Spinner size={14} /> : undefined}
        autoComplete="off"
        maxLength={100}
      />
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
      {items.length > 0 ? (
        <>
          <p className="text-xs font-semibold text-muted-strong">{q === '' ? 'Trending on Instagram' : `Results for “${q}”`}</p>
          <ul className="cc-scroll max-h-80 space-y-1 overflow-y-auto" aria-label={type === 'music' ? 'Music' : 'Original sounds'}>
            {items.map((t) => (
              <li key={t.id} className="flex items-center gap-1 rounded-xl hover:bg-white/70">
                <button type="button" className="flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-2 py-1.5 text-left focus-visible:bg-white/70" onClick={() => choose(t)} aria-label={`Use ${t.title}${t.artist ? ` by ${t.artist}` : ''}`}>
                  <Cover track={t} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold text-ink">{t.title}</span>
                    <span className="block truncate text-xs text-muted-strong">{trackDetail(t)}</span>
                  </span>
                </button>
                {t.previewUrl ? (
                  <IconButton
                    size="sm"
                    tooltip={false}
                    icon={playing === t.id ? <Pause size={14} /> : <Play size={14} />}
                    onClick={() => togglePreview(t)}
                    label={`${playing === t.id ? 'Stop' : 'Play'} the preview of ${t.title}`}
                    aria-pressed={playing === t.id}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {audioEl}
    </div>
  );
}
