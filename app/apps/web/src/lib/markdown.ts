/**
 * A small Markdown subset parser for the in-app guides (docs/guides/*.md, ui.md §3.6 help drawer).
 * It produces a plain AST that components/Markdown.tsx renders as React elements, so no HTML is
 * ever injected. Supported: headings, paragraphs, ordered/unordered (nested) lists, blockquotes,
 * tables, fenced code, horizontal rules; inline code, bold, italic and links.
 */

export type Inline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'strong'; c: Inline[] }
  | { t: 'em'; c: Inline[] }
  | { t: 'link'; href: string; c: Inline[] };

export type Block =
  | { t: 'heading'; level: number; c: Inline[] }
  | { t: 'paragraph'; c: Inline[] }
  | { t: 'code'; lang: string; v: string }
  | { t: 'hr' }
  | { t: 'quote'; c: Block[] }
  | { t: 'list'; ordered: boolean; start: number; items: Block[][] }
  | { t: 'table'; head: Inline[][]; rows: Inline[][][] };

const FENCE = /^\s*```(\w*)\s*$/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const HR = /^\s*(?:-{3,}|\*{3,})\s*$/;
const QUOTE = /^\s*>\s?/;
const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function isBlank(line: string | undefined): boolean {
  return line === undefined || line.trim() === '';
}

function startsBlock(line: string, next: string | undefined): boolean {
  return FENCE.test(line) || HEADING.test(line) || HR.test(line) || QUOTE.test(line) || LIST_ITEM.test(line) || (line.trim().startsWith('|') && next !== undefined && TABLE_SEP.test(next));
}

function splitRow(line: string): string[] {
  const s = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return s.split('|').map((c) => c.trim());
}

export function parseMarkdown(src: string): Block[] {
  return parseBlocks(src.replace(/\r\n?/g, '\n').split('\n'));
}

function parseBlocks(lines: string[]): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (isBlank(line)) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const indent = indentOf(line);
      const body: string[] = [];
      i++;
      while (i < lines.length && !FENCE.test(lines[i] ?? '')) {
        const l = lines[i] ?? '';
        body.push(l.slice(Math.min(indent, indentOf(l))));
        i++;
      }
      i++; // closing fence
      out.push({ t: 'code', lang: fence[1] ?? '', v: body.join('\n') });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      out.push({ t: 'heading', level: heading[1]?.length ?? 1, c: parseInline(heading[2] ?? '') });
      i++;
      continue;
    }
    if (HR.test(line)) {
      out.push({ t: 'hr' });
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] ?? '')) {
        body.push((lines[i] ?? '').replace(QUOTE, ''));
        i++;
      }
      out.push({ t: 'quote', c: parseBlocks(body) });
      continue;
    }
    if (line.trim().startsWith('|') && TABLE_SEP.test(lines[i + 1] ?? '')) {
      const head = splitRow(line).map(parseInline);
      i += 2;
      const rows: Inline[][][] = [];
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('|')) {
        rows.push(splitRow(lines[i] ?? '').map(parseInline));
        i++;
      }
      out.push({ t: 'table', head, rows });
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const [block, next] = parseList(lines, i);
      out.push(block);
      i = next;
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && !isBlank(lines[i]) && (para.length === 0 || !startsBlock(lines[i] ?? '', lines[i + 1]))) {
      para.push((lines[i] ?? '').trim());
      i++;
    }
    out.push({ t: 'paragraph', c: parseInline(para.join(' ')) });
  }
  return out;
}

function parseList(lines: string[], start: number): [Block, number] {
  const first = LIST_ITEM.exec(lines[start] ?? '');
  const baseIndent = first?.[1]?.length ?? 0;
  const ordered = /\d/.test(first?.[2] ?? '');
  const startNo = ordered ? Number.parseInt(first?.[2] ?? '1', 10) : 1;
  const items: Block[][] = [];
  let i = start;
  while (i < lines.length) {
    const m = LIST_ITEM.exec(lines[i] ?? '');
    if (!m || (m[1]?.length ?? 0) !== baseIndent || /\d/.test(m[2] ?? '') !== ordered) break;
    const contentIndent = baseIndent + (m[2]?.length ?? 1) + 1;
    const itemLines: string[] = [m[3] ?? ''];
    i++;
    while (i < lines.length) {
      const l = lines[i] ?? '';
      if (isBlank(l)) {
        let j = i + 1;
        while (j < lines.length && isBlank(lines[j])) j++;
        if (j < lines.length && indentOf(lines[j] ?? '') > baseIndent) {
          itemLines.push('');
          i++;
          continue;
        }
        break;
      }
      if (indentOf(l) > baseIndent) {
        itemLines.push(l.slice(Math.min(indentOf(l), contentIndent)));
        i++;
        continue;
      }
      break;
    }
    items.push(parseBlocks(itemLines));
    // A blank line between items at the same level keeps the list going.
    let j = i;
    while (j < lines.length && isBlank(lines[j])) j++;
    const nextItem = LIST_ITEM.exec(lines[j] ?? '');
    if (j > i && nextItem && (nextItem[1]?.length ?? 0) === baseIndent && /\d/.test(nextItem[2] ?? '') === ordered) i = j;
  }
  return [{ t: 'list', ordered, start: startNo, items }, i];
}

const INLINE = /(`[^`]+`)|(\*\*(?:[^*]|\*(?!\*))+\*\*)|(\[[^\]]+\]\([^)\s]+\))|(\*[^*\s](?:[^*]*[^*\s])?\*)|(_[^_\s](?:[^_]*[^_\s])?_)/;

export function parseInline(src: string): Inline[] {
  const out: Inline[] = [];
  let rest = src;
  while (rest.length) {
    const m = INLINE.exec(rest);
    if (!m || m.index === undefined) {
      out.push({ t: 'text', v: rest });
      break;
    }
    if (m.index > 0) out.push({ t: 'text', v: rest.slice(0, m.index) });
    const tok = m[0];
    if (m[1]) out.push({ t: 'code', v: tok.slice(1, -1) });
    else if (m[2]) out.push({ t: 'strong', c: parseInline(tok.slice(2, -2)) });
    else if (m[3]) {
      const lm = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(tok);
      out.push({ t: 'link', href: lm?.[2] ?? '', c: parseInline(lm?.[1] ?? '') });
    } else out.push({ t: 'em', c: parseInline(tok.slice(1, -1)) });
    rest = rest.slice(m.index + tok.length);
  }
  return out;
}

/** Plain text of inline nodes (for headings ids and tests). */
export function inlineToText(nodes: readonly Inline[]): string {
  return nodes.map((n) => (n.t === 'text' || n.t === 'code' ? n.v : inlineToText(n.c))).join('');
}
