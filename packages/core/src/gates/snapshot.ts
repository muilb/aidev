/**
 * Content snapshots of a worktree (path → sha256), used for the integrity baseline and G_PLAN.
 * File listing uses `git ls-files` (tracked + untracked, honouring .gitignore) when the
 * directory is a git checkout, otherwise a plain walk that skips `.git` and `node_modules`.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

/** Relative POSIX-style path → sha256 of the content (symlinks: of the link target). */
export type Snapshot = Map<string, string>;

const SKIP_DIRS = new Set(['.git', 'node_modules']);

function gitListFiles(cwd: string): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd, maxBuffer: 256 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve(undefined);
        resolve([...new Set(stdout.split('\0').filter(Boolean))]);
      },
    );
  });
}

async function walk(dir: string, root: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walk(abs, root, out);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      out.push(relative(root, abs).split(sep).join('/'));
    }
  }
}

/** All files under `dir` (no git, no ignore rules except `.git` / `node_modules`). */
export async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  await walk(dir, dir, out);
  return out.sort();
}

export async function listWorktreeFiles(cwd: string): Promise<string[]> {
  const files = (await gitListFiles(cwd)) ?? (await walkFiles(cwd));
  return files.sort();
}

export async function hashFile(abs: string): Promise<string | undefined> {
  try {
    const st = await lstat(abs);
    if (st.isSymbolicLink()) return createHash('sha256').update('symlink\0').update(await readlink(abs)).digest('hex');
    if (!st.isFile()) return undefined;
    return createHash('sha256').update(await readFile(abs)).digest('hex');
  } catch {
    return undefined;
  }
}

async function hashAll(root: string, files: string[]): Promise<Snapshot> {
  const snap: Snapshot = new Map();
  const BATCH = 32;
  for (let i = 0; i < files.length; i += BATCH) {
    const batch = files.slice(i, i + BATCH);
    const hashes = await Promise.all(batch.map((f) => hashFile(join(root, f))));
    batch.forEach((f, j) => {
      const h = hashes[j];
      if (h !== undefined) snap.set(f, h);
    });
  }
  return snap;
}

/** Snapshot of the worktree files (deleted tracked files are left out). */
export async function snapshotWorktree(cwd: string): Promise<Snapshot> {
  return hashAll(cwd, await listWorktreeFiles(cwd));
}

/** Snapshot of every file under `<cwd>/<subdir>` (ignores .gitignore), keyed by path relative to cwd. */
export async function snapshotDir(cwd: string, subdir: string): Promise<Snapshot> {
  const files = (await walkFiles(join(cwd, subdir))).map((f) => `${subdir}/${f}`);
  return hashAll(cwd, files);
}

/** Single checksum over a snapshot (sorted `path\0hash` entries). */
export function snapshotChecksum(snap: Snapshot): string {
  const h = createHash('sha256');
  for (const key of [...snap.keys()].sort()) h.update(key).update('\0').update(snap.get(key)!).update('\n');
  return h.digest('hex');
}

export interface SnapshotDiff {
  added: string[];
  removed: string[];
  modified: string[];
}

export function diffSnapshots(before: Snapshot, after: Snapshot, filter: (path: string) => boolean = () => true): SnapshotDiff {
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];
  for (const [path, hash] of after) {
    if (!filter(path)) continue;
    const prev = before.get(path);
    if (prev === undefined) added.push(path);
    else if (prev !== hash) modified.push(path);
  }
  for (const path of before.keys()) if (filter(path) && !after.has(path)) removed.push(path);
  return { added: added.sort(), removed: removed.sort(), modified: modified.sort() };
}

export function isEmptyDiff(d: SnapshotDiff): boolean {
  return d.added.length + d.removed.length + d.modified.length === 0;
}
