/**
 * Minimal shell lexer for G0 (best effort, D-19 / D-62): splits a command line into simple
 * commands with their words and redirect targets. Handles quotes, backslash escapes (optional:
 * not for PowerShell), `;` `&&` `||` `|` `&` newlines, redirects (`>`, `>>`, `&>`, `>&file`,
 * `2>&1`), input redirects, heredoc bodies (skipped, never lexed as commands), comments, and
 * command / process substitutions (`$(…)`, backticks, `<(…)`, `>(…)`), whose inner text is
 * returned separately so the caller can check it recursively.
 */

/** Placed inside a word where a substitution was; such a word has no static value. */
export const SUB_MARK = '\u0000sub\u0000';

export interface ShellSegment {
  words: string[];
  redirects: string[];
  /** stdin comes from the previous command through `|`. */
  piped: boolean;
}

export interface ShellParse {
  segments: ShellSegment[];
  substitutions: string[];
}

export function parseShell(src: string, opts: { backslashEscapes?: boolean } = {}): ShellParse {
  const esc = opts.backslashEscapes ?? true;
  const segments: ShellSegment[] = [];
  const substitutions: string[] = [];
  let seg: ShellSegment = { words: [], redirects: [], piped: false };
  let word = '';
  let inWord = false;
  let pending: 'file' | 'dupOrFile' | 'input' | 'heredoc' | undefined;
  const heredocs: string[] = [];

  const endWord = () => {
    if (!inWord) return;
    const w = word;
    word = '';
    inWord = false;
    switch (pending) {
      case 'file':
        seg.redirects.push(w);
        break;
      case 'dupOrFile':
        if (!/^(?:\d+|-)$/.test(w)) seg.redirects.push(w);
        break;
      case 'input':
        break;
      case 'heredoc':
        heredocs.push(w);
        break;
      default:
        seg.words.push(w);
    }
    pending = undefined;
  };
  const endSeg = (pipedNext: boolean) => {
    endWord();
    pending = undefined;
    if (seg.words.length || seg.redirects.length) segments.push(seg);
    seg = { words: [], redirects: [], piped: pipedNext };
  };
  /** Index of the `)` closing the `(` at `start` (quotes respected). */
  const balanced = (start: number): number => {
    let depth = 0;
    for (let j = start; j < src.length; j++) {
      const c = src[j];
      if (c === '\\' && esc) j++;
      else if (c === "'") {
        const e = src.indexOf("'", j + 1);
        if (e < 0) return src.length;
        j = e;
      } else if (c === '"') {
        let k = j + 1;
        while (k < src.length && src[k] !== '"') k += src[k] === '\\' && esc ? 2 : 1;
        j = k;
      } else if (c === '(') depth++;
      else if (c === ')' && --depth === 0) return j;
    }
    return src.length;
  };
  const backtickEnd = (start: number): number => {
    for (let j = start + 1; j < src.length; j++) {
      if (src[j] === '\\' && esc) j++;
      else if (src[j] === '`') return j;
    }
    return src.length;
  };
  /** After the newline at `i`: skip pending heredoc bodies; returns the index to continue from - 1. */
  const skipHeredocs = (i: number): number => {
    let pos = i + 1;
    while (heredocs.length) {
      const delim = heredocs.shift()!;
      for (;;) {
        if (pos >= src.length) return src.length;
        let e = src.indexOf('\n', pos);
        if (e < 0) e = src.length;
        const line = src.slice(pos, e);
        pos = e + 1;
        if (line.trim() === delim) break;
      }
    }
    return pos - 1;
  };

  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    const n = src[i + 1];
    if (c === "'") {
      const e = src.indexOf("'", i + 1);
      word += e < 0 ? src.slice(i + 1) : src.slice(i + 1, e);
      inWord = true;
      i = e < 0 ? src.length : e;
    } else if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') {
        const d = src[j]!;
        if (d === '\\' && esc && j + 1 < src.length) {
          word += src[j + 1];
          j += 2;
        } else if (d === '$' && src[j + 1] === '(') {
          const e = balanced(j + 1);
          substitutions.push(src.slice(j + 2, e));
          word += SUB_MARK;
          j = e + 1;
        } else if (d === '`') {
          const e = backtickEnd(j);
          substitutions.push(src.slice(j + 1, e));
          word += SUB_MARK;
          j = e + 1;
        } else {
          word += d;
          j++;
        }
      }
      inWord = true;
      i = j;
    } else if (c === '\\' && esc && i + 1 < src.length) {
      if (n !== '\n') {
        word += n;
        inWord = true;
      }
      i++;
    } else if (c === '$' && n === '(') {
      const e = balanced(i + 1);
      substitutions.push(src.slice(i + 2, e));
      word += SUB_MARK;
      inWord = true;
      i = e;
    } else if (c === '`') {
      const e = backtickEnd(i);
      substitutions.push(src.slice(i + 1, e));
      word += SUB_MARK;
      inWord = true;
      i = e;
    } else if ((c === '<' || c === '>') && n === '(' && !inWord) {
      const e = balanced(i + 1);
      substitutions.push(src.slice(i + 2, e));
      endWord();
      seg.words.push(SUB_MARK);
      i = e;
    } else if (c === '#' && !inWord) {
      const e = src.indexOf('\n', i);
      i = (e < 0 ? src.length : e) - 1;
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
    } else if (c === '\n') {
      endSeg(false);
      i = skipHeredocs(i);
    } else if (c === ';') {
      endSeg(false);
    } else if ((c === '&' || c === '|') && n === c) {
      i++;
      endSeg(false);
    } else if (c === '|') {
      if (n === '&') i++;
      endSeg(true);
    } else if (c === '&' && n === '>') {
      endWord();
      i++;
      if (src[i + 1] === '>') i++;
      pending = 'file';
    } else if (c === '&') {
      endSeg(false);
    } else if (c === '>' || c === '<') {
      if (inWord && /^\d+$/.test(word)) {
        word = '';
        inWord = false;
      }
      endWord();
      if (c === '>') {
        if (n === '>' || n === '|') i++;
        if (src[i + 1] === '&') {
          i++;
          pending = 'dupOrFile';
        } else pending = 'file';
      } else if (n === '<') {
        if (src[i + 2] === '<') {
          i += 2;
          pending = 'input'; // here-string
        } else {
          i++;
          if (src[i + 1] === '-') i++;
          pending = 'heredoc';
        }
      } else {
        if (n === '&') i++;
        pending = 'input';
      }
    } else if ((c === '(' || c === ')') && !inWord) {
      endWord(); // subshell / grouping
    } else {
      word += c;
      inWord = true;
    }
  }
  endSeg(false);
  return { segments, substitutions };
}
