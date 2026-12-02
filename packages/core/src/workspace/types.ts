/**
 * Workspace contract (SPEC §9, D-08). Real implementation: workspace/ (M3).
 */

export interface WorkspaceHandle {
  taskId: string;
  /** The target repository (the project's registered path). */
  repoPath: string;
  /** The task's git worktree; agents and gates run here. */
  cwd: string;
  /** Always `aidev/<taskId>`. */
  branch: string;
  /** Commit/ref the branch was created from; diffs are computed against it. */
  baseRef: string;
  /**
   * The branch checked out in repoPath when the worktree was created (or the explicit base if it
   * names a branch); undefined when detached. Used as the PR base / compare base (D-90).
   */
  baseBranch?: string;
}

export interface DiffResult {
  /** Unified diff text of the committed task branch vs baseRef (`baseRef..HEAD`; uncommitted changes are not included). */
  patch: string;
  files: string[];
  /** Added + removed lines. */
  linesChanged: number;
  /** Per-file line counts, same order as `files` (binary files count 0/0). Optional: older fakes omit it. */
  fileStats?: FileStat[];
}

/** One changed file of a DiffResult (`git diff --numstat`). */
export interface FileStat {
  path: string;
  added: number;
  removed: number;
}

export interface PullRequestResult {
  /** 'pr' when created with `gh`, 'compare' when falling back to a pushed branch + compare link. */
  kind: 'pr' | 'compare';
  url: string;
  /** Why a fallback was used (e.g. the `gh` error message), for auditing. */
  note?: string;
}

/** B-059: the base a task branch was made from has moved forward (`from` = the task's baseRef, `to` = the new tip). */
export interface BaseAdvance {
  from: string;
  to: string;
  /** The branch whose freshly fetched tip `to` is. */
  branch: string;
}

/**
 * B-059: why a base is not synced. `no_remote`: the repo has no remote (local refs are writable by the agent, so they
 * are never trusted); `fetch_failed`: the fetch of the base branch failed (`detail`); `unknown_branch`: no / unsafe /
 * missing branch on the remote; `up_to_date`: the tip is the base or already in the task branch; `diverged`: the tip
 * does not contain the task's base (not a forward move); `fetch_disabled`: the caller asked not to fetch;
 * `stack_base_running`: the task this one is stacked on is still running or queued; `no_commit`: it has no audited
 * commit yet.
 */
export type BaseSyncReason = 'no_remote' | 'fetch_failed' | 'unknown_branch' | 'up_to_date' | 'diverged' | 'fetch_disabled' | 'stack_base_running' | 'no_commit';

/** B-059: outcome of Workspace.baseAdvanced. */
export type BaseProbe = ({ advanced: true } & BaseAdvance) | { advanced: false; reason: BaseSyncReason; detail?: string };

/**
 * B-059: outcome of a harness rebase. A conflict leaves the worktree exactly as it was (the rebase was aborted);
 * `conflict: false` = the rebase failed without conflicting paths and never started (no rebase in progress, HEAD
 * unchanged); `error` is git's own message.
 */
export type RebaseResult =
  | { ok: true; newBaseRef: string; head: string }
  | { ok: false; conflict: true; files: string[] }
  | { ok: false; conflict: false; files: []; error: string };

/** Optional per-call options; `signal` is aborted when the user stops the task. */
export interface WorkspaceCallOptions {
  signal?: AbortSignal;
}

export interface Workspace {
  /** Create worktree + branch `aidev/<taskId>` from the repo's current HEAD (or baseRef if given). `baseBranch` sets the PR base branch (fork, B-023). */
  create(input: { taskId: string; repoPath: string; baseRef?: string; baseBranch?: string }, opts?: WorkspaceCallOptions): Promise<WorkspaceHandle>;
  /**
   * Re-open the handle of a task's existing worktree (resume, B-019). Never creates anything; throws when
   * the worktree is gone, HEAD is not on `branch`, or `baseRef` is no longer an ancestor of HEAD (D-88).
   * Optional: without it the orchestrator rebuilds the handle from the stored fields as is.
   */
  open?(handle: WorkspaceHandle, opts?: WorkspaceCallOptions): Promise<WorkspaceHandle>;
  /** The commit HEAD points at (sha, as returned by `commit`). Optional; used to check a resume (B-019). */
  head?(handle: WorkspaceHandle, opts?: WorkspaceCallOptions): Promise<string>;
  /**
   * A file (path relative to the repo root) as committed at `handle.baseRef`, or null when it does not exist there.
   * Optional; a resume reads the task's flow from the base commit with it (B-052).
   */
  readBaseFile?(handle: WorkspaceHandle, path: string, opts?: WorkspaceCallOptions): Promise<string | null>;
  /**
   * B-059: has the base moved forward? Fetches `branch` (default `handle.baseBranch`) from the repo's remote into a
   * ref only the harness writes (`refs/aidev/sync/<taskId>`, removed again) and compares that freshly fetched tip
   * with `handle.baseRef` (`checkForward`). Existing local and remote-tracking refs are never read: the agent's
   * worktree shares them. No remote or a failed fetch → `{advanced: false, reason}`. Errors are returned, not thrown.
   */
  baseAdvanced?(handle: WorkspaceHandle, opts?: WorkspaceCallOptions & { branch?: string }): Promise<BaseProbe>;
  /**
   * B-059: is commit `to` a forward move of the task's base? `ok` = it contains `handle.baseRef` and is not already
   * contained in HEAD; `up_to_date` = it is the base or in HEAD; `diverged` = it does not contain the base;
   * `unknown_commit` = no such commit.
   */
  checkForward?(handle: WorkspaceHandle, to: string, opts?: WorkspaceCallOptions): Promise<'ok' | 'up_to_date' | 'diverged' | 'unknown_commit'>;
  /** B-059: commit `sha` is HEAD or an ancestor of it (false for an unknown commit). */
  containsCommit?(handle: WorkspaceHandle, sha: string, opts?: WorkspaceCallOptions): Promise<boolean>;
  /** B-059: paths changed between two commits (`git diff --name-only --no-renames from to`), sorted. */
  filesBetween?(handle: WorkspaceHandle, from: string, to: string, opts?: WorkspaceCallOptions): Promise<string[]>;
  /**
   * B-059: harness rebase (never the agent) of the task branch from `handle.baseRef` onto `onto`
   * (`git rebase --onto <onto> <baseRef>`). The tree must be clean. A conflict aborts the rebase and reports the
   * conflicting files; HEAD and the tree are then unchanged. On success `onto` is an ancestor of the new HEAD (D-88).
   */
  rebase?(handle: WorkspaceHandle, onto: string, opts?: WorkspaceCallOptions): Promise<RebaseResult>;
  /**
   * B-059: run `fn` on a temporary, read-only-by-convention checkout of commit `ref` (outside the task worktree),
   * removed afterwards. Used to capture the gate baseline of a new base.
   */
  withCheckout?<T>(handle: WorkspaceHandle, ref: string, fn: (cwd: string) => Promise<T>, opts?: WorkspaceCallOptions): Promise<T>;
  /** Stage everything and commit on the task branch. Returns null sha when there was nothing to commit. */
  commit(handle: WorkspaceHandle, message: string, opts?: WorkspaceCallOptions): Promise<{ sha: string | null }>;
  /** Committed changes of the task branch vs baseRef (`baseRef..HEAD`). Uncommitted/untracked files are ignored (D-85). */
  diff(handle: WorkspaceHandle, opts?: WorkspaceCallOptions): Promise<DiffResult>;
  /**
   * Discard everything not committed on the task branch: `git reset --hard HEAD` + `git clean -fd`
   * (ignored files such as node_modules are kept). Returns the discarded paths (porcelain-style
   * status entries). Called by the orchestrator after G1/G2 so gate artifacts never reach a commit (D-85).
   */
  restore?(handle: WorkspaceHandle, opts?: WorkspaceCallOptions): Promise<{ discarded: string[] }>;
  /**
   * Push branch and open a PR via `gh` (base = handle.baseBranch when known), or fall back to a compare
   * link. Never pushes main/develop and never creates a commit of its own (a dirty tree is restored first).
   */
  createPullRequest(
    handle: WorkspaceHandle,
    input: { title: string; body: string },
    opts?: WorkspaceCallOptions,
  ): Promise<PullRequestResult>;
}
