import { Check, Copy } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { cn } from '../lib/cn';
import { parseMarkdown, type Block, type Inline } from '../lib/markdown';

export interface MarkdownProps {
  source: string;
  /** Called for relative links (e.g. another guide). Return true when handled. */
  onRelativeLink?: (href: string) => boolean;
  className?: string;
}

function CopyCode({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="cc-focus absolute top-2 right-2 inline-flex items-center gap-1 rounded-md bg-white/10 px-2 py-1 text-[11px] font-semibold text-white/90 hover:bg-white/20"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          window.setTimeout(() => setDone(false), 1500);
        });
      }}
    >
      {done ? <Check size={12} /> : <Copy size={12} />}
      {done ? 'Copied' : 'Copy'}
    </button>
  );
}

function renderInline(nodes: readonly Inline[], onRelativeLink: MarkdownProps['onRelativeLink'], keyBase: string): ReactNode[] {
  return nodes.map((n, i) => {
    const key = `${keyBase}.${i}`;
    switch (n.t) {
      case 'text':
        return n.v;
      case 'code':
        return (
          <code key={key} className="rounded-md bg-slate-100 px-1.5 py-0.5 font-mono text-[0.85em] text-ink">
            {n.v}
          </code>
        );
      case 'strong':
        return (
          <strong key={key} className="font-bold text-ink">
            {renderInline(n.c, onRelativeLink, key)}
          </strong>
        );
      case 'em':
        return <em key={key}>{renderInline(n.c, onRelativeLink, key)}</em>;
      case 'link': {
        const children = renderInline(n.c, onRelativeLink, key);
        if (/^https?:\/\//i.test(n.href)) {
          return (
            <a key={key} href={n.href} target="_blank" rel="noreferrer noopener" className="cc-focus font-semibold text-tone-violet underline decoration-tone-violet/30 underline-offset-2 hover:decoration-tone-violet">
              {children}
            </a>
          );
        }
        return (
          <button
            key={key}
            type="button"
            onClick={() => onRelativeLink?.(n.href)}
            className="cc-focus font-semibold text-tone-violet underline decoration-tone-violet/30 underline-offset-2 hover:decoration-tone-violet"
          >
            {children}
          </button>
        );
      }
    }
  });
}

function renderBlocks(blocks: readonly Block[], onRelativeLink: MarkdownProps['onRelativeLink'], keyBase: string, tight = false): ReactNode[] {
  return blocks.map((b, i) => {
    const key = `${keyBase}-${i}`;
    switch (b.t) {
      case 'heading': {
        const content = renderInline(b.c, onRelativeLink, key);
        if (b.level <= 1) return <h3 key={key} className="mt-6 text-lg font-extrabold text-ink first:mt-0">{content}</h3>;
        if (b.level === 2) return <h3 key={key} className="mt-6 text-base font-extrabold text-ink first:mt-0">{content}</h3>;
        return <h4 key={key} className="mt-4 text-sm font-bold text-ink first:mt-0">{content}</h4>;
      }
      case 'paragraph':
        return tight ? (
          <span key={key}>{renderInline(b.c, onRelativeLink, key)}</span>
        ) : (
          <p key={key} className="my-2 leading-relaxed">
            {renderInline(b.c, onRelativeLink, key)}
          </p>
        );
      case 'code':
        return (
          <div key={key} className="relative my-3">
            <pre className="cc-scroll overflow-x-auto rounded-control bg-slate-900 p-3.5 pr-20 font-mono text-[12.5px] leading-relaxed text-slate-100">
              <code>{b.v}</code>
            </pre>
            <CopyCode text={b.v} />
          </div>
        );
      case 'hr':
        return <hr key={key} className="my-5 border-hairline" />;
      case 'quote':
        return (
          <aside key={key} className="my-3 rounded-control border-l-4 border-tone-violet/50 bg-white/70 px-4 py-2 text-ink-2">
            {renderBlocks(b.c, onRelativeLink, key)}
          </aside>
        );
      case 'list': {
        const ListTag = b.ordered ? 'ol' : 'ul';
        return (
          <ListTag key={key} start={b.ordered ? b.start : undefined} className={cn('my-2 space-y-1.5 pl-5', b.ordered ? 'list-decimal' : 'list-disc', 'marker:text-tone-violet')}>
            {b.items.map((item, j) => {
              const single = item.length === 1 && item[0]?.t === 'paragraph';
              return (
                <li key={`${key}.${j}`} className="pl-1 leading-relaxed">
                  {renderBlocks(item, onRelativeLink, `${key}.${j}`, single || item[0]?.t === 'paragraph')}
                </li>
              );
            })}
          </ListTag>
        );
      }
      case 'table':
        return (
          <div key={key} className="cc-scroll my-3 overflow-x-auto rounded-control border border-hairline bg-white/70">
            <table className="w-full text-left text-[13px]">
              <thead className="bg-white/80">
                <tr>
                  {b.head.map((h, j) => (
                    <th key={j} scope="col" className="px-3 py-2 font-bold text-ink">
                      {renderInline(h, onRelativeLink, `${key}.h${j}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((r, j) => (
                  <tr key={j} className="border-t border-hairline align-top">
                    {r.map((c, k) => (
                      <td key={k} className="px-3 py-2">
                        {renderInline(c, onRelativeLink, `${key}.${j}.${k}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
    }
  });
}

/** Renders the Markdown subset as React elements (never as injected HTML). */
export function Markdown({ source, onRelativeLink, className }: MarkdownProps) {
  const blocks = useMemo(() => parseMarkdown(source), [source]);
  return <div className={cn('text-sm text-ink-2', className)}>{renderBlocks(blocks, onRelativeLink, 'md')}</div>;
}
