import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { join, relative, sep } from 'node:path';
import type { BaseProbe, BaseSyncReason, DiffResult, PullRequestResult, RebaseResult, Workspace, WorkspaceCallOptions, WorkspaceHandle } from '../workspace/types.js';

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

  /**
   * B-059 test hook: the base of `taskId` moves forward with `changes` (null = delete) — on "the remote": baseAdvanced
   * only ever sees tips made here. Returns the new tip's sha.
   */
  advanceBase(taskId: string, changes: Record<string, string | null>): string {
    const prev = this.tips.get(taskId)?.files ?? this.bases.get(taskId) ?? new Map<string, string>();
    const files = new Map(prev);
    for (const [f, c] of Object.entries(changes)) {
      if (c === null) files.delete(f);
      else files.set(f, c);
    }
    const sha = `fakebase${++this.tipCount}`;
    this.tips.set(taskId, { sha, files });
    this.baseSnaps.set(sha, files);
    return sha;
  }

  private readonly tips = new Map<string, { sha: string; files: Map<string, string> }>();
  /** Files of every base commit made by advanceBase, by sha. */
  private readonly baseSnaps = new Map<string, Map<string, string>>();
  /** Base commits a task branch was rebased onto (so they are contained in its HEAD). */
  private readonly contained = new Map<string, Set<string>>();
  private tipCount = 0;
  /** Rebases done (B-059), in call order. */
  readonly rebases: { taskId: string; onto: string; conflict?: string[]; error?: string }[] = [];
  /** B-059 test hook: the next rebase fails with this git message, without conflicts and without starting. */
  nextRebaseError?: string;
  /** B-059 test hook: reason returned by baseAdvanced instead of looking at the tips (e.g. `no_remote`). */
  probeOverride?: { reason: BaseSyncReason; detail?: string };

  async baseAdvanced(handle: WorkspaceHandle, opts?: WorkspaceCallOptions & { branch?: string }): Promise<BaseProbe> {
    this.signals.push({ method: 'baseAdvanced', signal: opts?.signal });
    if (this.probeOverride) return { advanced: false, ...this.probeOverride };
    const tip = this.tips.get(handle.taskId);
    if (!tip) return { advanced: false, reason: 'up_to_date' };
    const fwd = await this.checkForward(handle, tip.sha);
    if (fwd !== 'ok') return { advanced: false, reason: fwd === 'diverged' ? 'diverged' : 'up_to_date' };
    return { advanced: true, from: handle.baseRef, to: tip.sha, branch: opts?.branch ?? handle.baseBranch ?? 'main' };
  }

  async checkForward(handle: WorkspaceHandle, to: string, opts?: WorkspaceCallOptions): Promise<'ok' | 'up_to_date' | 'diverged' | 'unknown_commit'> {
    this.signals.push({ method: 'checkForward', signal: opts?.signal });
    if (to === handle.baseRef || (await this.containsCommit(handle, to))) return 'up_to_date';
    return this.tips.get(handle.taskId)?.sha === to ? 'ok' : 'unknown_commit';
  }

  async containsCommit(handle: WorkspaceHandle, sha: string, opts?: WorkspaceCallOptions): Promise<boolean> {
    this.signals.push({ method: 'containsCommit', signal: opts?.signal });
    return sha === 'fake-base' || this.contained.get(handle.taskId)?.has(sha) === true || this.commits.some((c) => c.taskId === handle.taskId && c.sha === sha);
  }

  async filesBetween(handle: WorkspaceHandle, from: string, to: string, opts?: WorkspaceCallOptions): Promise<string[]> {
    this.signals.push({ method: 'filesBetween', signal: opts?.signal });
    const a = this.baseSnaps.get(from) ?? this.bases.get(handle.taskId) ?? new Map<string, string>();
    const b = this.baseSnaps.get(to) ?? new Map<string, string>();
    return [...new Set([...a.keys(), ...b.keys()])].filter((f) => a.get(f) !== b.get(f)).sort();
  }

  /** Files the task changed vs its base are replayed on the new base; a file both changed differently is a conflict. */
  async rebase(handle: WorkspaceHandle, onto: string, opts?: WorkspaceCallOptions): Promise<RebaseResult> {
    this.signals.push({ method: 'rebase', signal: opts?.signal });
    const tip = this.tips.get(handle.taskId);
    if (!tip || tip.sha !== onto) throw new Error(`unknown base ${onto}`);
    if (this.nextRebaseError !== undefined) {
      const error = this.nextRebaseError;
      this.nextRebaseError = undefined;
      this.rebases.push({ taskId: handle.taskId, onto, error });
      return { ok: false, conflict: false, files: [], error };
    }
    const base = this.bases.get(handle.taskId) ?? new Map<string, string>();
    const mine = this.committed.get(handle.taskId) ?? new Map<string, string>();
    const touched = [...new Set([...base.keys(), ...mine.keys()])].filter((f) => base.get(f) !== mine.get(f));
    const conflict = touched.filter((f) => tip.files.get(f) !== base.get(f) && tip.files.get(f) !== mine.get(f)).sort();
    if (conflict.length > 0) {
      this.rebases.push({ taskId: handle.taskId, onto, conflict });
      return { ok: false, conflict: true, files: conflict };
    }
    const next = new Map(tip.files);
    for (const f of touched) {
      if (mine.has(f)) next.set(f, mine.get(f)!);
      else next.delete(f);
    }
    this.bases.set(handle.taskId, new Map(tip.files));
    this.committed.set(handle.taskId, next);
    await this.restore(handle); // the worktree follows the rebased snapshot
    const sha = `fakesha${this.commits.length + 1}`;
    this.commits.push({ taskId: handle.taskId, message: `rebase onto ${onto}`, sha });
    this.rebases.push({ taskId: handle.taskId, onto });
    if (!this.contained.has(handle.taskId)) this.contained.set(handle.taskId, new Set());
    this.contained.get(handle.taskId)!.add(onto);
    return { ok: true, newBaseRef: onto, head: sha };
  }

  /** A temporary directory with the files of `ref` (a tip from advanceBase, else the task's base). */
  async withCheckout<T>(handle: WorkspaceHandle, ref: string, fn: (cwd: string) => Promise<T>, opts?: WorkspaceCallOptions): Promise<T> {
    this.signals.push({ method: 'withCheckout', signal: opts?.signal });
    const tip = this.tips.get(handle.taskId);
    const files = tip?.sha === ref ? tip.files : (this.bases.get(handle.taskId) ?? new Map<string, string>());
    const dir = join(this.options.rootDir, `.checkout-${handle.taskId}-${++this.tipCount}`);
    mkdirSync(dir, { recursive: true });
    for (const [f, content] of files) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), content);
    }
    try {
      return await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
