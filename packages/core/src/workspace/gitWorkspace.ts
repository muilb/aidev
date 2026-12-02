import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { aidevHome } from '../paths.js';
import type { BaseProbe, DiffResult, FileStat, RebaseResult, PullRequestResult, Workspace, WorkspaceCallOptions, WorkspaceHandle } from './types.js';
import {
  NETWORK_TIMEOUT_MS,
  WorkspaceError,
  compareUrlFromRemote,
  defaultGhClient,
  exec,
  git,
  retryOnGitLock,
  type GhClient,
  type GitLockRetryOptions,
  type GitLockRetryPolicy,
} from './git.js';

export const PROTECTED_BRANCHES = ['main', 'develop'];

/** A branch name safe to put after `refs/heads/` in an argv (B-059). */
const SAFE_BRANCH = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]+$/;

export interface GitWorkspaceOptions {
  /** Data dir; worktrees go to `<home>/worktrees/<taskId>`. Default: aidevHome(). */
  home?: string;
  /** Injectable GitHub CLI wrapper (default: real `gh`). */
  gh?: GhClient;
  /** Committer identity used only when the repo has none configured. */
  fallbackIdentity?: { name: string; email: string };
  /** Backoff for git writes that hit another process's lock file (B-027). Default DEFAULT_GIT_LOCK_RETRY. */
  lockRetry?: GitLockRetryPolicy;
  /** Called before each lock retry (tests, logging). */
  onLockRetry?: GitLockRetryOptions['onRetry'];
}

/** Workspace backed by `git worktree` (SPEC §9, D-08, D-28). */
const DIFF_COMMON = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];

/** Per-file added/removed line counts of `baseRef..HEAD` in `cwd` (renames = delete + add; binary = 0/0). */
export async function diffFileStats(cwd: string, baseRef: string, opts: WorkspaceCallOptions = {}): Promise<FileStat[]> {
  const numstat = await git(cwd, ['diff', ...DIFF_COMMON, '--numstat', '-z', baseRef, 'HEAD'], { signal: opts.signal });
  return numstat
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const [added, removed, ...rest] = entry.split('\t');
      return { path: rest.join('\t'), added: added === '-' ? 0 : Number(added), removed: removed === '-' ? 0 : Number(removed) };
    });
}

export class GitWorkspace implements Workspace {
  private readonly home: string;
  private readonly gh: GhClient;
  private readonly identity: { name: string; email: string };
  private readonly options: GitWorkspaceOptions;

  constructor(options: GitWorkspaceOptions = {}) {
    this.options = options;
    this.home = options.home ?? aidevHome();
    this.gh = options.gh ?? defaultGhClient;
    this.identity = options.fallbackIdentity ?? { name: 'aidev', email: 'aidev@localhost' };
  }

  async create(input: { taskId: string; repoPath: string; baseRef?: string; baseBranch?: string }, opts: WorkspaceCallOptions = {}): Promise<WorkspaceHandle> {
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
    // D-90: the PR base is the branch the work started from (explicit base if it names a branch, else HEAD's branch).
    let baseBranch: string | undefined;
    if (input.baseBranch) {
      baseBranch = input.baseBranch; // a fork keeps its source task's PR base (B-023, Q13b)
    } else if (input.baseRef && (await exec('git', ['show-ref', '--verify', '--quiet', `refs/heads/${input.baseRef}`], input.repoPath, { signal })).code === 0) {
      baseBranch = input.baseRef;
    } else if (!input.baseRef) {
      const r = await exec('git', ['symbolic-ref', '-q', '--short', 'HEAD'], input.repoPath, { signal });
      if (r.code === 0 && r.stdout.trim()) baseBranch = r.stdout.trim();
    }
    signal?.throwIfAborted();
    await this.retrying(signal, async (attempt) => {
      // A failed attempt may already have created the branch (it did not exist above): then check it out.
      const created = attempt > 1 && (await exec('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], input.repoPath, { signal })).code === 0;
      await git(input.repoPath, created ? ['worktree', 'add', cwd, branch] : ['worktree', 'add', '-b', branch, cwd, baseRef], { signal });
    });
    return { taskId: input.taskId, repoPath: input.repoPath, cwd, branch, baseRef, ...(baseBranch ? { baseBranch } : {}) };
  }

  /** Existing worktree of a task (resume, B-019): must exist, be on `aidev/<taskId>`, and still contain baseRef. */
  async open(handle: WorkspaceHandle, opts: WorkspaceCallOptions = {}): Promise<WorkspaceHandle> {
    const { signal } = opts;
    if (handle.branch !== `aidev/${handle.taskId}`) throw new WorkspaceError(`unexpected branch ${handle.branch}: expected aidev/${handle.taskId}`);
    if (!existsSync(handle.cwd)) throw new WorkspaceError(`worktree is gone: ${handle.cwd}`);
    await this.assertOnBranch(handle, signal);
    await this.assertBaseAncestor(handle, signal);
    return { ...handle };
  }

  async head(handle: WorkspaceHandle, opts: WorkspaceCallOptions = {}): Promise<string> {
    return (await git(handle.cwd, ['rev-parse', 'HEAD'], { signal: opts.signal })).trim();
  }

  /** A file as committed at `handle.baseRef` (`git show <baseRef>:<path>`); null when it does not exist there (B-052). */
  async readBaseFile(handle: WorkspaceHandle, path: string, opts: WorkspaceCallOptions = {}): Promise<string | null> {
    const { signal } = opts;
    const spec = `${handle.baseRef}:${path.split('\\').join('/')}`;
    if ((await exec('git', ['cat-file', '-e', spec], handle.cwd, { signal })).code !== 0) {
      signal?.throwIfAborted();
      return null;
    }
    return git(handle.cwd, ['show', spec], { signal });
  }

  async commit(handle: WorkspaceHandle, message: string, opts: WorkspaceCallOptions = {}): Promise<{ sha: string | null }> {
    const { signal } = opts;
    await this.assertOnBranch(handle, signal);
    await this.assertBaseAncestor(handle, signal);
    await this.retrying(signal, () => git(handle.cwd, ['add', '-A'], { signal }));
    if ((await exec('git', ['diff', '--cached', '--quiet'], handle.cwd, { signal })).code === 0) {
      signal?.throwIfAborted();
      return { sha: null };
    }
    const args: string[] = ['-c', 'commit.gpgsign=false'];
    if (!(await this.configured(handle.cwd, 'user.name', signal))) args.push('-c', `user.name=${this.identity.name}`);
    if (!(await this.configured(handle.cwd, 'user.email', signal))) args.push('-c', `user.email=${this.identity.email}`);
    await this.retrying(signal, () => git(handle.cwd, [...args, 'commit', '--no-verify', '-m', message], { signal }));
    return { sha: (await git(handle.cwd, ['rev-parse', 'HEAD'], { signal })).trim() };
  }

  async diff(handle: WorkspaceHandle, opts: WorkspaceCallOptions = {}): Promise<DiffResult> {
    const { signal } = opts;
    // Committed changes only (D-85): gate artifacts and other uncommitted files never count.
    const patch = await git(handle.cwd, ['diff', ...DIFF_COMMON, handle.baseRef, 'HEAD'], { signal });
    const fileStats = await diffFileStats(handle.cwd, handle.baseRef, opts);
    const linesChanged = fileStats.reduce((n, f) => n + f.added + f.removed, 0);
    // fileStats is left out of an empty diff, which keeps its documented `{patch:'', files:[], linesChanged:0}` shape.
    return { patch, files: fileStats.map((f) => f.path), linesChanged, ...(fileStats.length > 0 ? { fileStats } : {}) };
  }

  /** `git reset --hard HEAD` + `git clean -fd` (not -x: ignored files stay). Returns what was discarded. */
  async restore(handle: WorkspaceHandle, opts: WorkspaceCallOptions = {}): Promise<{ discarded: string[] }> {
    const { signal } = opts;
    await this.assertOnBranch(handle, signal);
    const discarded = await this.dirtyEntries(handle.cwd, signal);
    if (discarded.length === 0) return { discarded };
    await this.retrying(signal, () => git(handle.cwd, ['reset', '-q', '--hard', 'HEAD'], { signal }));
    await git(handle.cwd, ['clean', '-q', '-f', '-d'], { signal });
    return { discarded };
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
    // No commit of our own (D-85): anything uncommitted at this point is not reviewed work.
    if ((await this.dirtyEntries(handle.cwd, signal)).length > 0) await this.restore(handle, opts);

    const remote = await this.remoteName(handle.cwd, signal);
    if (!remote) return { kind: 'compare', url: `${pathToFileURL(handle.repoPath).href}#${handle.branch}` };

    await this.assertOnBranch(handle, signal);
    await git(handle.cwd, ['push', '-u', '--', remote, `refs/heads/${handle.branch}:refs/heads/${handle.branch}`], {
      signal,
      timeoutMs: NETWORK_TIMEOUT_MS,
    });

    // D-93: only use the base branch if it exists on the remote; otherwise let gh / the compare link default.
    let base = handle.baseBranch;
    if (base) {
      const r = await exec('git', ['ls-remote', '--heads', remote, `refs/heads/${base}`], handle.cwd, { signal, timeoutMs: NETWORK_TIMEOUT_MS });
      signal?.throwIfAborted();
      if (r.code !== 0 || r.stdout.trim() === '') base = undefined;
    }

    let note: string | undefined;
    if (await this.gh.available(handle.cwd, signal)) {
      try {
        const url = await this.gh.createPullRequest({
          cwd: handle.cwd,
          branch: handle.branch,
          title: input.title,
          body: input.body,
          ...(base ? { base } : {}),
          signal,
        });
        return { kind: 'pr', url };
      } catch (e) {
        signal?.throwIfAborted();
        note = e instanceof Error ? e.message : String(e);
      }
    }
    const remoteUrl = (await git(handle.cwd, ['config', '--get', `remote.${remote}.url`], { signal })).trim();
    const url = compareUrlFromRemote(remoteUrl, handle.branch, base) ?? `${remote}#${handle.branch}`;
    return note ? { kind: 'compare', url, note } : { kind: 'compare', url };
  }

  /**
   * B-059: fetch the base branch from the remote into `refs/aidev/sync/<taskId>` (a ref only the harness names; the
   * agent cannot write refs, G0), read the fetched tip, remove the ref, and compare. Local `refs/heads/<base>` and
   * remote-tracking refs are never read (the agent's worktree shares them). Errors are returned, not thrown.
   */
  async baseAdvanced(handle: WorkspaceHandle, opts: WorkspaceCallOptions & { branch?: string } = {}): Promise<BaseProbe> {
    const { signal } = opts;
    const branch = opts.branch ?? handle.baseBranch;
    if (!branch || !SAFE_BRANCH.test(branch)) return { advanced: false, reason: 'unknown_branch', detail: branch ? `unsafe branch name: ${branch}` : 'the task has no base branch' };
    let remote: string | null;
    try {
      remote = await this.remoteName(handle.cwd, signal);
    } catch (e) {
      signal?.throwIfAborted();
      return { advanced: false, reason: 'fetch_failed', detail: e instanceof Error ? e.message : String(e) };
    }
    if (!remote) return { advanced: false, reason: 'no_remote', detail: 'the repository has no remote; local refs are not trusted as a new base' };
    const ref = `refs/aidev/sync/${handle.taskId}`;
    const r = await exec('git', ['fetch', '--no-tags', '--', remote, `+refs/heads/${branch}:${ref}`], handle.cwd, {
      signal,
      timeoutMs: NETWORK_TIMEOUT_MS,
    });
    signal?.throwIfAborted();
    let sha = '';
    try {
      if (r.code !== 0) {
        const msg = r.stderr.trim().split('\n').slice(-3).join(' ') || `git fetch exited ${r.code}`;
        return { advanced: false, reason: /couldn't find remote ref/i.test(r.stderr) ? 'unknown_branch' : 'fetch_failed', detail: msg };
      }
      const v = await exec('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], handle.cwd, { signal });
      sha = v.code === 0 ? v.stdout.trim() : '';
    } finally {
      await exec('git', ['update-ref', '-d', ref], handle.cwd, {});
    }
    signal?.throwIfAborted();
    if (!sha) return { advanced: false, reason: 'unknown_branch', detail: `${remote} has no branch ${branch}` };
    const fwd = await this.checkForward(handle, sha, { signal });
    if (fwd !== 'ok') return { advanced: false, reason: fwd === 'diverged' ? 'diverged' : 'up_to_date' };
    return { advanced: true, from: handle.baseRef, to: sha, branch };
  }

  async checkForward(handle: WorkspaceHandle, to: string, opts: WorkspaceCallOptions = {}): Promise<'ok' | 'up_to_date' | 'diverged' | 'unknown_commit'> {
    const { signal } = opts;
    const v = await exec('git', ['rev-parse', '--verify', '--quiet', `${to}^{commit}`], handle.cwd, { signal });
    signal?.throwIfAborted();
    const sha = v.code === 0 ? v.stdout.trim() : '';
    if (!sha) return 'unknown_commit';
    if (!(await this.isAncestor(handle.cwd, handle.baseRef, sha, signal))) return 'diverged';
    if (sha === handle.baseRef || (await this.isAncestor(handle.cwd, sha, 'HEAD', signal))) return 'up_to_date';
    return 'ok';
  }

  async containsCommit(handle: WorkspaceHandle, sha: string, opts: WorkspaceCallOptions = {}): Promise<boolean> {
    return this.isAncestor(handle.cwd, sha, 'HEAD', opts.signal);
  }

  async filesBetween(handle: WorkspaceHandle, from: string, to: string, opts: WorkspaceCallOptions = {}): Promise<string[]> {
    const out = await git(handle.cwd, ['diff', '--name-only', '--no-renames', '-z', from, to, '--'], { signal: opts.signal });
    return [...new Set(out.split('\0').filter(Boolean))].sort();
  }

  /**
   * B-059: `git rebase --onto <onto> <baseRef>` on the task branch, run by the harness with hooks disabled. A failed
   * rebase is always aborted (worktree and HEAD back as they were); conflicting paths are returned. A rebase that
   * failed without conflicts and never started (no rebase in progress, HEAD unchanged — e.g. an untracked ignored file
   * the new base would overwrite) returns git's own message; anything else is a WorkspaceError.
   */
  async rebase(handle: WorkspaceHandle, onto: string, opts: WorkspaceCallOptions = {}): Promise<RebaseResult> {
    const { signal } = opts;
    await this.assertOnBranch(handle, signal);
    await this.assertBaseAncestor(handle, signal);
    if ((await this.dirtyEntries(handle.cwd, signal)).length > 0) throw new WorkspaceError('cannot rebase: the worktree has uncommitted changes');
    const target = (await git(handle.cwd, ['rev-parse', '--verify', '--quiet', `${onto}^{commit}`], { signal })).trim();
    const before = (await git(handle.cwd, ['rev-parse', 'HEAD'], { signal })).trim();
    const args = ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.editor=true', '-c', 'rebase.autoStash=false', '-c', 'rebase.updateRefs=false'];
    if (!(await this.configured(handle.cwd, 'user.name', signal))) args.push('-c', `user.name=${this.identity.name}`);
    if (!(await this.configured(handle.cwd, 'user.email', signal))) args.push('-c', `user.email=${this.identity.email}`);
    const r = await exec('git', [...args, 'rebase', '--no-autosquash', '--onto', target, handle.baseRef], handle.cwd, { signal });
    if (r.code !== 0) {
      const unmerged = await exec('git', ['diff', '--name-only', '--diff-filter=U', '-z'], handle.cwd, { signal });
      const files = unmerged.stdout.split('\0').filter(Boolean).sort();
      const abort = (await this.rebaseInProgress(handle.cwd)) ? await exec('git', ['-c', 'core.hooksPath=/dev/null', 'rebase', '--abort'], handle.cwd, {}) : undefined;
      const after = (await exec('git', ['rev-parse', 'HEAD'], handle.cwd, {})).stdout.trim();
      const onBranch = (await exec('git', ['symbolic-ref', '-q', 'HEAD'], handle.cwd, {})).stdout.trim() === `refs/heads/${handle.branch}`;
      signal?.throwIfAborted();
      if ((abort && abort.code !== 0) || after !== before || !onBranch || (await this.rebaseInProgress(handle.cwd))) {
        throw new WorkspaceError(`rebase failed and could not be aborted cleanly: ${abort?.stderr.trim() || r.stderr.trim()}`);
      }
      if (files.length > 0) return { ok: false, conflict: true, files };
      // No conflict and nothing to abort: git refused to start; its own message says why.
      return { ok: false, conflict: false, files: [], error: r.stderr.trim() || r.stdout.trim() || `git rebase exited ${r.code}` };
    }
    const moved = { ...handle, baseRef: target };
    await this.assertOnBranch(moved, signal);
    await this.assertBaseAncestor(moved, signal); // D-88 holds for the new base
    return { ok: true, newBaseRef: target, head: (await git(handle.cwd, ['rev-parse', 'HEAD'], { signal })).trim() };
  }

  /** A rebase is in progress in the worktree at `cwd` (`rebase-merge` / `rebase-apply` in its git dir). */
  private async rebaseInProgress(cwd: string): Promise<boolean> {
    for (const name of ['rebase-merge', 'rebase-apply']) {
      const r = await exec('git', ['rev-parse', '--git-path', name], cwd, {});
      if (r.code === 0 && r.stdout.trim() && existsSync(resolve(cwd, r.stdout.trim()))) return true;
    }
    return false;
  }

  /** Repos whose orphaned `.checkout-*` worktrees (a crash during withCheckout) were cleaned up in this process. */
  private readonly prunedCheckouts = new Set<string>();
  /** withCheckout directories in use right now (never removed by that cleanup). */
  private readonly activeCheckouts = new Set<string>();

  /**
   * B-059: a detached temporary worktree of `ref` (under `<home>/worktrees/.checkout-*`), removed after `fn`. The first
   * call for a repo after start removes orphaned `.checkout-*` directories and prunes their worktree entries.
   */
  async withCheckout<T>(handle: WorkspaceHandle, ref: string, fn: (cwd: string) => Promise<T>, opts: WorkspaceCallOptions = {}): Promise<T> {
    const { signal } = opts;
    const root = join(this.home, 'worktrees');
    mkdirSync(root, { recursive: true });
    if (!this.prunedCheckouts.has(handle.repoPath)) {
      this.prunedCheckouts.add(handle.repoPath);
      for (const name of readdirSync(root)) {
        const dir = join(root, name);
        if (name.startsWith('.checkout-') && !this.activeCheckouts.has(dir)) rmSync(dir, { recursive: true, force: true });
      }
      await exec('git', ['worktree', 'prune'], handle.repoPath, {});
    }
    const dir = mkdtempSync(join(root, `.checkout-${handle.taskId}-`));
    this.activeCheckouts.add(dir);
    try {
      rmSync(dir, { recursive: true, force: true }); // `worktree add` wants a path that does not exist
      const sha = (await git(handle.repoPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { signal })).trim();
      await this.retrying(signal, () => git(handle.repoPath, ['worktree', 'add', '--detach', dir, sha], { signal }));
      try {
        return await fn(dir);
      } finally {
        await exec('git', ['worktree', 'remove', '--force', dir], handle.repoPath, {});
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      this.activeCheckouts.delete(dir);
    }
  }

  /** Remove the task's worktree; optionally delete its branch too. */
  async remove(handle: WorkspaceHandle, opts: { deleteBranch?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    const { signal } = opts;
    await this.retrying(signal, () => git(handle.repoPath, ['worktree', 'remove', '--force', handle.cwd], { signal }));
    if (opts.deleteBranch) await this.retrying(signal, () => git(handle.repoPath, ['branch', '-D', handle.branch], { signal }));
  }

  /** Retry a git write while it fails on another process's lock file (B-027); other errors are thrown at once. */
  private retrying<T>(signal: AbortSignal | undefined, fn: (attempt: number) => Promise<T>): Promise<T> {
    return retryOnGitLock(fn, {
      ...(this.options.lockRetry ? { policy: this.options.lockRetry } : {}),
      ...(this.options.onLockRetry ? { onRetry: this.options.onLockRetry } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  /** Uncommitted entries (`git status --porcelain`, untracked files listed individually, ignored files excluded). */
  private async dirtyEntries(cwd: string, signal?: AbortSignal): Promise<string[]> {
    const out = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { signal });
    const entries: string[] = [];
    const parts = out.split('\0');
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      if (!p) continue;
      entries.push(p.slice(3));
      if (p[0] === 'R' || p[0] === 'C') i++; // skip the rename source
    }
    return entries;
  }

  /** D-88: the task branch must still contain baseRef (no rebase/reset past it). */
  private async assertBaseAncestor(handle: WorkspaceHandle, signal?: AbortSignal): Promise<void> {
    const r = await exec('git', ['merge-base', '--is-ancestor', handle.baseRef, 'HEAD'], handle.cwd, { signal });
    signal?.throwIfAborted();
    if (r.code !== 0) throw new WorkspaceError(`baseRef ${handle.baseRef.slice(0, 12)} is no longer an ancestor of HEAD (history was rewritten)`);
  }

  private async assertOnBranch(handle: WorkspaceHandle, signal?: AbortSignal): Promise<void> {
    const r = await exec('git', ['symbolic-ref', '-q', 'HEAD'], handle.cwd, { signal });
    signal?.throwIfAborted();
    const head = r.code === 0 ? r.stdout.trim() : '(detached HEAD)';
    if (head !== `refs/heads/${handle.branch}`) {
      throw new WorkspaceError(`worktree HEAD is ${head}, expected refs/heads/${handle.branch} (branch switched or detached)`);
    }
  }

  /** `a` is an ancestor of (or equal to) `b`. */
  private async isAncestor(cwd: string, a: string, b: string, signal?: AbortSignal): Promise<boolean> {
    const r = await exec('git', ['merge-base', '--is-ancestor', a, b], cwd, { signal });
    signal?.throwIfAborted();
    return r.code === 0;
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
