/**
 * Git helpers for built-in gates: "added lines" via `git diff -U0 <base_ref>` and `git show`.
 * Always argv (`execFile`), never a shell. Same semantics as `aidev_gate.py` `added_lines` (D-109):
 * the diff is `base_ref` against the working tree; a null `base_ref` counts every line of the file.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface AddedLine {
  /** 1-based line number in the new file. */
  line: number;
  text: string;
}

const MAX_BUFFER = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: MAX_BUFFER, encoding: 'utf8', windowsHide: true, ...(signal ? { signal } : {}) }, (err, stdout) =>
      err ? reject(err) : resolve(stdout),
    );
  });
}

/** Parse the `+` lines of a `-U0` unified diff of one file. */
export function parseAddedLines(diff: string): AddedLine[] {
  const out: AddedLine[] = [];
  let next = 0;
  let inHunk = false;
  for (const raw of diff.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      next = Number(hunk[1]);
      inHunk = true;
    } else if (inHunk && raw.startsWith('+')) {
      out.push({ line: next, text: raw.slice(1).replace(/\r$/, '') });
      next += 1;
    }
  }
  return out;
}

/** Lines of `file` added since `baseRef` (every line when `baseRef` is null). Binary or unreadable files give []. */
export async function addedLines(cwd: string, baseRef: string | null, file: string, signal?: AbortSignal): Promise<AddedLine[]> {
  if (baseRef === null) {
    try {
      const buf = await readFile(join(cwd, file));
      if (buf.length > MAX_FILE_BYTES || buf.includes(0)) return [];
      return buf
        .toString('utf8')
        .split('\n')
        .map((text, i) => ({ line: i + 1, text: text.replace(/\r$/, '') }))
        .filter((l, i, all) => !(i === all.length - 1 && l.text === ''));
    } catch {
      return [];
    }
  }
  const diff = await git(cwd, ['-c', 'core.quotepath=false', 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', baseRef, '--', file], signal);
  return parseAddedLines(diff);
}

/** Content of `file` at `ref`, or undefined when it does not exist there. */
export async function fileAtRef(cwd: string, ref: string, file: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    return await git(cwd, ['show', `${ref}:${file}`], signal);
  } catch (e) {
    signal?.throwIfAborted();
    return undefined;
  }
}
