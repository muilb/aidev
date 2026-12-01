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
}

export interface DiffResult {
  /** Unified diff text vs baseRef. */
  patch: string;
  files: string[];
  /** Added + removed lines. */
  linesChanged: number;
}

export interface PullRequestResult {
  /** 'pr' when created with `gh`, 'compare' when falling back to a pushed branch + compare link. */
  kind: 'pr' | 'compare';
  url: string;
  /** Why a fallback was used (e.g. the `gh` error message), for auditing. */
  note?: string;
}

/** Optional per-call options; `signal` is aborted when the user stops the task. */
export interface WorkspaceCallOptions {
  signal?: AbortSignal;
}

export interface Workspace {
  /** Create worktree + branch `aidev/<taskId>` from the repo's current HEAD (or baseRef if given). */
  create(input: { taskId: string; repoPath: string; baseRef?: string }, opts?: WorkspaceCallOptions): Promise<WorkspaceHandle>;
  /** Stage everything and commit on the task branch. Returns null sha when there was nothing to commit. */
  commit(handle: WorkspaceHandle, message: string, opts?: WorkspaceCallOptions): Promise<{ sha: string | null }>;
  /** Diff of the task branch (including uncommitted changes) vs baseRef. */
  diff(handle: WorkspaceHandle, opts?: WorkspaceCallOptions): Promise<DiffResult>;
  /** Push branch and open a PR via `gh`, or fall back to a compare link. Never pushes main/develop. */
  createPullRequest(
    handle: WorkspaceHandle,
    input: { title: string; body: string },
    opts?: WorkspaceCallOptions,
  ): Promise<PullRequestResult>;
}
