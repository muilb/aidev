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
  /** The branch whose tip `to` is (`refs/heads/<branch>`, or its remote-tracking ref when that is further ahead). */
  branch: string;
}

/** B-059: outcome of a harness rebase. A conflict leaves the worktree exactly as it was (the rebase was aborted). */
export type RebaseResult = { ok: true; newBaseRef: string; head: string } | { ok: false; conflict: true; files: string[] };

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
   * B-059: has the base moved forward? Compares `handle.baseRef` with the tip of `branch` (default `handle.baseBranch`;
   * a stacked task passes `aidev/<A>`) and of its remote-tracking ref, whichever is further ahead. Only a forward move
   * counts: the tip must contain baseRef and must not already be contained in the task's HEAD. Null otherwise, and
   * when the branch is unknown. Never fetches.
   */
  baseAdvanced?(handle: WorkspaceHandle, opts?: WorkspaceCallOptions & { branch?: string }): Promise<BaseAdvance | null>;
  /** B-059: `git fetch` the base branch from the remote (if any) into its remote-tracking ref. Errors are returned, not thrown. */
  fetchBase?(handle: WorkspaceHandle, opts?: WorkspaceCallOptions & { branch?: string }): Promise<{ fetched: boolean; error?: string }>;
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
