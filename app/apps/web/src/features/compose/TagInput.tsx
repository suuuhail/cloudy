import { X } from 'lucide-react';
import { useState, type KeyboardEvent } from 'react';
import { useFieldControl } from '../../components/ui';

/** Tag list editor: Enter or comma adds, Backspace on an empty input removes the last tag. */
export function TagInput({ value, onChange, placeholder, id }: { value: readonly string[]; onChange: (tags: string[]) => void; placeholder?: string; id?: string }) {
  const [draft, setDraft] = useState('');
  const a11y = useFieldControl(id ? { id } : {});
  const add = (raw: string) => {
    const parts = raw
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    if (!parts.length) return;
    const next = [...value];
    for (const p of parts) if (!next.includes(p)) next.push(p);
    onChange(next);
    setDraft('');
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      add(draft);
    } else if (e.key === 'Backspace' && !draft && value.length) {
      onChange(value.slice(0, -1));
    }
  };
  return (
    <div className="cc-field flex min-h-10 flex-wrap items-center gap-1.5 rounded-control border border-hairline bg-white/75 px-2 py-1.5 hover:bg-white">
      {value.map((t) => (
        <span key={t} className="inline-flex h-7 items-center gap-1 rounded-pill bg-violet-50 pr-1 pl-2.5 text-xs font-semibold text-tone-violet">
          {t}
          <button type="button" onClick={() => onChange(value.filter((x) => x !== t))} className="cc-focus rounded-full p-0.5 hover:bg-white" aria-label={`Remove tag ${t}`}>
            <X size={12} />
          </button>
        </span>
      ))}
      <input
        {...a11y}
        value={draft}
        onChange={(e) => (e.target.value.includes(',') ? add(e.target.value) : setDraft(e.target.value))}
        onKeyDown={onKeyDown}
        onBlur={() => add(draft)}
        placeholder={value.length ? '' : placeholder}
        className="h-7 min-w-24 flex-1 bg-transparent px-1 text-sm text-ink outline-none placeholder:text-muted-strong"
      />
    </div>
  );
}
