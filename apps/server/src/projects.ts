import { cleanEnv } from '@aidev/core';
import { execFile } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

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
