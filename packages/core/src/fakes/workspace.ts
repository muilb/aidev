import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { join, relative, sep } from 'node:path';
import type { DiffResult, PullRequestResult, Workspace, WorkspaceCallOptions, WorkspaceHandle } from '../workspace/types.js';

export interface FakeWorkspaceOptions {
  /** Each task gets `<rootDir>/<taskId>` as its cwd (created on demand). */
  rootDir: string;
  /** Override the diff. Default: every file of the last commit reported as fully added (committed changes only, D-85). */
  diff?: (handle: WorkspaceHandle) => DiffResult | Promise<DiffResult>;
  prKind?: PullRequestResult['kind'];
  /** Artificial delay for createPullRequest (ms), e.g. to test stop during the PR step. */
  prDelayMs?: number;
  /** Files of the base commit of every new (non-fork) task: written into the worktree, never part of the diff (B-052). */
  baseFiles?: Record<string, string>;
}

function walk(dir: string, root: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) walk(abs, root, out);
    else if (entry.isFile()) out.push(relative(root, abs).split(sep).join('/'));
  }
}

function snapshot(cwd: string): Map<string, string> {
  const files: string[] = [];
  walk(cwd, cwd, files);
  return new Map(files.sort().map((f) => [f, readFileSync(join(cwd, f), 'utf8')]));
}

function sameSnapshot(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

/**
 * In-memory Workspace: a plain directory instead of a git worktree. The base is an empty tree;
 * `commit` snapshots the directory, `diff` reports the last snapshot, `restore` rolls the directory
 * back to it. Records commits, restores and PRs.
 */
export class FakeWorkspace implements Workspace {
  readonly commits: { taskId: string; message: string; sha: string }[] = [];
  readonly pullRequests: { taskId: string; title: string; body: string; url: string }[] = [];
  /** The `signal` passed to each call, in call order (for asserting abort propagation). */
  readonly signals: { method: keyof Workspace; signal?: AbortSignal }[] = [];
  /** Paths discarded by each restore() call that discarded something. */
  readonly restores: { taskId: string; discarded: string[] }[] = [];
  private readonly committed = new Map<string, Map<string, string>>();
  /** Files a forked task started from (B-023); the diff only reports what differs from them. */
  private readonly bases = new Map<string, Map<string, string>>();

  constructor(private readonly options: FakeWorkspaceOptions) {}

  async create(input: { taskId: string; repoPath: string; baseRef?: string; baseBranch?: string }, opts?: WorkspaceCallOptions): Promise<WorkspaceHandle> {
    this.signals.push({ method: 'create', signal: opts?.signal });
    const cwd = join(this.options.rootDir, input.taskId);
    mkdirSync(cwd, { recursive: true });
    // Fork (B-023): `baseRef` is a commit of another task → start from its committed files (the last snapshot of that task).
    const from = input.baseRef ? this.commits.find((c) => c.sha === input.baseRef) : undefined;
    const fork = from && this.committed.get(from.taskId);
    const snap = fork ?? (this.options.baseFiles ? new Map(Object.entries(this.options.baseFiles)) : undefined);
    if (snap) {
      for (const [f, content] of snap) {
        mkdirSync(dirname(join(cwd, f)), { recursive: true });
        writeFileSync(join(cwd, f), content);
      }
      this.committed.set(input.taskId, new Map(snap));
      this.bases.set(input.taskId, new Map(snap));
    }
    return {
      taskId: input.taskId,
      repoPath: input.repoPath,
      cwd,
      branch: `aidev/${input.taskId}`,
      baseRef: input.baseRef ?? 'fake-base',
      ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
    };
  }

  /** Resume (B-019): the task's directory must still exist; the committed snapshot lives on in this instance. */
  async open(handle: WorkspaceHandle, opts?: WorkspaceCallOptions): Promise<WorkspaceHandle> {
    this.signals.push({ method: 'open', signal: opts?.signal });
    if (!existsSync(handle.cwd)) throw new Error(`worktree is gone: ${handle.cwd}`);
    return { ...handle };
  }

  /** The task's last commit sha (`handle.baseRef` before any); `headOverride` simulates a moved branch. */
  async head(handle: WorkspaceHandle, opts?: WorkspaceCallOptions): Promise<string> {
    this.signals.push({ method: 'head', signal: opts?.signal });
    return this.headOverride.get(handle.taskId) ?? this.commits.filter((c) => c.taskId === handle.taskId).at(-1)?.sha ?? handle.baseRef;
  }

  /** Test hook: make head() report `sha` for `taskId` (e.g. a commit made outside aidev). */
  readonly headOverride = new Map<string, string>();

  /** A file of the task's base (fork point or `baseFiles`), or null (B-052). */
  async readBaseFile(handle: WorkspaceHandle, path: string, opts?: WorkspaceCallOptions): Promise<string | null> {
    this.signals.push({ method: 'readBaseFile', signal: opts?.signal });
    return this.bases.get(handle.taskId)?.get(path) ?? null;
  }

  async commit(handle: WorkspaceHandle, message: string, opts?: WorkspaceCallOptions): Promise<{ sha: string | null }> {
    this.signals.push({ method: 'commit', signal: opts?.signal });
    const snap = snapshot(handle.cwd);
    if (sameSnapshot(snap, this.committed.get(handle.taskId) ?? new Map())) return { sha: null };
    this.committed.set(handle.taskId, snap);
    const sha = `fakesha${this.commits.length + 1}`;
    this.commits.push({ taskId: handle.taskId, message, sha });
    return { sha };
  }

  async diff(handle: WorkspaceHandle, opts?: WorkspaceCallOptions): Promise<DiffResult> {
    this.signals.push({ method: 'diff', signal: opts?.signal });
    if (this.options.diff) return this.options.diff(handle);
    const snap = this.committed.get(handle.taskId) ?? new Map<string, string>();
    const base = this.bases.get(handle.taskId);
    const files = [...snap.keys()].filter((f) => base?.get(f) !== snap.get(f));
    let linesChanged = 0;
    const patch = files
      .map((f) => {
        const lines = snap.get(f)!.split('\n');
        if (lines.at(-1) === '') lines.pop();
        linesChanged += lines.length;
        return [`--- /dev/null`, `+++ b/${f}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join('\n');
      })
      .join('\n');
    return { patch, files, linesChanged };
  }

  async restore(handle: WorkspaceHandle, opts?: WorkspaceCallOptions): Promise<{ discarded: string[] }> {
    this.signals.push({ method: 'restore', signal: opts?.signal });
    const snap = this.committed.get(handle.taskId) ?? new Map<string, string>();
    const current = snapshot(handle.cwd);
    const discarded: string[] = [];
    for (const [f, content] of current) {
      if (!snap.has(f)) {
        rmSync(join(handle.cwd, f));
        discarded.push(f);
      } else if (snap.get(f) !== content) {
        writeFileSync(join(handle.cwd, f), snap.get(f)!);
        discarded.push(f);
      }
    }
    for (const [f, content] of snap) {
      if (!current.has(f)) {
        mkdirSync(dirname(join(handle.cwd, f)), { recursive: true });
        writeFileSync(join(handle.cwd, f), content);
        discarded.push(f);
      }
    }
    if (discarded.length) this.restores.push({ taskId: handle.taskId, discarded: discarded.sort() });
    return { discarded };
  }

  async createPullRequest(
    handle: WorkspaceHandle,
    input: { title: string; body: string },
    opts?: WorkspaceCallOptions,
  ): Promise<PullRequestResult> {
    this.signals.push({ method: 'createPullRequest', signal: opts?.signal });
    if (this.options.prDelayMs) await new Promise((r) => setTimeout(r, this.options.prDelayMs));
    const kind = this.options.prKind ?? 'compare';
    const url =
      kind === 'pr'
        ? `https://example.invalid/pull/${this.pullRequests.length + 1}`
        : `https://example.invalid/compare/${encodeURIComponent(handle.branch)}`;
    this.pullRequests.push({ taskId: handle.taskId, title: input.title, body: input.body, url });
    return { kind, url };
  }
}
