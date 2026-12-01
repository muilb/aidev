import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { aidevHome } from '../paths.js';
import type { DiffResult, PullRequestResult, Workspace, WorkspaceHandle } from './types.js';
import { compareUrlFromRemote, defaultGhClient, exec, git, type GhClient } from './git.js';

export const PROTECTED_BRANCHES = ['main', 'develop'];

export interface GitWorkspaceOptions {
  /** Data dir; worktrees go to `<home>/worktrees/<taskId>`. Default: aidevHome(). */
  home?: string;
  /** Injectable GitHub CLI wrapper (default: real `gh`). */
  gh?: GhClient;
  /** Committer identity used only when the repo has none configured. */
  fallbackIdentity?: { name: string; email: string };
}

/** Workspace backed by `git worktree` (SPEC §9, D-08, D-28). */
export class GitWorkspace implements Workspace {
  private readonly home: string;
  private readonly gh: GhClient;
  private readonly identity: { name: string; email: string };

  constructor(options: GitWorkspaceOptions = {}) {
    this.home = options.home ?? aidevHome();
    this.gh = options.gh ?? defaultGhClient;
    this.identity = options.fallbackIdentity ?? { name: 'aidev', email: 'aidev@localhost' };
  }

  async create(input: { taskId: string; repoPath: string; baseRef?: string }): Promise<WorkspaceHandle> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(input.taskId)) throw new Error(`invalid task id: ${input.taskId}`);
    const branch = `aidev/${input.taskId}`;
    const baseRef = (await git(input.repoPath, ['rev-parse', '--verify', `${input.baseRef ?? 'HEAD'}^{commit}`])).trim();
    const root = join(this.home, 'worktrees');
    mkdirSync(root, { recursive: true });
    const cwd = join(root, input.taskId);
    await git(input.repoPath, ['worktree', 'add', '-b', branch, cwd, baseRef]);
    return { taskId: input.taskId, repoPath: input.repoPath, cwd, branch, baseRef };
  }

  async commit(handle: WorkspaceHandle, message: string): Promise<{ sha: string | null }> {
    await git(handle.cwd, ['add', '-A']);
    if ((await exec('git', ['diff', '--cached', '--quiet'], handle.cwd)).code === 0) return { sha: null };
    const args: string[] = [];
    if (!(await this.configured(handle.cwd, 'user.name'))) args.push('-c', `user.name=${this.identity.name}`);
    if (!(await this.configured(handle.cwd, 'user.email'))) args.push('-c', `user.email=${this.identity.email}`);
    await git(handle.cwd, [...args, 'commit', '-m', message]);
    return { sha: (await git(handle.cwd, ['rev-parse', 'HEAD'])).trim() };
  }

  async diff(handle: WorkspaceHandle): Promise<DiffResult> {
    // Stage everything so untracked files appear; the index of a task worktree is ours.
    await git(handle.cwd, ['add', '-A']);
    const patch = await git(handle.cwd, ['diff', '--cached', '--no-color', handle.baseRef]);
    const numstat = await git(handle.cwd, ['diff', '--cached', '--numstat', '-z', '--no-renames', handle.baseRef]);
    const files: string[] = [];
    let linesChanged = 0;
    for (const entry of numstat.split('\0').filter(Boolean)) {
      const [added, deleted, ...rest] = entry.split('\t');
      files.push(rest.join('\t'));
      linesChanged += (added === '-' ? 0 : Number(added)) + (deleted === '-' ? 0 : Number(deleted));
    }
    return { patch, files, linesChanged };
  }

  /**
   * Never pushes main/develop. With a remote: push the branch, then `gh pr create` if gh works,
   * else return a compare link. Without any remote: nothing is pushed and the result is
   * `{kind:'compare', url:'<file URL of repo>#<branch>'}` (the branch lives in the local repo).
   */
  async createPullRequest(handle: WorkspaceHandle, input: { title: string; body: string }): Promise<PullRequestResult> {
    if (PROTECTED_BRANCHES.includes(handle.branch)) throw new Error(`refusing to push protected branch: ${handle.branch}`);
    await this.commit(handle, input.title);

    const remote = await this.remoteName(handle.cwd);
    if (!remote) return { kind: 'compare', url: `${pathToFileURL(handle.repoPath).href}#${handle.branch}` };

    await git(handle.cwd, ['push', '-u', remote, `refs/heads/${handle.branch}:refs/heads/${handle.branch}`]);

    if (await this.gh.available(handle.cwd)) {
      try {
        const url = await this.gh.createPullRequest({ cwd: handle.cwd, branch: handle.branch, title: input.title, body: input.body });
        return { kind: 'pr', url };
      } catch {
        // fall through to the compare link
      }
    }
    const remoteUrl = (await git(handle.cwd, ['config', '--get', `remote.${remote}.url`])).trim();
    return { kind: 'compare', url: compareUrlFromRemote(remoteUrl, handle.branch) ?? `${remoteUrl}#${handle.branch}` };
  }

  /** Remove the task's worktree; optionally delete its branch too. */
  async remove(handle: WorkspaceHandle, opts: { deleteBranch?: boolean } = {}): Promise<void> {
    await git(handle.repoPath, ['worktree', 'remove', '--force', handle.cwd]);
    if (opts.deleteBranch) await git(handle.repoPath, ['branch', '-D', handle.branch]);
  }

  private async configured(cwd: string, key: string): Promise<boolean> {
    const r = await exec('git', ['config', '--get', key], cwd);
    return r.code === 0 && r.stdout.trim() !== '';
  }

  private async remoteName(cwd: string): Promise<string | null> {
    const names = (await git(cwd, ['remote'])).split('\n').map((s) => s.trim()).filter(Boolean);
    return names.includes('origin') ? 'origin' : (names[0] ?? null);
  }
}
