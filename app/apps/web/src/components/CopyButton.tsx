import { Check, Copy } from 'lucide-react';
import { useState } from 'react';
import { IconButton } from './ui';

/** Copies a value to the clipboard (redirect URIs, ids). */
export function CopyButton({ value, label = 'Copy' }: { value: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <IconButton
      size="sm"
      label={done ? 'Copied' : label}
      icon={done ? <Check size={15} strokeWidth={2} className="text-tone-emerald" /> : <Copy size={15} strokeWidth={1.75} />}
      onClick={() => {
        void navigator.clipboard?.writeText(value).then(() => {
          setDone(true);
          window.setTimeout(() => setDone(false), 1500);
        });
      }}
    />
  );
}

/** A read-only value with a copy button. */
export function CopyField({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex items-center gap-2 rounded-control border border-hairline bg-white/75 py-1 pr-1 pl-3">
      <code className="min-w-0 flex-1 truncate font-mono text-xs text-ink" title={value}>
        {value}
      </code>
      <CopyButton value={value} label={label} />
    </div>
  );
}
