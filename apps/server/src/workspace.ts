import {
  GitWorkspace,
  cleanEnv,
  type BaseProbe,
  type DiffResult,
  type RebaseResult,
  type GhClient,
  type PullRequestResult,
  type Workspace,
  type WorkspaceCallOptions,
  type WorkspaceHandle,
} from '@aidev/core';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/** True when a git remote URL points at the local disk (a path or file:// URL), not at a network host. */
export function isLocalRemote(url: string): boolean {
  const u = url.trim();
  if (!u) return false;
  if (/^file:\/\//i.test(u)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) return false;
  if (/^[A-Za-z]:[\\/]/.test(u)) return true; // Windows drive path
  if (/^[^/\\]*:/.test(u)) return false; // scp-style user@host:path
  return true;
}

const noGh: GhClient = {
  available: async () => false,
  createPullRequest: async () => {
    throw new Error('gh is disabled in fake mode');
  },
};

function remoteUrl(cwd: string): Promise<string | null> {
  const run = (args: string[]) =>
    new Promise<string>((res) => {
      execFile('git', args, { cwd, env: cleanEnv(), timeout: 20_000, windowsHide: true }, (err, stdout) => res(err ? '' : String(stdout)));
    });
  return run(['remote']).then(async (names) => {
    const list = names.split('\n').map((s) => s.trim()).filter(Boolean);
    const name = list.includes('origin') ? 'origin' : list[0];
    if (!name) return null;
    return (await run(['config', '--get', `remote.${name}.url`])).trim() || null;
  });
}

/**
 * Workspace for fake mode: real worktrees, commits and diffs, but no side effects beyond the machine.
 * `gh` is never used, and the branch is only pushed when the remote is a local path (e.g. a bare repo);
 * for a network remote the push is skipped and a local result is returned.
 */
export class FakeModeWorkspace implements Workspace {
  private readonly inner: GitWorkspace;
  constructor(opts: { home: string }) {
    this.inner = new GitWorkspace({ home: opts.home, gh: noGh });
  }
  create(input: { taskId: string; repoPath: string; baseRef?: string; baseBranch?: string }, opts?: WorkspaceCallOptions): Promise<WorkspaceHandle> {
    return this.inner.create(input, opts);
  }
  commit(handle: WorkspaceHandle, message: string, opts?: WorkspaceCallOptions): Promise<{ sha: string | null }> {
    return this.inner.commit(handle, message, opts);
  }
  diff(handle: WorkspaceHandle, opts?: WorkspaceCallOptions): Promise<DiffResult> {
    return this.inner.diff(handle, opts);
  }
  restore(handle: WorkspaceHandle, opts?: WorkspaceCallOptions): Promise<{ discarded: string[] }> {
    return this.inner.restore(handle, opts);
  }
  head(handle: WorkspaceHandle, opts?: WorkspaceCallOptions): Promise<string> {
    return this.inner.head(handle, opts);
  }
  // B-059: base sync works on the real worktree; the base is fetched only from a local remote (no network in fake mode,
  // D-77) — a network remote counts as no remote, so nothing is synced.
  async baseAdvanced(handle: WorkspaceHandle, opts?: WorkspaceCallOptions & { branch?: string }): Promise<BaseProbe> {
    const url = await remoteUrl(handle.repoPath);
    if (url !== null && !isLocalRemote(url)) return { advanced: false, reason: 'no_remote', detail: 'fake mode: the base is not fetched from a network remote' };
    return this.inner.baseAdvanced(handle, opts);
  }
  checkForward(handle: WorkspaceHandle, to: string, opts?: WorkspaceCallOptions): Promise<'ok' | 'up_to_date' | 'diverged' | 'unknown_commit'> {
    return this.inner.checkForward(handle, to, opts);
  }
  containsCommit(handle: WorkspaceHandle, sha: string, opts?: WorkspaceCallOptions): Promise<boolean> {
    return this.inner.containsCommit(handle, sha, opts);
  }
  filesBetween(handle: WorkspaceHandle, from: string, to: string, opts?: WorkspaceCallOptions): Promise<string[]> {
    return this.inner.filesBetween(handle, from, to, opts);
  }
  rebase(handle: WorkspaceHandle, onto: string, opts?: WorkspaceCallOptions): Promise<RebaseResult> {
    return this.inner.rebase(handle, onto, opts);
  }
  withCheckout<T>(handle: WorkspaceHandle, ref: string, fn: (cwd: string) => Promise<T>, opts?: WorkspaceCallOptions): Promise<T> {
    return this.inner.withCheckout(handle, ref, fn, opts);
  }
  async createPullRequest(handle: WorkspaceHandle, input: { title: string; body: string }, opts?: WorkspaceCallOptions): Promise<PullRequestResult> {
    const url = await remoteUrl(handle.repoPath);
    if (url !== null && !isLocalRemote(url)) {
      await this.inner.restore(handle, opts); // same as the real path: uncommitted files are never part of the PR (D-85)
      return {
        kind: 'compare',
        url: `${pathToFileURL(handle.repoPath).href}#${handle.branch}`,
        note: 'fake mode: push skipped because the remote is a network remote',
      };
    }
    return this.inner.createPullRequest(handle, input, opts);
  }
}
