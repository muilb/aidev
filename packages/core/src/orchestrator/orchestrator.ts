import { existsSync } from 'node:fs';
import type { CrossEventStore, NewTaskInput, Task } from '../db/stores.js';
import { OverlapDetector } from './crossSession.js';
import { redactSecrets } from '../providers/errors.js';
import type { Actor, EndReason, TaskState } from '../types.js';
import { isTerminalState } from '../types.js';
import type { OrchestratorEvent, OrchestratorEventBody, OrchestratorListener, SlotsListener, SlotsView } from './events.js';
import { KeyedSemaphores } from './semaphore.js';
import { DEFAULT_MAX_PATCH_CHARS } from './prompts.js';
import { assertTransition, resumeBlocker, type RecordedGateStage, type ResumeBlocker, type ResumeState } from './stateMachine.js';
import {
  TaskRunner,
  errorMessage,
  lastReviewerProvider,
  reviewTargetBlocker,
  storedHandle,
  taskResumeFlowShape,
  type ApprovalDecision,
  type ApprovalKind,
  type ResumeOptions,
  type TaskRunnerDeps,
  type TaskRunnerHost,
} from './taskRunner.js';

// Declared in taskRunner.ts since B-024; still part of this module's public API.
export { agentActor } from './taskRunner.js';
export type { ApprovalDecision, ApprovalKind, ResumeOptions } from './taskRunner.js';

/** Collaborators, all behind interfaces so real implementations can be swapped in (M2–M6); see TaskRunnerDeps. */
export interface OrchestratorDeps extends TaskRunnerDeps {
  /** `cross_events` (B-057). Absent → no cross-session detection (overlap). */
  crossEvents?: CrossEventStore;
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
  /**
   * How many tasks run at the same time (B-025). Default 1 (one task at a time, as D-06); the server
   * passes its `maxParallel` setting (default 2, B-026).
   */
  maxParallel?: number;
  /** How many tasks of one project run at the same time (B-026). Default 1. */
  maxPerProject?: number;
  /**
   * Agent turns running at the same time per `provider.id` (B-026), e.g. `{claude: 1}`. A provider
   * without an entry is unlimited. Waiting for a slot does not count toward `agentTimeoutMs` (D-18).
   */
  providerConcurrency?: Record<string, number>;
}

/** The limits Orchestrator.setLimits can change at runtime (B-026). */
export type SchedulerLimits = Pick<OrchestratorConfig, 'maxParallel' | 'maxPerProject' | 'providerConcurrency'>;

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

/**
 * Runs tasks through the SPEC §4 state machine: up to `maxParallel` at a time (B-025; default 1 = D-06)
 * and up to `maxPerProject` per project (B-026). A free slot goes to the first queued task whose project
 * is below its limit, so a task can start before older tasks of a busy project (not strict FIFO). Each run is a TaskRunner; every step is written to the audit log and emitted to
 * subscribers (one synchronous `record`, so the audit hash chain stays linear while runs interleave).
 */
export class Orchestrator {
  private readonly listeners = new Set<OrchestratorListener>();
  private readonly queue: string[] = [];
  /** The runs in progress, by task id (B-025; at most `maxParallel`). */
  private readonly runners = new Map<string, TaskRunner>();
  /** The promise of each run in `runners` (settles after the runner left the map). */
  private readonly runs = new Map<string, Promise<void>>();
  /** Project of each run in `runners` (maxPerProject, B-026). */
  private readonly runProjects = new Map<string, string>();
  /** Agent-turn slots per provider id (B-026). */
  private readonly agentSlots: KeyedSemaphores;
  private readonly slotListeners = new Set<SlotsListener>();
  private lastSlots?: SlotsView;
  /** Queued resumes (B-019): the task stays FAILED/STOPPED in the DB until its run starts. */
  private readonly resumes = new Map<string, ResumeOptions>();
  /** Tasks whose resume() is checking the worktree (async), not yet queued. */
  private readonly resuming = new Set<string>();
  private idleWaiters: (() => void)[] = [];
  private readonly config: Required<OrchestratorConfig>;
  /** Set by shutdown(): no new task starts and the running ones end without a terminal state (D-86). */
  private shuttingDown = false;
  /** What every TaskRunner gets from this orchestrator. */
  private readonly host: TaskRunnerHost;
  /** B-057: fed every recorded event; absent without `deps.crossEvents`. */
  private readonly overlaps?: OverlapDetector;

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
      maxParallel: positiveInt(config.maxParallel ?? 1, 'maxParallel'),
      maxPerProject: positiveInt(config.maxPerProject ?? 1, 'maxPerProject'),
      providerConcurrency: providerLimits(config.providerConcurrency ?? {}),
    };
    this.agentSlots = new KeyedSemaphores(this.config.providerConcurrency);
    this.host = {
      deps: this.deps,
      config: this.config,
      record: (body, actor) => this.record(body, actor),
      isShuttingDown: () => this.shuttingDown,
      acquireAgentSlot: (providerId, signal) => this.agentSlots.acquire(providerId, signal),
    };
    if (deps.crossEvents) {
      this.overlaps = new OverlapDetector({
        tasks: deps.tasks,
        audit: deps.audit,
        crossEvents: deps.crossEvents,
        // Running or waiting for an approval: both hold a runner (D-124).
        activeTaskIds: () => this.runningTaskIds(),
        record: (body, actor) => this.record(body, actor),
      });
    }
  }

  // ---------------------------------------------------------------- public API

  subscribe(listener: OrchestratorListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Listen to scheduler occupancy changes (B-026); separate from `subscribe`, nothing is audited. */
  subscribeSlots(listener: SlotsListener): () => void {
    this.slotListeners.add(listener);
    return () => this.slotListeners.delete(listener);
  }

  /** Running tasks, the parallel limit, queued tasks (B-026; GET /api/slots). */
  slots(): SlotsView {
    return { running: this.runners.size, max: this.config.maxParallel, queued: this.queue.length };
  }

  /**
   * Change the scheduler limits at runtime (Settings, B-026). Raising a limit starts queued tasks now;
   * lowering one never stops a run (or an agent turn) in progress, it only holds back new ones.
   */
  setLimits(limits: SchedulerLimits): void {
    if (limits.maxParallel !== undefined) this.config.maxParallel = positiveInt(limits.maxParallel, 'maxParallel');
    if (limits.maxPerProject !== undefined) this.config.maxPerProject = positiveInt(limits.maxPerProject, 'maxPerProject');
    if (limits.providerConcurrency !== undefined) {
      this.config.providerConcurrency = providerLimits(limits.providerConcurrency);
      this.agentSlots.setLimits(this.config.providerConcurrency);
    }
    this.kick();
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
      flow: src.flow,
      flowDef: src.flowDef,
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
      if (this.runners.has(t.id) || this.queue.includes(t.id)) continue;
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
    const runner = this.runners.get(taskId);
    if (runner) {
      if (runner.prStarted) return false;
      runner.abort(new Error('stopped by user'));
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
    if (!task || this.runners.has(taskId) || this.queue.includes(taskId) || this.resuming.has(taskId)) return 'not_resumable_state';
    const history = this.deps.audit.list({ taskId });
    const stages: RecordedGateStage[] = history.filter((e) => e.type === 'gate_results').map((e) => e.payload as RecordedGateStage);
    // The state the task was in when it last ended (the `from` of its last move into a terminal state).
    const lastActiveState = history
      .filter((e) => e.type === 'task_state' && isTerminalState((e.payload as { to: TaskState }).to))
      .map((e) => (e.payload as { from: TaskState }).from)
      .at(-1);
    // B-052: a flow other than `standard` is judged by its own gate steps.
    const blocker = resumeBlocker({ ...task, gateBaseline: this.deps.tasks.getGateBaseline(taskId), lastActiveState }, stages, to, taskResumeFlowShape(this.deps, task));
    if (blocker) return blocker;
    return existsSync(task.worktreePath!) ? null : 'no_worktree';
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
      const handle = storedHandle(this.deps, task);
      if (!handle) throw new ResumeError('no_worktree', `task ${taskId} has no stored worktree, branch or base ref`);
      if (opts.from === 'REVIEWING') {
        let target: 'head_changed' | 'empty_diff' | null;
        try {
          target = await reviewTargetBlocker(this.deps, taskId, handle);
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
      const current = task.reviewerProvider ?? lastReviewerProvider(this.deps, taskId);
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

  /** The first approval a running task is waiting for, if any (see pendingApprovals for all of them). */
  pendingApproval(): { taskId: string; kind: ApprovalKind } | undefined {
    return this.pendingApprovals()[0];
  }

  /** Every approval the running tasks are waiting for, in start order (B-025). */
  pendingApprovals(): { taskId: string; kind: ApprovalKind }[] {
    return [...this.runners.values()].map((r) => r.pendingApproval()).filter((p): p is { taskId: string; kind: ApprovalKind } => !!p);
  }

  /** The first running task (in start order), if any. */
  runningTaskId(): string | undefined {
    return this.runningTaskIds()[0];
  }

  /** The tasks running right now, in start order (B-025). */
  runningTaskIds(): string[] {
    return [...this.runners.keys()];
  }

  queuedTaskIds(): string[] {
    return [...this.queue];
  }

  /** Resolves when no task is running and the queue is empty (or, after shutdown(), when no task is running). */
  whenIdle(): Promise<void> {
    if (this.runners.size === 0 && (this.queue.length === 0 || this.shuttingDown)) return Promise.resolve();
    return new Promise((res) => this.idleWaiters.push(res));
  }

  /**
   * Server shutdown (D-86): stop starting queued tasks, abort every running task and dispose its gate
   * session (killing gate process trees) WITHOUT recording a terminal state, so `recover()` marks it
   * `interrupted` on the next start (D-07). Runs are shut down concurrently; resolves once all have unwound.
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await Promise.all([...this.runners.values()].map((r) => this.shutdownRunner(r)));
    this.kick();
  }

  private async shutdownRunner(runner: TaskRunner): Promise<void> {
    const run = this.runs.get(runner.taskId);
    // D-92: a PR step that has started is not aborted; wait (bounded) for it to finish normally.
    if (runner.prStarted && run) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([run, new Promise<void>((r) => (timer = setTimeout(r, this.config.shutdownPrWaitMs)))]);
      clearTimeout(timer);
      if (this.runners.get(runner.taskId) !== runner) return;
    }
    runner.abort(new Error('orchestrator shutdown'));
    if (runner.started) await runner.disposeGates();
    await run;
  }

  /** Change the app-wide default `max_iterations` (Settings screen); applies to tasks that start afterwards. */
  setDefaultMaxIterations(n: number): void {
    if (!Number.isInteger(n) || n < 1) throw new Error('maxIterations must be an integer >= 1');
    this.config.maxIterations = n;
  }

  // ---------------------------------------------------------------- queue

  /**
   * Start queued tasks while a slot is free (B-025): each time the first queued task whose project runs
   * fewer than `maxPerProject` tasks (B-026). Wakes whenIdle() waiters once nothing runs; emits slots_changed.
   */
  private kick(): void {
    while (!this.shuttingDown && this.runners.size < this.config.maxParallel) {
      const i = this.queue.findIndex((id) => {
        const projectId = this.deps.tasks.get(id)?.projectId;
        return projectId === undefined || this.projectRunning(projectId) < this.config.maxPerProject;
      });
      if (i < 0) break;
      const [taskId] = this.queue.splice(i, 1);
      this.start(taskId!);
    }
    this.emitSlots();
    if (this.runners.size === 0 && (this.queue.length === 0 || this.shuttingDown)) {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      waiters.forEach((w) => w());
    }
  }

  private projectRunning(projectId: string): number {
    let n = 0;
    for (const p of this.runProjects.values()) if (p === projectId) n++;
    return n;
  }

  private emitSlots(): void {
    const now = this.slots();
    const last = this.lastSlots;
    if (last && last.running === now.running && last.max === now.max && last.queued === now.queued) return;
    this.lastSlots = now;
    for (const l of this.slotListeners) {
      try {
        l({ type: 'slots_changed', ...now });
      } catch {
        // a faulty listener must not break the scheduler
      }
    }
  }

  private start(taskId: string): void {
    const runner = new TaskRunner(this.host, taskId);
    this.runners.set(taskId, runner);
    const projectId = this.deps.tasks.get(taskId)?.projectId;
    if (projectId !== undefined) this.runProjects.set(taskId, projectId);
    // Start asynchronously so createTask() returns before any transition happens.
    const run = Promise.resolve()
      .then(() => {
        // A queued resume (B-019) is taken when the run starts.
        const resume = this.resumes.get(taskId);
        this.resumes.delete(taskId);
        return runner.run(resume);
      })
      .catch((e: unknown) => {
        if (!this.shuttingDown) runner.forceFail(e);
      })
      .finally(() => {
        this.runners.delete(taskId);
        this.runs.delete(taskId);
        this.runProjects.delete(taskId);
        this.kick();
      });
    this.runs.set(taskId, run);
  }

  private decide(taskId: string, kind: ApprovalKind, decision: ApprovalDecision): void {
    if (!this.runners.get(taskId)?.decide(kind, decision)) {
      throw new Error(`task ${taskId} is not waiting for ${kind} approval`);
    }
  }

  // ---------------------------------------------------------------- state + audit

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
    // After the listeners, so they see the commit's `diff` before any `overlap_detected` it causes.
    if (this.overlaps) {
      try {
        this.overlaps.observe(body);
      } catch {
        // detection is advisory (B-057): it must never break the run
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

function positiveInt(n: number, name: string): number {
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be an integer >= 1`);
  return n;
}

/** `providerConcurrency`: keeps entries that are integers >= 1 (others mean unlimited). */
function providerLimits(m: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(m).filter(([, n]) => Number.isInteger(n) && n >= 1));
}
