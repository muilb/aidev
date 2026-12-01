export type DiffLineKind = 'add' | 'del' | 'hunk' | 'meta' | 'ctx';

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

export interface DiffFile {
  /** Display name (new path, or old path for deletions). */
  name: string;
  added: number;
  removed: number;
  lines: DiffLine[];
}

/** Split a unified diff (git format) into files with classified lines. Tolerates truncated or empty input. */
export function parseDiff(patch: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: DiffFile | undefined;
  let inHunk = false;
  for (const raw of patch.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
      cur = { name: m?.[2] ?? raw.slice(11), added: 0, removed: 0, lines: [] };
      files.push(cur);
      inHunk = false;
      cur.lines.push({ kind: 'meta', text: raw });
      continue;
    }
    if (!cur) {
      if (raw === '') continue;
      cur = { name: '(diff)', added: 0, removed: 0, lines: [] };
      files.push(cur);
    }
    if (raw.startsWith('@@')) {
      inHunk = true;
      cur.lines.push({ kind: 'hunk', text: raw });
    } else if (!inHunk) {
      cur.lines.push({ kind: 'meta', text: raw });
    } else if (raw.startsWith('+')) {
      cur.added++;
      cur.lines.push({ kind: 'add', text: raw });
    } else if (raw.startsWith('-')) {
      cur.removed++;
      cur.lines.push({ kind: 'del', text: raw });
    } else {
      cur.lines.push({ kind: 'ctx', text: raw });
    }
  }
  // drop the empty trailing line produced by the final newline
  for (const f of files) {
    const last = f.lines.at(-1);
    if (last && last.kind !== 'add' && last.kind !== 'del' && last.text === '') f.lines.pop();
  }
  return files;
}
