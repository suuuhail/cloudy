/**
 * Editor documents (ui.md §3.3): the composer stores TipTap JSON; M1 publishes its plain text.
 * These helpers never produce HTML.
 */

export interface DocNode {
  type: string;
  text?: string;
  content?: DocNode[];
  attrs?: Record<string, unknown>;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

export interface DocJson extends DocNode {
  type: 'doc';
}

function isNode(v: unknown): v is DocNode {
  return typeof v === 'object' && v !== null && typeof (v as { type?: unknown }).type === 'string';
}

/** True when `v` looks like a TipTap document. */
export function isDoc(v: unknown): v is DocJson {
  return isNode(v) && v.type === 'doc';
}

function inlineText(node: DocNode): string {
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  return (node.content ?? []).filter(isNode).map(inlineText).join('');
}

/**
 * Plain text of a document: one line per paragraph (blank paragraphs keep their empty line), hard
 * breaks become newlines. Trailing whitespace-only lines are trimmed.
 */
export function docToText(doc: unknown): string {
  if (!isNode(doc)) return '';
  const blocks = (doc.content ?? []).filter(isNode);
  const lines = blocks.map((b) => inlineText(b));
  return lines.join('\n').trimEnd();
}

/** A document holding `text` as paragraphs (one per line). */
export function textToDoc(text: string): DocJson {
  const lines = text.split(/\r?\n/);
  return {
    type: 'doc',
    content: lines.map((line) => (line.length ? { type: 'paragraph', content: [{ type: 'text', text: line }] } : { type: 'paragraph' })),
  };
}

export const EMPTY_DOC: DocJson = { type: 'doc', content: [{ type: 'paragraph' }] };
