import { cleanEnv, parseGatesConfig, type GatesConfig } from '@aidev/core';
import { execFile } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

function git(cwd: string, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((res) => {
    execFile('git', args, { cwd, env: cleanEnv(), timeout: 20_000, windowsHide: true }, (err, stdout) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 127) : 0;
      res({ code, stdout: String(stdout ?? '') });
    });
  });
}

/** Resolve a user-supplied path to the canonical root of a git repository with at least one commit, or explain why not. */
export async function validateRepoPath(input: string): Promise<{ path: string } | { error: string }> {
  const raw = input.trim();
  if (!raw) return { error: 'path is required' };
  if (!isAbsolute(raw)) return { error: 'path must be absolute' };
  let real: string;
  try {
    real = realpathSync(resolve(raw));
    if (!statSync(real).isDirectory()) return { error: 'path is not a directory' };
  } catch {
    return { error: 'path does not exist' };
  }
  const top = await git(real, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) return { error: 'path is not a git repository' };
  let topReal: string;
  try {
    topReal = realpathSync(top.stdout.trim());
  } catch {
    return { error: 'path is not a git repository' };
  }
  if (topReal !== real) return { error: `path must be the repository root (${topReal})` };
  const head = await git(real, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (head.code !== 0) return { error: 'repository has no commits yet (make an initial commit first)' };
  return { path: real };
}

export const AIDEV_DIR_WARNING =
  '`.aidev/` has uncommitted changes — the task uses the committed version; uncommitted gates are ignored';

/** Warnings about the repo's `.aidev/` directory that matter for a new task (worktrees only contain committed files, D-46). */
export async function aidevWarnings(repoPath: string): Promise<string[]> {
  const status = await git(repoPath, ['status', '--porcelain', '--', '.aidev']);
  let dirty = status.code === 0 && status.stdout.trim() !== '';
  if (!dirty && existsSync(join(repoPath, '.aidev', 'gates.yaml'))) {
    dirty = (await git(repoPath, ['cat-file', '-e', 'HEAD:.aidev/gates.yaml'])).code !== 0;
  }
  return dirty ? [AIDEV_DIR_WARNING] : [];
}

/**
 * B-111 (D-182): a file of the repo as committed at HEAD (never the working copy), null when HEAD has none. A session runs
 * in a worktree made from the last commit, so this is what it will read. `rel` uses forward slashes.
 */
export function committedFile(repoPath: string, rel: string): Promise<string | null> {
  return new Promise((res) => {
    execFile('git', ['show', `HEAD:${rel}`], { cwd: repoPath, env: cleanEnv(), timeout: 20_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => res(err ? null : String(stdout)));
  });
}

/**
 * B-111 (D-182): files under `.aidev/` that differ from the last commit: `new` = not in the commit at all (untracked or
 * only staged), `changed` = committed but edited since. Keys are repo-relative with forward slashes. A git problem gives an
 * empty map (nothing is flagged).
 */
export async function uncommittedAidevFiles(repoPath: string): Promise<Map<string, 'new' | 'changed'>> {
  const out = new Map<string, 'new' | 'changed'>();
  const status = await git(repoPath, ['-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=all', '--', '.aidev']);
  if (status.code !== 0) return out;
  for (const line of status.stdout.split('\n')) {
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    // A rename is shown as "old -> new": the new path is the one that exists now.
    const path = line.slice(3).split(' -> ').pop()!.replace(/^"|"$/g, '');
    out.set(path, code === '??' || code.includes('A') ? 'new' : 'changed');
  }
  return out;
}

/** `.aidev/gates.yaml` as committed at HEAD (never the working copy), or null when absent/invalid. */
export async function committedGatesConfig(repoPath: string): Promise<GatesConfig | null> {
  return new Promise((res) => {
    execFile('git', ['show', 'HEAD:.aidev/gates.yaml'], { cwd: repoPath, env: cleanEnv(), timeout: 20_000, windowsHide: true }, (err, stdout) => {
      if (err) return res(null);
      try {
        res(parseGatesConfig(String(stdout)));
      } catch {
        res(null);
      }
    });
  });
}
