import { execFile } from 'node:child_process';

export interface ExecResult {
  stdout: string;
  stderr: string;
  /** Exit code; 127 when the binary could not be started. */
  code: number;
}

/** Run `file args` in `cwd` without a shell. Never rejects; failures are reported via `code`. */
export function exec(file: string, args: string[], cwd: string): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, maxBuffer: 256 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return resolve({ stdout, stderr, code: 0 });
      const code = typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 127;
      resolve({ stdout: stdout ?? '', stderr: stderr || err.message, code });
    });
  });
}

export class GitError extends Error {
  constructor(
    readonly args: string[],
    readonly result: ExecResult,
  ) {
    super(`git ${args.join(' ')} failed (exit ${result.code}): ${result.stderr.trim()}`);
    this.name = 'GitError';
  }
}

/** Run git and throw {@link GitError} on a non-zero exit. Returns stdout. */
export async function git(cwd: string, args: string[]): Promise<string> {
  const r = await exec('git', args, cwd);
  if (r.code !== 0) throw new GitError(args, r);
  return r.stdout;
}

/** Abstraction over the GitHub CLI so tests need neither `gh` nor network. */
export interface GhClient {
  /** True when `gh` is installed (and usable). */
  available(cwd: string): Promise<boolean>;
  /** Create a PR for `branch` and return its URL. Throws on failure. */
  createPullRequest(input: { cwd: string; branch: string; title: string; body: string }): Promise<string>;
}

export const defaultGhClient: GhClient = {
  async available(cwd) {
    return (await exec('gh', ['--version'], cwd)).code === 0;
  },
  async createPullRequest({ cwd, branch, title, body }) {
    const r = await exec('gh', ['pr', 'create', '--head', branch, '--title', title, '--body', body], cwd);
    if (r.code !== 0) throw new Error(`gh pr create failed: ${r.stderr.trim()}`);
    const url = r.stdout.trim().split(/\s+/).filter((s) => /^https?:\/\//.test(s)).pop();
    if (!url) throw new Error(`gh pr create returned no URL: ${r.stdout.trim()}`);
    return url;
  },
};

/** Build a GitHub-style compare link from an https or ssh remote URL; null if it cannot be parsed. */
export function compareUrlFromRemote(remote: string, branch: string): string | null {
  const url = remote.trim();
  let host: string | undefined;
  let path: string | undefined;
  let m = /^https?:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/.exec(url);
  if (m) [, host, path] = m;
  else if ((m = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/.exec(url))) [, host, path] = m;
  else if ((m = /^(?:[^@/]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(url))) [, host, path] = m;
  if (!host || !path) return null;
  path = path.replace(/\/+$/, '').replace(/\.git$/, '');
  if (!/^[^/]+\/.+$/.test(path)) return null;
  const ref = branch.split('/').map(encodeURIComponent).join('/');
  return `https://${host}/${path}/compare/${ref}?expand=1`;
}
