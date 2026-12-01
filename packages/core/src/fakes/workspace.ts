import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { DiffResult, PullRequestResult, Workspace, WorkspaceCallOptions, WorkspaceHandle } from '../workspace/types.js';

export interface FakeWorkspaceOptions {
  /** Each task gets `<rootDir>/<taskId>` as its cwd (created on demand). */
  rootDir: string;
  /** Override the diff. Default: every file under cwd reported as fully added. */
  diff?: (handle: WorkspaceHandle) => DiffResult | Promise<DiffResult>;
  prKind?: PullRequestResult['kind'];
  /** Artificial delay for createPullRequest (ms), e.g. to test stop during the PR step. */
  prDelayMs?: number;
}

function walk(dir: string, root: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) walk(abs, root, out);
    else if (entry.isFile()) out.push(relative(root, abs).split(sep).join('/'));
  }
}

/** In-memory Workspace: a plain directory instead of a git worktree; records commits and PRs. */
export class FakeWorkspace implements Workspace {
  readonly commits: { taskId: string; message: string; sha: string }[] = [];
  readonly pullRequests: { taskId: string; title: string; body: string; url: string }[] = [];
  /** The `signal` passed to each call, in call order (for asserting abort propagation). */
  readonly signals: { method: keyof Workspace; signal?: AbortSignal }[] = [];

  constructor(private readonly options: FakeWorkspaceOptions) {}

  async create(input: { taskId: string; repoPath: string; baseRef?: string }, opts?: WorkspaceCallOptions): Promise<WorkspaceHandle> {
    this.signals.push({ method: 'create', signal: opts?.signal });
    const cwd = join(this.options.rootDir, input.taskId);
    mkdirSync(cwd, { recursive: true });
    return { taskId: input.taskId, repoPath: input.repoPath, cwd, branch: `aidev/${input.taskId}`, baseRef: input.baseRef ?? 'fake-base' };
  }

  async commit(handle: WorkspaceHandle, message: string, opts?: WorkspaceCallOptions): Promise<{ sha: string }> {
    this.signals.push({ method: 'commit', signal: opts?.signal });
    const sha = `fakesha${this.commits.length + 1}`;
    this.commits.push({ taskId: handle.taskId, message, sha });
    return { sha };
  }

  async diff(handle: WorkspaceHandle, opts?: WorkspaceCallOptions): Promise<DiffResult> {
    this.signals.push({ method: 'diff', signal: opts?.signal });
    if (this.options.diff) return this.options.diff(handle);
    const files: string[] = [];
    walk(handle.cwd, handle.cwd, files);
    files.sort();
    let linesChanged = 0;
    const patch = files
      .map((f) => {
        const lines = readFileSync(join(handle.cwd, f), 'utf8').split('\n');
        if (lines.at(-1) === '') lines.pop();
        linesChanged += lines.length;
        return [`--- /dev/null`, `+++ b/${f}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join('\n');
      })
      .join('\n');
    return { patch, files, linesChanged };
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
