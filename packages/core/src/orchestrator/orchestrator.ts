import { existsSync } from 'node:fs';
import type { AuditLog } from '../audit/auditLog.js';
import type { NewTaskInput, ProjectStore, Task, TaskStore } from '../db/stores.js';
import type { Decider, FindingResolution, SkillChoice } from '../decider/types.js';
import type { GateResult, GateRunner, GateSession, GateStage, GateStageInput } from '../gates/types.js';
import { MODEL_PREFIX, redactSecrets } from '../providers/errors.js';
import { isBlockedToolCall } from '../providers/g0.js';
import type { AgentPhase } from '../providers/phase.js';
import type { AgentEvent, AgentProvider } from '../providers/types.js';
import type { Skill, SkillRegistry } from '../skills/types.js';
import type { Actor, EndReason, Finding, ReviewResult, TaskState } from '../types.js';
import { isTerminalState } from '../types.js';
import type { DiffResult, Workspace, WorkspaceHandle } from '../workspace/types.js';
import type { AgentRole, OrchestratorEvent, OrchestratorEventBody, OrchestratorListener, ResumeAgentOverride, UsageTotals } from './events.js';
import { implementerProviderError, type ResolveProvider } from './agentProviders.js';
import { findingSetKey, gateFindings, lastRoundFindings } from './findings.js';
import { DEFAULT_MAX_PATCH_CHARS, implementPrompt, planPrompt, reviewPrompt, reviewRetryPrompt, truncateText } from './prompts.js';
import { parseReview } from './review.js';
import { assertTransition, canResume, resumeBlocker, type RecordedGateStage, type ResumeBlocker, type ResumeState } from './stateMachine.js';

/** Collaborators, all behind interfaces so real implementations can be swapped in (M2–M6). */
export interface OrchestratorDeps {
  tasks: TaskStore;
  projects: ProjectStore;
  audit: AuditLog;
  /** Claude in production: PLANNING and IMPLEMENTING. */
  implementer: AgentProvider;
  /** Codex in production: REVIEWING. May be the same instance as `implementer` in tests. */
  reviewer: AgentProvider;
  /**
   * Optional per-task provider choice (B-006): called once per role per run with the task's
   * `<role>_provider` (undefined = not chosen). Absent → `implementer` / `reviewer` above.
   */
  resolveProvider?: ResolveProvider;
  gates: GateRunner;
  workspace: Workspace;
  decider: Decider;
  skills: SkillRegistry;
}

export interface OrchestratorConfig {
  /** Used when neither the task nor gates.yaml sets max_iterations. Default 5. */
  maxIterations?: number;
  /** Per agent turn (D-18). Default 30 minutes. */
  agentTimeoutMs?: number;
  /** How many times a stage is re-run while a gate reports env_error (D-03). Default 2. */
  gateEnvRetries?: number;
  /** Cap for a patch stored in audit events or embedded in prompts / Decider calls. Default 200 000 chars. */
  maxPatchChars?: number;
  /** shutdown(): how long to wait for a PR step that has already started (D-92). Default 30 000 ms. */
  shutdownPrWaitMs?: number;
}

export type ApprovalKind = 'plan' | 'pr';

export interface ApprovalDecision {
  approved: boolean;
  comment?: string;
}

/** Options of Orchestrator.resume (B-019). */
export interface ResumeOptions {
  /**
   * Where to continue. 'REVIEWING' reviews the last gated commit (B-019); 'IMPLEMENTING' starts a new
   * round with the findings of the last failed round, read back from the audit (B-020).
   */
  from: ResumeState;
  /** Reviewer for the rest of the task; stored on the task (a new provider resets model/effort unless given). */
  reviewer?: ResumeAgentOverride;
  /**
   * Free text from the user (B-020), trimmed, at most MAX_RESUME_NOTE_CHARS, passed through redactSecrets.
   * Goes into the first implement prompt after the resume under "User guidance" (never later rounds) and
   * is recorded in `task_resumed`. A blank note counts as none.
   */
  note?: string;
  /**
   * New iteration cap for the task (integer, above the iterations already used); stored on the task.
   * Without it, resuming a task whose cap is used up (`max_iterations`) into IMPLEMENTING grants exactly
   * one more round (cap = iteration + 1), not stored.
   */
  maxIterations?: number;
}

/** Longest `note` accepted by Orchestrator.resume. */
export const MAX_RESUME_NOTE_CHARS = 4000;

/** Thrown by Orchestrator.resume when the task cannot be resumed; `code` is machine-readable (API 409/400). */
export class ResumeError extends Error {
  constructor(
    readonly code: ResumeBlocker | 'not_found' | 'unsupported' | 'invalid_reviewer' | 'invalid_note' | 'invalid_max_iterations',
    message: string,
  ) {
    super(message);
    this.name = 'ResumeError';
  }
}

/** Options of Orchestrator.forkTask (B-023). Agent overrides replace the whole role, like POST /api/tasks. */
export interface ForkOptions {
  /** Where the new worktree starts: the source's last commit with a sha (default), or the source's own base. */
  at?: 'last_commit' | 'base';
  description?: string;
  implementer?: { provider: string | null; model: string | null; effort: string | null };
  reviewer?: { provider: string | null; model: string | null; effort: string | null };
  approvePlan?: boolean;
  approvePR?: boolean;
  maxIterations?: number | null;
}

/** Thrown by Orchestrator.forkTask; `code` is machine-readable (API 404/409). */
export class ForkError extends Error {
  constructor(
    readonly code: 'not_found' | 'no_commit' | 'no_base',
    message: string,
  ) {
    super(message);
    this.name = 'ForkError';
  }
}

/** Thrown inside a run to end the task in a terminal state. */
class TaskEnd extends Error {
  constructor(
    readonly state: 'FAILED' | 'STOPPED',
    readonly reason: EndReason,
    readonly detail?: string,
  ) {
    super(`${state}: ${reason}${detail ? ` (${detail})` : ''}`);
  }
}

interface RunContext {
  task: Task;
  state: TaskState;
  iteration: number;
  stop: AbortController;
  handle?: WorkspaceHandle;
  skill?: Skill;
  gates?: GateSession;
  implementerSession?: string;
  /** Provider of each role, resolved on first use and kept for the run (a review retry resumes the same vendor). */
  providers?: Partial<Record<AgentRole, AgentProvider>>;
  usage: Record<AgentRole, UsageTotals>;
  /** Set right before createPullRequest starts; from then on stop() is refused (D-41). */
  prStarted?: boolean;
  /** task_finished has been recorded. */
  finished?: boolean;
  /** The gate session has been disposed. */
  gatesDisposed?: boolean;
}

interface PendingApproval {
  taskId: string;
  kind: ApprovalKind;
  resolve: (d: ApprovalDecision) => void;
}

const ROLE_ACTOR: Record<AgentRole, Actor> = { implementer: 'claude', reviewer: 'codex' };

/**
 * Audit actor of an agent: the vendor that actually ran (claude / codex); the role stays in the
 * payload (`role`, `providerId`). FakeProvider keeps the role mapping of D-27 (D-95).
 */
export function agentActor(role: AgentRole, provider: Pick<AgentProvider, 'id'>): Actor {
  return provider.id === 'claude' || provider.id === 'codex' ? provider.id : ROLE_ACTOR[role];
}

function anySignal(signals: AbortSignal[]): { signal: AbortSignal; dispose: () => void } {
  const ctl = new AbortController();
  const cleanups: (() => void)[] = [];
  for (const s of signals) {
    if (s.aborted) {
      ctl.abort(s.reason);
      break;
    }
    const on = () => ctl.abort(s.reason);
    s.addEventListener('abort', on, { once: true });
    cleanups.push(() => s.removeEventListener('abort', on));
  }
  return { signal: ctl.signal, dispose: () => cleanups.forEach((c) => c()) };
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Runs tasks through the SPEC §4 state machine, one at a time (D-06, FIFO queue).
 * Every step is written to the audit log and emitted to subscribers.
 */
export class Orchestrator {
  private readonly listeners = new Set<OrchestratorListener>();
  private readonly queue: string[] = [];
  private current?: { taskId: string; ctx?: RunContext; stop: AbortController };
  private pending?: PendingApproval;
  /** Queued resumes (B-019): the task stays FAILED/STOPPED in the DB until its run starts. */
  private readonly resumes = new Map<string, ResumeOptions>();
  /** Tasks whose resume() is checking the worktree (async), not yet queued. */
  private readonly resuming = new Set<string>();
  private idleWaiters: (() => void)[] = [];
  private readonly config: Required<OrchestratorConfig>;
  /** Set by shutdown(): no new task starts and the running one ends without a terminal state (D-86). */
  private shuttingDown = false;
  private running?: Promise<void>;

  constructor(
    private readonly deps: OrchestratorDeps,
    config: OrchestratorConfig = {},
  ) {
    this.config = {
      maxIterations: config.maxIterations ?? 5,
      agentTimeoutMs: config.agentTimeoutMs ?? 30 * 60 * 1000,
      gateEnvRetries: config.gateEnvRetries ?? 2,
      maxPatchChars: config.maxPatchChars ?? DEFAULT_MAX_PATCH_CHARS,
      shutdownPrWaitMs: config.shutdownPrWaitMs ?? 30_000,
    };
  }

  // ---------------------------------------------------------------- public API

  subscribe(listener: OrchestratorListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Create a task in CREATED and queue it (D-06). */
  createTask(input: NewTaskInput): Task {
    if (!this.deps.projects.get(input.projectId)) throw new Error(`project not found: ${input.projectId}`);
    if (input.maxIterations != null && input.maxIterations < 1) throw new Error('maxIterations must be >= 1');
    const task = this.deps.tasks.create(input);
    this.record(
      {
        type: 'task_created',
        taskId: task.id,
        description: task.description,
        skill: task.skill,
        approvePlan: task.approvePlan,
        approvePR: task.approvePR,
        maxIterations: task.maxIterations,
        ...agentChoice('implementer', task.implementerProvider, task.implementerModel, task.implementerEffort),
        ...agentChoice('reviewer', task.reviewerProvider, task.reviewerModel, task.reviewerEffort),
      },
      'user',
    );
    if (task.forkedFrom && task.forkPoint) {
      this.record({ type: 'task_forked', taskId: task.id, from: task.forkedFrom, fromSeq: this.deps.tasks.get(task.forkedFrom)?.seq ?? null, sha: task.forkPoint }, 'user');
    }
    this.queue.push(task.id);
    this.kick();
    return task;
  }

  /**
   * Fork a task (B-023): a new task with the source's description, resolved skill, approvals, cap and raw
   * agent selection (D-108), unless overridden. Its worktree/branch `aidev/<newId>` starts at the source's
   * last commit with a sha (or the source's base), so the source need not be finished and is not touched.
   * The new task runs its own PLANNING (the source plan is not reused) and captures its own gate baseline
   * at start, i.e. against the fork point (D-103 applies per task); its PR base is the source's base branch.
   */
  forkTask(sourceId: string, opts: ForkOptions = {}): Task {
    const src = this.deps.tasks.get(sourceId);
    if (!src) throw new ForkError('not_found', `task not found: ${sourceId}`);
    let sha: string | undefined;
    if ((opts.at ?? 'last_commit') === 'base') {
      sha = src.baseRef ?? undefined;
      if (!sha) throw new ForkError('no_base', 'the task has not created its worktree yet, so it has no base to fork from');
    } else {
      sha = this.deps.audit
        .list({ taskId: sourceId })
        .filter((e) => e.type === 'commit')
        .map((e) => (e.payload as { sha: string | null }).sha)
        .filter((s): s is string => !!s)
        .at(-1);
      if (!sha) throw new ForkError('no_commit', 'the task has no commit yet; fork from its base instead');
    }
    const impl = opts.implementer ?? { provider: src.implementerProvider, model: src.implementerModel, effort: src.implementerEffort };
    const rev = opts.reviewer ?? { provider: src.reviewerProvider, model: src.reviewerModel, effort: src.reviewerEffort };
    return this.createTask({
      projectId: src.projectId,
      description: opts.description?.trim() || src.description,
      skill: src.resolvedSkill ?? src.skill,
      approvePlan: opts.approvePlan ?? src.approvePlan,
      approvePR: opts.approvePR ?? src.approvePR,
      maxIterations: opts.maxIterations !== undefined ? opts.maxIterations : src.maxIterations,
      implementerProvider: impl.provider,
      implementerModel: impl.model,
      implementerEffort: impl.effort,
      reviewerProvider: rev.provider,
      reviewerModel: rev.model,
      reviewerEffort: rev.effort,
      forkedFrom: src.id,
      forkPoint: sha,
    });
  }

  /**
   * Call once at startup (D-07): tasks left mid-run are marked FAILED `interrupted`
   * (never resumed); tasks still in CREATED are queued again in creation order.
   */
  recover(): { interrupted: string[]; queued: string[] } {
    const interrupted: string[] = [];
    const queued: string[] = [];
    for (const t of this.deps.tasks.list()) {
      if (this.current?.taskId === t.id || this.queue.includes(t.id)) continue;
      if (t.state === 'CREATED') {
        this.queue.push(t.id);
        queued.push(t.id);
      } else if (!isTerminalState(t.state)) {
        this.endStored(t, 'FAILED', 'interrupted', 'server restarted while the task was running');
        interrupted.push(t.id);
      }
    }
    this.kick();
    return { interrupted, queued };
  }

  /**
   * User stop: aborts the running task (→ STOPPED) or removes a queued one.
   * Returns false if the task is not running/queued, or once PR creation has begun (D-41).
   */
  stop(taskId: string): boolean {
    if (this.current?.taskId === taskId) {
      if (this.current.ctx?.prStarted) return false;
      this.current.stop.abort(new Error('stopped by user'));
      return true;
    }
    const i = this.queue.indexOf(taskId);
    if (i >= 0) {
      this.queue.splice(i, 1);
      // A queued resume is just dropped: the task never left its terminal state.
      const t = this.resumes.delete(taskId) ? undefined : this.deps.tasks.get(taskId);
      if (t) this.endStored(t, 'STOPPED', 'user_stop');
      this.kick();
      return true;
    }
    return false;
  }

  /**
   * Why `taskId` cannot be resumed into `to` right now, or null (B-019, D-103). Besides resumeBlocker()
   * over the stored task, its gate baseline and recorded gate runs: the worktree must exist on disk, and
   * a task that is running or queued gets `not_resumable_state`.
   */
  resumeCheck(taskId: string, to: ResumeState): ResumeBlocker | null {
    const task = this.deps.tasks.get(taskId);
    if (!task || this.current?.taskId === taskId || this.queue.includes(taskId) || this.resuming.has(taskId)) return 'not_resumable_state';
    const history = this.deps.audit.list({ taskId });
    const stages: RecordedGateStage[] = history.filter((e) => e.type === 'gate_results').map((e) => e.payload as RecordedGateStage);
    // The state the task was in when it last ended (the `from` of its last move into a terminal state).
    const lastActiveState = history
      .filter((e) => e.type === 'task_state' && isTerminalState((e.payload as { to: TaskState }).to))
      .map((e) => (e.payload as { from: TaskState }).from)
      .at(-1);
    const blocker = resumeBlocker({ ...task, gateBaseline: this.deps.tasks.getGateBaseline(taskId), lastActiveState }, stages, to);
    if (blocker) return blocker;
    return existsSync(task.worktreePath!) ? null : 'no_worktree';
  }

  /**
   * REVIEWING reviews HEAD without re-running G1/G2, so HEAD must be the commit those gates passed on
   * (the last `commit` event with a sha) and the branch must still differ from baseRef (B-019 review).
   * Returns null when the workspace cannot report HEAD (optional `Workspace.head`).
   */
  private async reviewTargetBlocker(taskId: string, handle: WorkspaceHandle, signal?: AbortSignal): Promise<'head_changed' | 'empty_diff' | null> {
    const ws = this.deps.workspace;
    const expected = this.deps.audit
      .list({ taskId })
      .filter((e) => e.type === 'commit')
      .map((e) => (e.payload as { sha: string | null }).sha)
      .filter((sha): sha is string => !!sha)
      .at(-1);
    if (ws.head && expected !== undefined && (await ws.head(handle, { signal })) !== expected) return 'head_changed';
    const diff = await ws.diff(handle, { signal });
    return diff.files.length === 0 && diff.patch.trim() === '' ? 'empty_diff' : null;
  }

  /** The handle of a task's existing worktree, from the DB (+ baseBranch from `workspace_created`); undefined if incomplete. */
  private storedHandle(task: Task): WorkspaceHandle | undefined {
    const project = this.deps.projects.get(task.projectId);
    if (!project || !task.worktreePath || !task.branch || !task.baseRef) return undefined;
    const created = this.deps.audit.list({ taskId: task.id }).find((e) => e.type === 'workspace_created')?.payload as { baseBranch?: string } | undefined;
    return {
      taskId: task.id,
      repoPath: project.path,
      cwd: task.worktreePath,
      branch: task.branch,
      baseRef: task.baseRef,
      ...(created?.baseBranch ? { baseBranch: created.baseBranch } : {}),
    };
  }

  /** `{baseBranch}` of a task's `workspace_created` event, or `{}`. */
  private baseBranchOf(taskId: string): { baseBranch?: string } {
    const created = this.deps.audit.list({ taskId }).find((e) => e.type === 'workspace_created')?.payload as { baseBranch?: string } | undefined;
    return created?.baseBranch ? { baseBranch: created.baseBranch } : {};
  }

  /** The vendor of the task's last reviewer turn (audit `providerId`), if any. */
  private lastReviewerProvider(taskId: string): string | undefined {
    return this.deps.audit
      .list({ taskId })
      .filter((e) => e.type === 'agent_prompt' && (e.payload as { role?: string }).role === 'reviewer')
      .map((e) => (e.payload as { providerId: string }).providerId)
      .at(-1);
  }

  /**
   * Resume a FAILED/STOPPED task on user request (B-019, D-103). Throws ResumeError when it cannot be
   * resumed; otherwise queues it like a new task (D-06) and returns. The run reopens the existing worktree,
   * re-inits the gates with the task-start baseline, keeps plan and iteration (D-24) and starts new agent
   * sessions. From 'REVIEWING' it reviews the last commit (whose G1/G2 passed), then continues the normal
   * loop. Never called automatically: a restart still marks running tasks `interrupted` (D-07).
   */
  async resume(taskId: string, opts: ResumeOptions): Promise<Task> {
    const task = this.deps.tasks.get(taskId);
    if (!task) throw new ResumeError('not_found', `task not found: ${taskId}`);
    if (opts.from !== 'REVIEWING' && opts.from !== 'IMPLEMENTING') throw new ResumeError('unsupported', `resume from ${String(opts.from)} is not supported`);
    const note = opts.note?.trim();
    if (note && note.length > MAX_RESUME_NOTE_CHARS) throw new ResumeError('invalid_note', `note is longer than ${MAX_RESUME_NOTE_CHARS} characters`);
    if (opts.maxIterations !== undefined && (!Number.isInteger(opts.maxIterations) || opts.maxIterations <= task.iteration)) {
      throw new ResumeError('invalid_max_iterations', `maxIterations must be an integer above the ${task.iteration} iteration(s) already used`);
    }
    const blocker = this.resumeCheck(taskId, opts.from);
    if (blocker) throw new ResumeError(blocker, `task ${taskId} cannot be resumed into ${opts.from}: ${blocker}`);
    // Guard the awaits below against a second resume of the same task.
    this.resuming.add(taskId);
    try {
      const handle = this.storedHandle(task);
      if (!handle) throw new ResumeError('no_worktree', `task ${taskId} has no stored worktree, branch or base ref`);
      if (opts.from === 'REVIEWING') {
        let target: 'head_changed' | 'empty_diff' | null;
        try {
          target = await this.reviewTargetBlocker(taskId, handle);
        } catch (e) {
          throw new ResumeError('head_changed', `cannot read the worktree of task ${taskId}: ${errorMessage(e)}`);
        }
        if (target) throw new ResumeError(target, `task ${taskId} cannot be resumed into ${opts.from}: ${target}`);
      }
      return this.enqueueResume(task, { ...opts, note: note ? redactSecrets(note) : undefined });
    } finally {
      this.resuming.delete(taskId);
    }
  }

  private enqueueResume(task: Task, opts: ResumeOptions): Task {
    const taskId = task.id;
    const r = opts.reviewer;
    if (r?.provider !== undefined && this.deps.resolveProvider) {
      try {
        this.deps.resolveProvider('reviewer', r.provider);
      } catch (e) {
        throw new ResumeError('invalid_reviewer', errorMessage(e));
      }
    }
    if (r && (r.provider !== undefined || r.model !== undefined || r.effort !== undefined)) {
      // A new provider must not inherit the old provider's model name (e.g. a Codex model sent to Claude);
      // the same provider keeps model/effort unless given.
      const current = task.reviewerProvider ?? this.lastReviewerProvider(taskId);
      const switched = r.provider !== undefined && r.provider !== current;
      this.deps.tasks.update(taskId, {
        ...(r.provider !== undefined ? { reviewerProvider: r.provider } : {}),
        reviewerModel: switched ? (r.model ?? null) : r.model,
        reviewerEffort: switched ? (r.effort ?? null) : r.effort,
      });
    }
    if (opts.maxIterations !== undefined) this.deps.tasks.update(taskId, { maxIterations: opts.maxIterations });
    this.resumes.set(taskId, opts);
    this.queue.push(taskId);
    this.kick();
    return this.deps.tasks.get(taskId)!;
  }

  approvePlan(taskId: string): void {
    this.decide(taskId, 'plan', { approved: true });
  }

  /** D-04: back to PLANNING with the comment as feedback. */
  rejectPlan(taskId: string, comment: string): void {
    this.decide(taskId, 'plan', { approved: false, comment });
  }

  approvePR(taskId: string): void {
    this.decide(taskId, 'pr', { approved: true });
  }

  /** D-04: task → STOPPED, branch/worktree kept. */
  rejectPR(taskId: string, comment?: string): void {
    this.decide(taskId, 'pr', { approved: false, comment });
  }

  /** The approval the running task is waiting for, if any. */
  pendingApproval(): { taskId: string; kind: ApprovalKind } | undefined {
    return this.pending && { taskId: this.pending.taskId, kind: this.pending.kind };
  }

  runningTaskId(): string | undefined {
    return this.current?.taskId;
  }

  queuedTaskIds(): string[] {
    return [...this.queue];
  }

  /** Resolves when no task is running and the queue is empty (or, after shutdown(), when no task is running). */
  whenIdle(): Promise<void> {
    if (!this.current && (this.queue.length === 0 || this.shuttingDown)) return Promise.resolve();
    return new Promise((res) => this.idleWaiters.push(res));
  }

  /**
   * Server shutdown (D-86): stop starting queued tasks, abort the running task and dispose its gate
   * session (killing gate process trees) WITHOUT recording a terminal state, so `recover()` marks it
   * `interrupted` on the next start (D-07). Resolves once the running task has unwound.
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const cur = this.current;
    if (cur) {
      // D-92: a PR step that has started is not aborted; wait (bounded) for it to finish normally.
      if (cur.ctx?.prStarted && this.running) {
        const running = this.running;
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([running, new Promise<void>((r) => (timer = setTimeout(r, this.config.shutdownPrWaitMs)))]);
        clearTimeout(timer);
        if (this.current !== cur) {
          this.kick();
          return;
        }
      }
      cur.stop.abort(new Error('orchestrator shutdown'));
      if (cur.ctx) await this.disposeGates(cur.ctx);
      await this.running;
    }
    this.kick();
  }

  /** Change the app-wide default `max_iterations` (Settings screen); applies to tasks that start afterwards. */
  setDefaultMaxIterations(n: number): void {
    if (!Number.isInteger(n) || n < 1) throw new Error('maxIterations must be an integer >= 1');
    this.config.maxIterations = n;
  }

  // ---------------------------------------------------------------- queue

  private kick(): void {
    if (this.current) return;
    const taskId = this.shuttingDown ? undefined : this.queue.shift();
    if (!taskId) {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      waiters.forEach((w) => w());
      return;
    }
    const stop = new AbortController();
    this.current = { taskId, stop };
    // Start asynchronously so createTask() returns before any transition happens.
    this.running = Promise.resolve()
      .then(() => this.execute(taskId, stop))
      .catch((e: unknown) => {
        if (!this.shuttingDown) this.forceFail(taskId, e);
      })
      .finally(() => {
        this.current = undefined;
        this.running = undefined;
        this.kick();
      });
  }

  private async execute(taskId: string, stop: AbortController): Promise<void> {
    const task = this.deps.tasks.get(taskId);
    const resume = this.resumes.get(taskId);
    this.resumes.delete(taskId);
    if (!task || (resume ? !canResume(task.state, resume.from) : task.state !== 'CREATED')) return;
    const ctx: RunContext = {
      task,
      state: task.state,
      // D-24: a resumed task keeps counting from its stored iteration.
      iteration: resume ? task.iteration : 0,
      stop,
      usage: { implementer: { inputTokens: 0, outputTokens: 0 }, reviewer: { inputTokens: 0, outputTokens: 0 } },
    };
    if (this.current) this.current.ctx = ctx;
    let end: TaskEnd | undefined;
    try {
      await (resume ? this.resumeTask(ctx, resume) : this.runTask(ctx));
    } catch (e) {
      // D-86: on shutdown leave the task in its current state; recover() marks it interrupted.
      if (this.shuttingDown) return; // `finally` below still releases the gate session
      end =
        e instanceof TaskEnd
          ? e
          : stop.signal.aborted
            ? new TaskEnd('STOPPED', 'user_stop')
            : new TaskEnd('FAILED', 'internal_error', errorMessage(e));
      if (!isTerminalState(ctx.state)) {
        this.transition(ctx, end.state, { reason: end.reason, detail: end.detail });
      }
    } finally {
      if (this.pending?.taskId === taskId) this.pending = undefined;
      // Release gate resources in every terminal state (and on shutdown). The worktree is kept (D-04).
      await this.disposeGates(ctx);
    }
    if (this.shuttingDown && !isTerminalState(ctx.state)) return;
    this.record(
      { type: 'task_finished', taskId, state: ctx.state, reason: end?.reason, detail: end?.detail, iterations: ctx.iteration, usage: ctx.usage },
      'system',
    );
    ctx.finished = true;
  }

  private async disposeGates(ctx: RunContext): Promise<void> {
    if (ctx.gatesDisposed || !ctx.gates) return;
    ctx.gatesDisposed = true;
    try {
      await ctx.gates.dispose?.();
    } catch {
      // best effort
    }
  }

  /** Last resort when execute() itself threw (e.g. the DB write of the terminal state failed): force FAILED. */
  private forceFail(taskId: string, e: unknown): void {
    const detail = `unexpected orchestrator error: ${errorMessage(e)}`;
    try {
      const t = this.deps.tasks.get(taskId);
      if (t && !isTerminalState(t.state)) {
        this.deps.tasks.update(taskId, { state: 'FAILED', endReason: 'internal_error', endDetail: detail });
        this.record({ type: 'task_state', taskId, from: t.state, to: 'FAILED', iteration: t.iteration, reason: 'internal_error', detail }, 'system');
      }
      if (!this.current?.ctx?.finished) {
        const ctx = this.current?.ctx;
        this.record(
          {
            type: 'task_finished',
            taskId,
            state: 'FAILED',
            reason: 'internal_error',
            detail,
            iterations: ctx?.iteration ?? t?.iteration ?? 0,
            usage: ctx?.usage ?? { implementer: { inputTokens: 0, outputTokens: 0 }, reviewer: { inputTokens: 0, outputTokens: 0 } },
          },
          'system',
        );
      }
    } catch {
      // nothing more we can do; the task will be marked interrupted by recover() on next start
    }
  }

  // ---------------------------------------------------------------- the loop

  private async runTask(ctx: RunContext): Promise<void> {
    const { deps, config } = this;
    const { task } = ctx;

    this.transition(ctx, 'PLANNING');
    const project = deps.projects.get(task.projectId);
    if (!project) throw new TaskEnd('FAILED', 'internal_error', `project not found: ${task.projectId}`);
    const signal = ctx.stop.signal;
    // A fork starts from its fork point and keeps the source's PR base branch (B-023, Q13b); the gate baseline below is
    // captured on this worktree, i.e. integrity is measured against the fork point, not the source's base (D-103).
    const source = task.forkedFrom && task.forkPoint ? deps.tasks.get(task.forkedFrom) : undefined;
    const forkBase = source ? { baseRef: task.forkPoint!, ...this.baseBranchOf(source.id) } : {};
    const handle = await this.collab(ctx, 'workspace_error', () => deps.workspace.create({ taskId: task.id, repoPath: project.path, ...forkBase }, { signal }));
    ctx.handle = handle;
    deps.tasks.update(task.id, { branch: handle.branch, worktreePath: handle.cwd, baseRef: handle.baseRef });
    this.record(
      {
        type: 'workspace_created',
        taskId: task.id,
        branch: handle.branch,
        cwd: handle.cwd,
        baseRef: handle.baseRef,
        ...(handle.baseBranch ? { baseBranch: handle.baseBranch } : {}),
      },
      'system',
    );
    this.checkStopped(ctx);

    ctx.skill = await this.resolveSkill(ctx);
    const gates = await this.collab(
      ctx,
      (e) => (e instanceof Error && e.name === 'GatesConfigError' ? 'config_error' : 'internal_error'),
      () => deps.gates.init({ taskId: task.id, workspace: handle, extraGates: ctx.skill?.extraGates ?? [], signal }),
    );
    ctx.gates = gates;
    // Persist the task-start baselines so a later re-init (resume, B-019) compares against them (B-018).
    const baseline = gates.exportBaseline?.();
    if (baseline !== undefined) deps.tasks.setGateBaseline(task.id, baseline);
    const maxIterations = task.maxIterations ?? gates.loop.maxIterations ?? config.maxIterations;
    this.checkStopped(ctx);

    // ---- PLANNING → G_PLAN → [AWAITING_PLAN_APPROVAL]
    let plan = '';
    let feedback: string | undefined;
    for (;;) {
      if (ctx.state !== 'PLANNING') this.transition(ctx, 'PLANNING');
      plan = (await this.runAgent(ctx, 'implementer', 'plan', planPrompt({ task: source ? `${forkNote(source.seq, task.forkPoint!)}\n\n${task.description}` : task.description, skill: ctx.skill, feedback }))).finalText.trim();
      deps.tasks.update(task.id, { plan });
      this.transition(ctx, 'G_PLAN');
      const planResults = await this.runGateStage(ctx, gates, 'plan', { plan });
      if (planResults.some((r) => r.status === 'fail')) {
        throw new TaskEnd('FAILED', 'plan_gate_failed', this.gateFindings(planResults).map((f) => f.message).join('; '));
      }
      if (!task.approvePlan) break;
      this.transition(ctx, 'AWAITING_PLAN_APPROVAL');
      const d = await this.waitForApproval(ctx, 'plan');
      if (d.approved) break;
      feedback = d.comment?.trim() || 'The plan was rejected. Propose a different plan.';
    }

    await this.runLoop(ctx, gates, plan, maxIterations);
  }

  /**
   * Resumed run (B-019): the task was queued by resume() and is still FAILED|STOPPED. Rebuild the run
   * context from the DB, move to `opts.from`, reopen the worktree (HEAD on the task branch, clean tree),
   * re-init the gates with the stored task-start baseline (never re-captured, D-103), then continue the loop.
   */
  private async resumeTask(ctx: RunContext, opts: ResumeOptions): Promise<void> {
    const { deps, config } = this;
    const stored = ctx.task;
    const signal = ctx.stop.signal;
    // Reviewer left to the default in an earlier run: keep the vendor that actually ran (from the audit),
    // so a Settings/env change in between does not switch it (B-006 note). In memory only, not stored.
    if (!stored.reviewerProvider && deps.resolveProvider) {
      const used = this.lastReviewerProvider(stored.id);
      if (used) ctx.task = { ...stored, reviewerProvider: used };
    }
    this.record(
      {
        type: 'task_resumed',
        taskId: stored.id,
        from: stored.state,
        to: opts.from,
        by: 'user',
        iteration: ctx.iteration,
        previousEnd: { reason: stored.endReason, detail: stored.endDetail },
        ...(opts.reviewer ? { reviewer: opts.reviewer } : {}),
        ...(opts.note ? { note: opts.note } : {}),
        ...(opts.maxIterations !== undefined ? { maxIterations: opts.maxIterations } : {}),
      },
      'user',
    );
    this.resumeTransition(ctx, opts.from);

    const stub = this.storedHandle(stored);
    if (!stub) throw new TaskEnd('FAILED', 'workspace_error', 'the task has no stored project, worktree, branch or base ref');
    const ws = deps.workspace;
    ctx.handle = await this.collab(ctx, 'workspace_error', async () => {
      if (ws.open) return ws.open(stub, { signal });
      if (!existsSync(stub.cwd)) throw new Error(`worktree is gone: ${stub.cwd}`);
      return stub;
    });
    await this.restoreWorktree(ctx, 'resume');
    this.checkStopped(ctx);
    // Re-checked here: the branch may have changed while the resume was queued.
    if (opts.from === 'REVIEWING') {
      const handle = ctx.handle;
      const target = await this.collab(ctx, 'workspace_error', () => this.reviewTargetBlocker(stored.id, handle, signal));
      if (target) throw new TaskEnd('FAILED', 'workspace_error', `cannot resume into REVIEWING: ${target === 'head_changed' ? 'HEAD is not the last gated commit' : 'the task branch has no changes'}`);
    }

    // The skill actually used by the first run (D-39); the Decider is not asked again.
    if (stored.resolvedSkill) {
      ctx.skill = await this.collab(ctx, 'config_error', () => deps.skills.get(stored.resolvedSkill!));
      if (!ctx.skill) throw new TaskEnd('FAILED', 'config_error', `unknown skill: ${stored.resolvedSkill}`);
    }
    const baseline = deps.tasks.getGateBaseline(stored.id);
    if (baseline === null) throw new TaskEnd('FAILED', 'internal_error', 'no stored gate baseline (D-103)');
    const handle = ctx.handle;
    const gates = await this.collab(
      ctx,
      (e) => (e instanceof Error && e.name === 'GatesConfigError' ? 'config_error' : 'internal_error'),
      () => deps.gates.init({ taskId: stored.id, workspace: handle, extraGates: ctx.skill?.extraGates ?? [], signal, baseline }),
    );
    ctx.gates = gates;
    // maxIterations was stored by resume() when given (the `stored` snapshot may predate that update).
    let maxIterations = deps.tasks.get(stored.id)?.maxIterations ?? gates.loop.maxIterations ?? config.maxIterations;
    // An exhausted cap would end the very next round: resuming into IMPLEMENTING grants one more round.
    if (opts.from === 'IMPLEMENTING') maxIterations = Math.max(maxIterations, ctx.iteration + 1);
    this.checkStopped(ctx);
    await this.runLoop(ctx, gates, stored.plan ?? '', maxIterations, opts.from, opts.note);
  }

  /**
   * IMPLEMENTING → G1 → G2 → [VERIFYING_FINDINGS] → REVIEWING → G3 → G4, then the PR.
   * `resumeAt: 'REVIEWING'` (B-019): the first round skips implementing and G1/G2 and starts at the review.
   */
  private async runLoop(ctx: RunContext, gates: GateSession, plan: string, maxIterations: number, resumeAt?: ResumeState, note?: string): Promise<void> {
    const { deps } = this;
    const { task } = ctx;
    const handle = ctx.handle!;
    const signal = ctx.stop.signal;
    let findings: Finding[] = [];
    let previousFailKey: string | undefined;
    let openReviewFindings: Finding[] = [];
    let reviewOnly = resumeAt === 'REVIEWING';
    // Resume into IMPLEMENTING (B-020): the state is already IMPLEMENTING (resumeTransition), so the first
    // round must not record a second IMPLEMENTING move. The findings of the last failed round come back from
    // the audit. previousFailKey stays unset on purpose: the first round after a resume is never compared
    // with the round before it (the user changed something: guidance, model, cap), so a task that ended
    // `stuck` gets a real attempt; D-09 applies again from the second round on.
    let enteredImplementing = resumeAt === 'IMPLEMENTING';
    if (enteredImplementing) {
      const last = lastRoundFindings(deps.audit.list({ taskId: task.id }), ctx.iteration);
      findings = last.findings;
      openReviewFindings = last.open;
    }
    for (;;) {
      if (!reviewOnly) {
        ctx.iteration++;
        if (!enteredImplementing) this.transition(ctx, 'IMPLEMENTING');
        enteredImplementing = false;
        const guidance = note;
        note = undefined; // first round after the resume only
        await this.runAgent(
          ctx,
          'implementer',
          'implement',
          implementPrompt({ task: task.description, plan, iteration: ctx.iteration, skill: ctx.skill, findings, note: guidance }),
        );
        const { sha } = await this.collab(ctx, 'workspace_error', () =>
          deps.workspace.commit(handle, `aidev(${task.id}): iteration ${ctx.iteration}`, { signal }),
        );
        this.record({ type: 'commit', taskId: task.id, iteration: ctx.iteration, sha }, 'system');
      }

      const outcome = await this.checkIteration(ctx, gates, plan, openReviewFindings, reviewOnly);
      reviewOnly = false;
      if (outcome.passed) break;
      openReviewFindings = outcome.openReviewFindings;

      // D-09: same normalized finding set as the previous failed round → stuck.
      const key = findingSetKey(outcome.findings);
      if (previousFailKey !== undefined && key === previousFailKey) {
        throw new TaskEnd('FAILED', 'stuck', `same findings in iterations ${ctx.iteration - 1} and ${ctx.iteration}`);
      }
      if (ctx.iteration >= maxIterations) {
        throw new TaskEnd('FAILED', 'max_iterations', `max_iterations=${maxIterations} reached`);
      }
      previousFailKey = key;
      findings = outcome.findings;
    }

    // ---- [AWAITING_PR_APPROVAL] → PR_CREATED
    if (task.approvePR) {
      this.transition(ctx, 'AWAITING_PR_APPROVAL');
      const d = await this.waitForApproval(ctx, 'pr');
      if (!d.approved) throw new TaskEnd('STOPPED', 'pr_rejected', d.comment);
    }
    await this.restoreWorktree(ctx, 'pr');
    // Last chance for stop(); once PR creation starts, stop() returns false (D-41).
    this.checkStopped(ctx);
    ctx.prStarted = true;
    const pr = await this.collab(ctx, 'pr_error', () =>
      deps.workspace.createPullRequest(
        handle,
        {
          title: `aidev: ${task.description.split('\n')[0]!.slice(0, 72)}`,
          body: `${task.description}\n\n## Plan\n${plan}\n\n_Generated by aidev in ${ctx.iteration} iteration(s)._`,
        },
        { signal },
      ),
    );
    deps.tasks.update(task.id, { prUrl: pr.url, prKind: pr.kind });
    this.record({ type: 'pr_created', taskId: task.id, pr }, 'system');
    this.transition(ctx, 'PR_CREATED');
  }

  /** Gates + review for one iteration. Returns the findings to send back to the implementer on failure. */
  private async checkIteration(
    ctx: RunContext,
    gates: GateSession,
    plan: string,
    openReviewFindings: Finding[],
    /** Resume at REVIEWING (B-019): G1/G2 already passed on this commit and the state is already REVIEWING. */
    reviewOnly = false,
  ): Promise<{ passed: true } | { passed: false; findings: Finding[]; openReviewFindings: Finding[] }> {
    const { deps } = this;
    const handle = ctx.handle!;
    const fail = (findings: Finding[], open: Finding[] = openReviewFindings) => ({ passed: false as const, findings, openReviewFindings: open });

    // The committed diff (baseRef..HEAD) is fixed for the rest of the round: gate artifacts are
    // restored away and never committed (D-85), the reviewer is read-only.
    const diff: DiffResult = await this.collab(ctx, 'workspace_error', () => deps.workspace.diff(handle, { signal: ctx.stop.signal }));
    const capped = truncateText(diff.patch, this.config.maxPatchChars);
    const cappedPatch = capped.text;
    this.record(
      { type: 'diff', taskId: ctx.task.id, iteration: ctx.iteration, diff: { ...diff, patch: capped.text }, truncated: capped.truncated },
      'system',
    );
    const getDiff = async () => diff;
    // D-84: nothing changed at all → a failed round (normal iteration/stuck rules); never review or PR an empty diff.
    if (diff.files.length === 0 && diff.patch.trim() === '') {
      // Resumed at REVIEWING (state REVIEWING → IMPLEMENTING is not a valid move): end cleanly instead.
      if (reviewOnly) throw new TaskEnd('FAILED', 'workspace_error', 'cannot resume into REVIEWING: the task branch has no changes');
      return fail([{ file: '', line: 0, severity: 'major', message: 'no changes were made', source: 'aidev' }]);
    }

    // D-91: quick gates may build artifacts that full gates need, so restore once after the round's
    // gate sequence (after G1 if it failed, else after G2) — before any agent turn, review or PR.
    for (const stage of reviewOnly ? [] : (['g1', 'g2'] as const)) {
      this.transition(ctx, stage === 'g1' ? 'G1' : 'G2');
      const results = await this.runGateStage(ctx, gates, stage, { plan, diff });
      const failed = results.some((r) => r.status === 'fail');
      if (failed || stage === 'g2') await this.restoreWorktree(ctx, stage);
      if (failed) return fail(this.gateFindings(results));
    }

    // SPEC §6.2: before calling GPT again, check that previous review findings were addressed.
    if (openReviewFindings.length > 0) {
      this.transition(ctx, 'VERIFYING_FINDINGS');
      await getDiff();
      const unresolved: Finding[] = [];
      for (const finding of openReviewFindings) {
        const resolution = await this.checkFinding(ctx, finding, cappedPatch);
        this.record(
          { type: 'finding_check', taskId: ctx.task.id, iteration: ctx.iteration, finding, resolution },
          resolution.source === 'jev' ? 'jev' : 'system',
        );
        if (!resolution.resolved) unresolved.push(finding);
      }
      this.checkStopped(ctx);
      // D-05: returning to the implementer still counts as an iteration.
      if (unresolved.length > 0) return fail(unresolved, unresolved);
    }

    if (ctx.state !== 'REVIEWING') this.transition(ctx, 'REVIEWING');
    await getDiff();
    const review = await this.runReview(ctx, plan, cappedPatch);
    // D-36: a "fail" verdict without findings must not slip through the threshold-based G3.
    if (review.verdict === 'fail' && review.findings.length === 0) {
      review.findings.push({ id: 'F0', file: '', line: 0, severity: 'major', message: 'reviewer verdict fail without findings', source: 'review' });
    }
    this.transition(ctx, 'G3');
    const g3 = await this.runGateStage(ctx, gates, 'g3', { review, plan });
    if (g3.some((r) => r.status === 'fail')) {
      const reviewFindings = review.findings.length > 0 ? review.findings : this.gateFindings(g3);
      return fail(reviewFindings, review.findings);
    }

    this.transition(ctx, 'G4');
    const g4 = await this.runGateStage(ctx, gates, 'g4', { diff: await getDiff(), plan });
    if (g4.some((r) => r.status === 'fail')) return fail(this.gateFindings(g4), []);
    return { passed: true };
  }

  /** REVIEWING: ask the reviewer; on unparsable JSON retry once, then FAILED (SPEC §4). */
  private async runReview(ctx: RunContext, plan: string, patch: string): Promise<ReviewResult> {
    const first = await this.runAgent(
      ctx,
      'reviewer',
      'review',
      reviewPrompt({ task: ctx.task.description, plan, iteration: ctx.iteration, diff: patch, skill: ctx.skill }),
    );
    let parsed = parseReview(first.finalText);
    this.recordReview(ctx, 1, parsed);
    if (parsed.ok) return parsed.review;

    const second = await this.runAgent(ctx, 'reviewer', 'review', reviewRetryPrompt({ iteration: ctx.iteration, error: parsed.error }), first.sessionId);
    parsed = parseReview(second.finalText);
    this.recordReview(ctx, 2, parsed);
    if (parsed.ok) return parsed.review;
    throw new TaskEnd('FAILED', 'review_parse_error', parsed.error);
  }

  private recordReview(ctx: RunContext, attempt: number, parsed: ReturnType<typeof parseReview>): void {
    this.record(
      {
        type: 'review',
        taskId: ctx.task.id,
        iteration: ctx.iteration,
        attempt,
        role: 'reviewer',
        providerId: this.providerFor(ctx, 'reviewer').id,
        ...(parsed.ok ? { review: parsed.review } : { parseError: parsed.error }),
      },
      agentActor('reviewer', this.providerFor(ctx, 'reviewer')),
    );
  }

  /**
   * The provider of `role` for this run (B-006). The implementer must be Claude (Q15); a resolver
   * error (unknown provider) ends the task FAILED `agent_error` before any prompt is recorded.
   */
  private providerFor(ctx: RunContext, role: AgentRole): AgentProvider {
    const cached = ctx.providers?.[role];
    if (cached) return cached;
    const chosen = (role === 'implementer' ? ctx.task.implementerProvider : ctx.task.reviewerProvider) ?? undefined;
    if (role === 'implementer') {
      const err = implementerProviderError(chosen);
      if (err) throw new TaskEnd('FAILED', 'agent_error', err);
    }
    let provider: AgentProvider;
    if (this.deps.resolveProvider) {
      try {
        provider = this.deps.resolveProvider(role, chosen);
      } catch (e) {
        throw new TaskEnd('FAILED', 'agent_error', errorMessage(e));
      }
    } else {
      provider = role === 'implementer' ? this.deps.implementer : this.deps.reviewer;
    }
    ctx.providers = { ...ctx.providers, [role]: provider };
    return provider;
  }

  private async resolveSkill(ctx: RunContext): Promise<Skill | undefined> {
    const { deps } = this;
    const { task } = ctx;
    let skill: Skill | undefined;
    let choice: SkillChoice | undefined;
    if (task.skill) {
      skill = await this.collab(ctx, 'config_error', () => deps.skills.get(task.skill!));
      if (!skill) throw new TaskEnd('FAILED', 'config_error', `unknown skill: ${task.skill}`);
    } else {
      const all = await this.collab(ctx, 'config_error', () => deps.skills.list());
      if (all.length > 0) {
        try {
          choice = await deps.decider.chooseSkill({
            taskDescription: task.description,
            options: all.map((s) => ({ name: s.name, description: s.description })),
            signal: ctx.stop.signal,
          });
        } catch (e) {
          // D-38: a Decider failure never fails the task; fall back to the first skill.
          choice = { skill: all[0]!.name, source: 'fallback' };
          this.record({ type: 'decider_error', taskId: task.id, call: 'chooseSkill', error: errorMessage(e), fallback: choice }, 'system');
          this.checkStopped(ctx);
        }
        // An invalid answer falls back to the first skill (safe default).
        skill = all.find((s) => s.name === choice!.skill) ?? all[0];
      }
    }
    // `task.skill` keeps the request (NULL = Auto); the skill actually used goes to resolved_skill (D-39).
    deps.tasks.update(task.id, { resolvedSkill: skill?.name ?? null });
    this.record(
      { type: 'skill_selected', taskId: task.id, skill: skill?.name ?? null, auto: !task.skill, choice },
      choice?.source === 'jev' ? 'jev' : 'system',
    );
    return skill;
  }

  /** Decider check for one finding; on a Decider error, record it and treat the finding as resolved (D-05, D-38). */
  private async checkFinding(ctx: RunContext, finding: Finding, patch: string): Promise<FindingResolution> {
    try {
      return await this.deps.decider.isFindingResolved({
        taskDescription: ctx.task.description,
        finding,
        diff: patch,
        signal: ctx.stop.signal,
      });
    } catch (e) {
      const fallback: FindingResolution = { resolved: true, source: 'fallback' };
      this.record({ type: 'decider_error', taskId: ctx.task.id, call: 'isFindingResolved', error: errorMessage(e), fallback }, 'system');
      this.checkStopped(ctx);
      return fallback;
    }
  }

  // ---------------------------------------------------------------- steps

  /** Run a gate stage; re-run up to `gateEnvRetries` times while any gate reports env_error (D-03). */
  private async runGateStage(
    ctx: RunContext,
    gates: GateSession,
    stage: GateStage,
    extra: Pick<GateStageInput, 'plan' | 'review' | 'diff'>,
  ): Promise<GateResult[]> {
    for (let attempt = 1; ; attempt++) {
      const results = await gates.run(stage, {
        ...extra,
        taskId: ctx.task.id,
        description: ctx.task.description,
        iteration: ctx.iteration,
        workspace: ctx.handle!,
        signal: ctx.stop.signal,
      });
      this.record({ type: 'gate_results', taskId: ctx.task.id, stage, iteration: ctx.iteration, attempt, results }, 'gate');
      this.checkStopped(ctx);
      const envErrors = results.filter((r) => r.status === 'env_error');
      if (envErrors.length === 0) return results;
      if (attempt > this.config.gateEnvRetries) {
        throw new TaskEnd('FAILED', 'gate_env_error', envErrors.map((r) => `${r.gate}: ${r.summary}`).join('; '));
      }
    }
  }

  /** Run a collaborator call; map a thrown error to FAILED `reason` (or STOPPED if the task was stopped). */
  private async collab<T>(ctx: RunContext, reason: EndReason | ((e: unknown) => EndReason), fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof TaskEnd) throw e;
      if (ctx.stop.signal.aborted && !ctx.prStarted) throw new TaskEnd('STOPPED', 'user_stop');
      throw new TaskEnd('FAILED', typeof reason === 'function' ? reason(e) : reason, errorMessage(e));
    }
  }

  /** Workspace.restore (optional in the contract); records what was discarded when non-empty. */
  private async restoreWorktree(ctx: RunContext, stage: 'g1' | 'g2' | 'pr' | 'resume'): Promise<void> {
    const ws = this.deps.workspace;
    if (!ws.restore || !ctx.handle) return;
    const handle = ctx.handle;
    const { discarded } = await this.collab(ctx, 'workspace_error', () => ws.restore!(handle, { signal: ctx.stop.signal }));
    if (discarded.length > 0) {
      this.record({ type: 'workspace_restored', taskId: ctx.task.id, iteration: ctx.iteration, stage, discarded }, 'system');
    }
  }

  private gateFindings(results: GateResult[]): Finding[] {
    return gateFindings(results);
  }

  /** One agent turn with stop + timeout (D-18). Records the prompt and every event. */
  private async runAgent(
    ctx: RunContext,
    role: AgentRole,
    phase: AgentPhase,
    prompt: string,
    sessionId?: string,
  ): Promise<{ finalText: string; sessionId: string }> {
    const provider = this.providerFor(ctx, role);
    const actor = agentActor(role, provider);
    const base = { taskId: ctx.task.id, role, providerId: provider.id, phase, iteration: ctx.iteration };
    // Per-task model/effort of this role (B-005); null → not passed, provider keeps its own default.
    const model = (role === 'implementer' ? ctx.task.implementerModel : ctx.task.reviewerModel) ?? undefined;
    const effort = (role === 'implementer' ? ctx.task.implementerEffort : ctx.task.reviewerEffort) ?? undefined;
    this.record({ type: 'agent_prompt', ...base, prompt, ...(model ? { model } : {}) }, actor);

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error('agent timeout')), this.config.agentTimeoutMs);
    const { signal, dispose } = anySignal([ctx.stop.signal, timeout.signal]);
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    aborted.catch(() => undefined);

    let iterator: AsyncIterator<AgentEvent> | undefined;
    let done: Extract<AgentEvent, { type: 'done' }> | undefined;
    try {
      // Inside try: a synchronous throw from run() must still clear the timer and listeners.
      iterator = provider
        .run({ cwd: ctx.handle!.cwd, prompt, sessionId: sessionId ?? (role === 'implementer' ? ctx.implementerSession : undefined), signal, model, effort })
        [Symbol.asyncIterator]();
      while (!done) {
        const r = await Promise.race([iterator.next(), aborted]);
        if (r.done) break;
        const event = r.value;
        if (signal.aborted) break;
        this.record({ type: 'agent_event', ...base, event }, actor);
        // SPEC §9: blocked tool calls get their own filterable audit type (D-56, D-69).
        if (isBlockedToolCall(event)) this.record({ type: 'tool_blocked', ...base, name: event.name, blocked: event.input }, actor);
        if (event.type === 'usage') {
          ctx.usage[role].inputTokens += event.inputTokens;
          ctx.usage[role].outputTokens += event.outputTokens;
        } else if (event.type === 'error') {
          throw new TaskEnd('FAILED', event.message.startsWith(MODEL_PREFIX) ? 'model_unavailable' : 'agent_error', event.message);
        } else if (event.type === 'done') {
          done = event;
        }
      }
      if (signal.aborted) throw signal.reason;
    } catch (e) {
      if (signal.aborted) {
        if (ctx.stop.signal.aborted) throw new TaskEnd('STOPPED', 'user_stop');
        throw new TaskEnd('FAILED', 'agent_timeout', `agent turn exceeded ${this.config.agentTimeoutMs} ms`);
      }
      if (e instanceof TaskEnd) throw e;
      throw new TaskEnd('FAILED', 'agent_error', errorMessage(e));
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
      dispose();
      try {
        void iterator?.return?.()?.catch(() => undefined);
      } catch {
        // generator already finished or running; nothing to clean up
      }
    }
    if (!done) throw new TaskEnd('FAILED', 'agent_error', 'agent finished without a done event');
    if (role === 'implementer' && ctx.implementerSession !== done.sessionId) {
      ctx.implementerSession = done.sessionId;
      this.deps.tasks.update(ctx.task.id, { implementerSessionId: done.sessionId });
    }
    return { finalText: done.finalText, sessionId: done.sessionId };
  }

  private waitForApproval(ctx: RunContext, kind: ApprovalKind): Promise<ApprovalDecision> {
    this.record({ type: 'awaiting_approval', taskId: ctx.task.id, kind }, 'system');
    const signal = ctx.stop.signal;
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new TaskEnd('STOPPED', 'user_stop'));
      const onAbort = () => {
        this.pending = undefined;
        reject(new TaskEnd('STOPPED', 'user_stop'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending = {
        taskId: ctx.task.id,
        kind,
        resolve: (d) => {
          signal.removeEventListener('abort', onAbort);
          this.pending = undefined;
          resolve(d);
        },
      };
    });
  }

  private decide(taskId: string, kind: ApprovalKind, decision: ApprovalDecision): void {
    const p = this.pending;
    if (!p || p.taskId !== taskId || p.kind !== kind) {
      throw new Error(`task ${taskId} is not waiting for ${kind} approval`);
    }
    this.record({ type: 'approval', taskId, kind, approved: decision.approved, comment: decision.comment }, 'user');
    p.resolve(decision);
  }

  // ---------------------------------------------------------------- state + audit

  private checkStopped(ctx: RunContext): void {
    if (ctx.stop.signal.aborted) throw new TaskEnd('STOPPED', 'user_stop');
  }

  private transition(ctx: RunContext, to: TaskState, end?: { reason: EndReason; detail?: string }): void {
    if (!isTerminalState(to)) this.checkStopped(ctx);
    assertTransition(ctx.state, to);
    const from = ctx.state;
    ctx.state = to;
    this.deps.tasks.update(ctx.task.id, {
      state: to,
      iteration: ctx.iteration,
      endReason: end?.reason,
      endDetail: end?.detail,
    });
    this.record({ type: 'task_state', taskId: ctx.task.id, from, to, iteration: ctx.iteration, reason: end?.reason, detail: end?.detail }, 'system');
  }

  /** FAILED|STOPPED → IMPLEMENTING|REVIEWING (canResume, D-103); clears the previous end reason. */
  private resumeTransition(ctx: RunContext, to: ResumeState): void {
    if (!canResume(ctx.state, to)) throw new Error(`invalid resume ${ctx.state} → ${to}`);
    const from = ctx.state;
    ctx.state = to;
    this.deps.tasks.update(ctx.task.id, { state: to, iteration: ctx.iteration, endReason: null, endDetail: null });
    this.record({ type: 'task_state', taskId: ctx.task.id, from, to, iteration: ctx.iteration }, 'system');
  }

  /** End a task that is not being run by this orchestrator (queued, or interrupted by a restart). */
  private endStored(task: Task, to: 'FAILED' | 'STOPPED', reason: EndReason, detail?: string): void {
    assertTransition(task.state, to);
    this.deps.tasks.update(task.id, { state: to, endReason: reason, endDetail: detail });
    this.record({ type: 'task_state', taskId: task.id, from: task.state, to, iteration: task.iteration, reason, detail }, 'system');
    this.record(
      {
        type: 'task_finished',
        taskId: task.id,
        state: to,
        reason,
        detail,
        iterations: task.iteration,
        usage: { implementer: { inputTokens: 0, outputTokens: 0 }, reviewer: { inputTokens: 0, outputTokens: 0 } },
      },
      'system',
    );
  }

  private record(body: OrchestratorEventBody, actor: Actor): void {
    const { type, taskId, ...payload } = body;
    const stored = this.deps.audit.append({ taskId, actor, type, payload });
    const event: OrchestratorEvent = { ...body, auditId: stored.id, ts: stored.ts };
    for (const l of this.listeners) {
      try {
        l(event);
      } catch {
        // a faulty listener must not break the run
      }
    }
  }
}

/** `{[role]: {provider, model, effort}}` when any field is set, else `{}` (keeps old task_created payloads unchanged). */
function agentChoice(
  role: 'implementer' | 'reviewer',
  provider: string | null,
  model: string | null,
  effort: string | null,
): Partial<Record<'implementer' | 'reviewer', { provider: string | null; model: string | null; effort: string | null }>> {
  return provider || model || effort ? { [role]: { provider, model, effort } } : {};
}

/** Plan-prompt preamble of a forked task (B-023). */
function forkNote(seq: number, sha: string): string {
  return `Note: this task was forked from #${seq} at ${sha.slice(0, 12)}. The worktree already contains the changes committed up to that point; build on them and plan only the remaining work.`;
}
