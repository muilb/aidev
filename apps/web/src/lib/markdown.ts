/**
 * B-107: a plan is written by an agent in Markdown; shown raw it is a wall of `#`, `**` and `|`. This splits the text into
 * the blocks a plan uses (headings, lists, tables, code, paragraphs) so the page can lay them out. It is not a full Markdown
 * parser: anything it does not recognise stays a paragraph with its text as written, so no content is ever dropped.
 * Inline marks (`**bold**`, `` `code` ``) are handled by `answerParts` (lib/ask.ts).
 */

export interface MdListItem {
  text: string;
  /** Nesting level, 0 = top. */
  depth: number;
  /** The number as written ("3" for `3.`) of a numbered item; absent = a bullet. One list may mix both (bullets under a step). */
  marker?: string;
  /** `- [ ]` / `- [x]` task item. */
  checked?: boolean;
}

export type MdBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'list'; items: MdListItem[] }
  | { type: 'code'; text: string; lang?: string }
  | { type: 'table'; header: string[]; rows: string[][] }
  | { type: 'quote'; text: string }
  | { type: 'rule' };

const HEADING = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+-]*)\s*$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const NUMBERED = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;
const QUOTE = /^\s*>\s?(.*)$/;
const TASK = /^\[( |x|X)\]\s+(.*)$/;

const cells = (line: string): string[] =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());

/** Indent → nesting level: the width of the smallest indent step seen in the list (2 or 4 spaces, a tab counts as 4). */
function depths(indents: number[]): number[] {
  const steps = [...new Set(indents)].sort((a, b) => a - b);
  return indents.map((n) => steps.indexOf(n));
}

const indentOf = (ws: string): number => ws.replace(/\t/g, '    ').length;

export function markdownBlocks(text: string): MdBlock[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: MdBlock[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push({ type: 'paragraph', text: para.join('\n') });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = FENCE.exec(line);
    if (fence) {
      // A fence that never closes is not code: keep the line as text.
      const close = lines.findIndex((l, j) => j > i && new RegExp(`^\\s*${fence[1]![0]}{${fence[1]!.length},}\\s*$`).test(l));
      if (close > i) {
        flush();
        out.push({ type: 'code', text: lines.slice(i + 1, close).join('\n'), ...(fence[2] ? { lang: fence[2] } : {}) });
        i = close;
        continue;
      }
    }
    if (line.trim() === '') {
      flush();
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      flush();
      out.push({ type: 'heading', level: h[1]!.length, text: h[2]! });
      continue;
    }
    if (RULE.test(line)) {
      flush();
      out.push({ type: 'rule' });
      continue;
    }
    if (TABLE_ROW.test(line) && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!) && lines[i + 1]!.includes('-')) {
      flush();
      const header = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && TABLE_ROW.test(lines[i]!)) rows.push(cells(lines[i++]!));
      i--;
      out.push({ type: 'table', header, rows });
      continue;
    }
    const first = BULLET.exec(line) ?? NUMBERED.exec(line);
    if (first) {
      flush();
      const raw: { indent: number; text: string; marker?: string }[] = [];
      for (; i < lines.length; i++) {
        const l = lines[i]!;
        const b = BULLET.exec(l);
        const n = b ? null : NUMBERED.exec(l);
        if (b) raw.push({ indent: indentOf(b[1]!), text: b[2]! });
        else if (n) raw.push({ indent: indentOf(n[1]!), text: n[3]!, marker: n[2]! });
        // An indented line under an item continues it.
        else if (l.trim() !== '' && /^\s+/.test(l) && raw.length) raw[raw.length - 1]!.text += `\n${l.trim()}`;
        else break;
      }
      i--;
      const d = depths(raw.map((r) => r.indent));
      out.push({
        type: 'list',
        items: raw.map((r, k) => {
          const task = TASK.exec(r.text);
          return { text: task ? task[2]! : r.text, depth: d[k]!, ...(r.marker ? { marker: r.marker } : {}), ...(task ? { checked: task[1] !== ' ' } : {}) };
        }),
      });
      continue;
    }
    const q = QUOTE.exec(line);
    if (q) {
      flush();
      const quoted = [q[1]!];
      while (i + 1 < lines.length && QUOTE.test(lines[i + 1]!)) quoted.push(QUOTE.exec(lines[++i]!)![1]!);
      out.push({ type: 'quote', text: quoted.join('\n') });
      continue;
    }
    para.push(line);
  }
  flush();
  return out;
}
