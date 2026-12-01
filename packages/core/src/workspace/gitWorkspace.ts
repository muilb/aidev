import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { aidevHome } from '../paths.js';
import type { DiffResult, PullRequestResult, Workspace, WorkspaceCallOptions, WorkspaceHandle } from './types.js';
import { NETWORK_TIMEOUT_MS, compareUrlFromRemote, defaultGhClient, exec, git, type GhClient } from './git.js';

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

  async create(input: { taskId: string; repoPath: string; baseRef?: string }, opts: WorkspaceCallOptions = {}): Promise<WorkspaceHandle> {
    const { signal } = opts;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(input.taskId)) throw new Error(`invalid task id: ${input.taskId}`);
    const branch = `aidev/${input.taskId}`;
    let top: string;
    try {
      top = (await git(input.repoPath, ['rev-parse', '--show-toplevel'], { signal })).trim();
    } catch (e) {
      signal?.throwIfAborted();
      throw new Error(`not a git repository: ${input.repoPath}`, { cause: e });
    }
    if (realpathSync(top) !== realpathSync(input.repoPath)) {
      throw new Error(`repoPath must be the repository root (${top}), got ${input.repoPath}`);
    }
    let baseRef: string;
    try {
      baseRef = (await git(input.repoPath, ['rev-parse', '--verify', '--quiet', `${input.baseRef ?? 'HEAD'}^{commit}`], { signal })).trim();
    } catch (e) {
      signal?.throwIfAborted();
      throw new Error(
        input.baseRef ? `unknown baseRef: ${input.baseRef}` : `repository has no commits yet: ${input.repoPath} (make an initial commit first)`,
        { cause: e },
      );
    }
    if ((await exec('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], input.repoPath, { signal })).code === 0) {
      throw new Error(`branch already exists: ${branch}`);
    }
    const root = join(this.home, 'worktrees');
    mkdirSync(root, { recursive: true });
    const cwd = join(root, input.taskId);
    if (existsSync(cwd)) throw new Error(`worktree path already exists: ${cwd}`);
    await git(input.repoPath, ['worktree', 'add', '-b', branch, cwd, baseRef], { signal });
    return { taskId: input.taskId, repoPath: input.repoPath, cwd, branch, baseRef };
  }

  async commit(handle: WorkspaceHandle, message: string, opts: WorkspaceCallOptions = {}): Promise<{ sha: string | null }> {
    const { signal } = opts;
    await this.assertOnBranch(handle, signal);
    await git(handle.cwd, ['add', '-A'], { signal });
    if ((await exec('git', ['diff', '--cached', '--quiet'], handle.cwd, { signal })).code === 0) {
      signal?.throwIfAborted();
      return { sha: null };
    }
    const args: string[] = ['-c', 'commit.gpgsign=false'];
    if (!(await this.configured(handle.cwd, 'user.name', signal))) args.push('-c', `user.name=${this.identity.name}`);
    if (!(await this.configured(handle.cwd, 'user.email', signal))) args.push('-c', `user.email=${this.identity.email}`);
    await git(handle.cwd, [...args, 'commit', '--no-verify', '-m', message], { signal });
    return { sha: (await git(handle.cwd, ['rev-parse', 'HEAD'], { signal })).trim() };
  }

  async diff(handle: WorkspaceHandle, opts: WorkspaceCallOptions = {}): Promise<DiffResult> {
    const { signal } = opts;
    // Stage everything so untracked files appear; the index of a task worktree is ours.
    await git(handle.cwd, ['add', '-A'], { signal });
    const common = ['--cached', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];
    const patch = await git(handle.cwd, ['diff', ...common, handle.baseRef], { signal });
    const numstat = await git(handle.cwd, ['diff', ...common, '--numstat', '-z', handle.baseRef], { signal });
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
   * Only `aidev/<taskId>` is ever pushed (never main/develop). With a remote: push the branch, then
   * `gh pr create` if gh works, else return a compare link (`note` carries the gh error). Without any
   * remote: nothing is pushed and the result is `{kind:'compare', url:'<file URL of repo>#<branch>'}`.
   * Credentials in remote URLs are never returned.
   */
  async createPullRequest(
    handle: WorkspaceHandle,
    input: { title: string; body: string },
    opts: WorkspaceCallOptions = {},
  ): Promise<PullRequestResult> {
    const { signal } = opts;
    if (PROTECTED_BRANCHES.includes(handle.branch)) throw new Error(`refusing to push protected branch: ${handle.branch}`);
    if (handle.branch !== `aidev/${handle.taskId}`) throw new Error(`refusing to push ${handle.branch}: expected aidev/${handle.taskId}`);
    await this.commit(handle, input.title, opts);

    const remote = await this.remoteName(handle.cwd, signal);
    if (!remote) return { kind: 'compare', url: `${pathToFileURL(handle.repoPath).href}#${handle.branch}` };

    await this.assertOnBranch(handle, signal);
    await git(handle.cwd, ['push', '-u', '--', remote, `refs/heads/${handle.branch}:refs/heads/${handle.branch}`], {
      signal,
      timeoutMs: NETWORK_TIMEOUT_MS,
    });

    let note: string | undefined;
    if (await this.gh.available(handle.cwd, signal)) {
      try {
        const url = await this.gh.createPullRequest({ cwd: handle.cwd, branch: handle.branch, title: input.title, body: input.body, signal });
        return { kind: 'pr', url };
      } catch (e) {
        signal?.throwIfAborted();
        note = e instanceof Error ? e.message : String(e);
      }
    }
    const remoteUrl = (await git(handle.cwd, ['config', '--get', `remote.${remote}.url`], { signal })).trim();
    const url = compareUrlFromRemote(remoteUrl, handle.branch) ?? `${remote}#${handle.branch}`;
    return note ? { kind: 'compare', url, note } : { kind: 'compare', url };
  }

  /** Remove the task's worktree; optionally delete its branch too. */
  async remove(handle: WorkspaceHandle, opts: { deleteBranch?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    await git(handle.repoPath, ['worktree', 'remove', '--force', handle.cwd], { signal: opts.signal });
    if (opts.deleteBranch) await git(handle.repoPath, ['branch', '-D', handle.branch], { signal: opts.signal });
  }

  private async assertOnBranch(handle: WorkspaceHandle, signal?: AbortSignal): Promise<void> {
    const r = await exec('git', ['symbolic-ref', '-q', 'HEAD'], handle.cwd, { signal });
    signal?.throwIfAborted();
    const head = r.code === 0 ? r.stdout.trim() : '(detached HEAD)';
    if (head !== `refs/heads/${handle.branch}`) {
      throw new Error(`worktree HEAD is ${head}, expected refs/heads/${handle.branch} (branch switched or detached)`);
    }
  }

  private async configured(cwd: string, key: string, signal?: AbortSignal): Promise<boolean> {
    const r = await exec('git', ['config', '--get', key], cwd, { signal });
    return r.code === 0 && r.stdout.trim() !== '';
  }

  private async remoteName(cwd: string, signal?: AbortSignal): Promise<string | null> {
    const names = (await git(cwd, ['remote'], { signal })).split('\n').map((s) => s.trim()).filter(Boolean);
    const name = names.includes('origin') ? 'origin' : (names[0] ?? null);
    if (name !== null && !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(name)) throw new Error(`unsupported remote name: ${name}`);
    return name;
  }
}
