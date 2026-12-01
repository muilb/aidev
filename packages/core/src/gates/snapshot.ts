/**
 * Content snapshots of a worktree (path → hash), used for the integrity baseline and G_PLAN.
 * File listing uses `git ls-files` (tracked + untracked, honouring .gitignore) when the
 * directory is a git checkout, otherwise a plain walk that skips `.git` and `node_modules`.
 * Submodules (gitlinks) are recorded by their checked-out commit.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readlink } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

/** Relative POSIX-style path → content hash (or a size/mtime / symlink / gitlink marker). */
export type Snapshot = Map<string, string>;

/** Files larger than this are not content-hashed; size + mtime is recorded instead. */
export const MAX_HASHED_FILE_BYTES = 32 * 1024 * 1024;

const SKIP_DIRS = new Set(['.git', 'node_modules']);

export interface SnapshotOptions {
  signal?: AbortSignal;
}

function execGit(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, maxBuffer: 256 * 1024 * 1024, windowsHide: true }, (err, stdout) =>
      resolve(err ? undefined : stdout),
    );
  });
}

interface Listing {
  files: string[];
  /** path → index SHA of submodule entries (mode 160000). */
  gitlinks: Map<string, string>;
}

async function gitList(cwd: string): Promise<Listing | undefined> {
  const staged = await execGit(cwd, ['ls-files', '-z', '-s']);
  if (staged === undefined) return undefined;
  const untracked = (await execGit(cwd, ['ls-files', '-z', '--others', '--exclude-standard'])) ?? '';
  const files = new Set<string>();
  const gitlinks = new Map<string, string>();
  for (const entry of staged.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const [mode, sha] = entry.slice(0, tab).split(' ');
    const path = entry.slice(tab + 1);
    if (mode === '160000' && sha) gitlinks.set(path, sha);
    else files.add(path);
  }
  for (const p of untracked.split('\0')) if (p) files.add(p);
  return { files: [...files], gitlinks };
}

async function walk(dir: string, root: string, out: string[], signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walk(abs, root, out, signal);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      out.push(relative(root, abs).split(sep).join('/'));
    }
  }
}

/** All files under `dir` (no git, no ignore rules except `.git` / `node_modules`). */
export async function walkFiles(dir: string, options: SnapshotOptions = {}): Promise<string[]> {
  const out: string[] = [];
  await walk(dir, dir, out, options.signal);
  return out.sort();
}

export async function listWorktreeFiles(cwd: string, options: SnapshotOptions = {}): Promise<string[]> {
  const listing = await gitList(cwd);
  return (listing?.files ?? (await walkFiles(cwd, options))).sort();
}

function streamHash(abs: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(abs)
      .on('data', (chunk) => h.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
}

/** Hash of one file; undefined when it does not exist or is not a regular file / symlink. */
export async function hashFile(abs: string, maxBytes = MAX_HASHED_FILE_BYTES): Promise<string | undefined> {
  try {
    const st = await lstat(abs);
    if (st.isSymbolicLink()) return `symlink:${await readlink(abs)}`;
    if (!st.isFile()) return undefined;
    if (st.size > maxBytes) return `size:${st.size}:mtime:${st.mtimeMs}`;
    return await streamHash(abs);
  } catch {
    return undefined;
  }
}

async function hashAll(root: string, files: string[], signal?: AbortSignal): Promise<Snapshot> {
  const snap: Snapshot = new Map();
  const BATCH = 32;
  for (let i = 0; i < files.length; i += BATCH) {
    signal?.throwIfAborted();
    const batch = files.slice(i, i + BATCH);
    const hashes = await Promise.all(batch.map((f) => hashFile(join(root, f))));
    batch.forEach((f, j) => {
      const h = hashes[j];
      if (h !== undefined) snap.set(f, h);
    });
  }
  return snap;
}

/** Snapshot of the worktree files (deleted tracked files are left out). Throws if aborted. */
export async function snapshotWorktree(cwd: string, options: SnapshotOptions = {}): Promise<Snapshot> {
  const listing = await gitList(cwd);
  options.signal?.throwIfAborted();
  if (!listing) return hashAll(cwd, await walkFiles(cwd, options), options.signal);
  const snap = await hashAll(cwd, listing.files.sort(), options.signal);
  for (const [path, indexSha] of listing.gitlinks) {
    const head = (await execGit(join(cwd, path), ['rev-parse', 'HEAD']))?.trim();
    snap.set(path, `gitlink:${head || indexSha}`);
  }
  return snap;
}

/** Snapshot of every file under `<cwd>/<subdir>` (ignores .gitignore), keyed by path relative to cwd. */
export async function snapshotDir(cwd: string, subdir: string, options: SnapshotOptions = {}): Promise<Snapshot> {
  const files = (await walkFiles(join(cwd, subdir), options)).map((f) => `${subdir}/${f}`);
  return hashAll(cwd, files, options.signal);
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
