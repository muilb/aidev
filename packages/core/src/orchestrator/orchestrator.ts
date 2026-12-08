import { existsSync } from 'node:fs';
import type { CrossEvent, CrossEventStore, NewTaskInput, Proposal, ProposalStore, Task, TaskDepKind, TaskDepStore } from '../db/stores.js';
import { parseProposalPayload, partDeps, splitOrder } from './proposals.js';
import { DEFAULT_COORDINATOR_DEBOUNCE_MS, DEFAULT_COORDINATOR_MAX_TURNS } from './coordinator.js';
import type { HandoffEventPayload } from './crossSession.js';
import { HandoffDetector, OverlapDetector, closesCycle, lastCommitSha, openBaseSync, startOrder } from './crossSession.js';
import { isTestFile } from '../gates/integrity.js';
import { isWriteStep } from '../flows/validate.js';
import type { BaseSyncReason } from '../workspace/types.js';
import { redactSecrets } from '../providers/errors.js';
import type { Actor, EndReason, TaskState } from '../types.js';
import { isTerminalState } from '../types.js';
import type { CrossEventAction, OrchestratorEvent, OrchestratorEventBody, OrchestratorListener, SlotsListener, SlotsView, TaskDepRef, WaitingOn } from './events.js';
import { effectiveBudgetCap, tokensUsedBy } from './budget.js';
import type { Skill } from '../skills/types.js';
import { KeyedSemaphores } from './semaphore.js';
import { DEFAULT_MAX_PATCH_CHARS, type HandoffSection } from './prompts.js';
import { assertTransition, resumeBlocker, resumeWriteStep, type RecordedGateStage, type ResumeBlocker, type ResumeState } from './stateMachine.js';
import {
  AskError,
  TaskRunner,
  endedAskCount,
  baseSyncRecovery,
  errorMessage,
  lastReviewerProvider,
  reviewTargetBlocker,
  storedHandle,
  taskResumeFlowShape,
  type ApprovalDecision,
  type ApprovalKind,
  type BaseSyncRequest,
  type ResumeOptions,
  type TaskRunnerDeps,
  type TaskRunnerHost,
} from './taskRunner.js';

// Declared in taskRunner.ts since B-024; still part of this module's public API.
export { agentActor, AskError, endedAskCount, MAX_QUESTIONS_PER_APPROVAL } from './taskRunner.js';
export type { ApprovalDecision, ApprovalKind, ResumeOptions } from './taskRunner.js';

/** Collaborators, all behind interfaces so real implementations can be swapped in (M2–M6); see TaskRunnerDeps. */
export interface OrchestratorDeps extends TaskRunnerDeps {
  /** `cross_events` (B-057). Absent → no cross-session detection (overlap). */
  crossEvents?: CrossEventStore;
  /** `task_deps` (B-058). Absent → no dependencies (addDependency throws `unsupported`). */
  taskDeps?: TaskDepStore;
  /** `proposals` (B-063). Absent → approveProposal / rejectProposal throw `unsupported`. */
  proposals?: ProposalStore;
  /** Run `fn` in one DB transaction (B-063: a split creates all its tasks or none); absent → `fn` runs as is. */
  transaction?: <T>(fn: () => T) => T;
}

export interface OrchestratorConfig {
  /** Used when neither the task nor gates.yaml sets max_iterations. Default 5. */
  maxIterations?: number;
  /** B-072: token cap for tasks whose own and skill's are unset. Default: none. */
  defaultBudgetCap?: number | null;
  /** Per agent turn (D-18). Default 30 minutes. */
  agentTimeoutMs?: number;
  /** B-112 (D-183): waits before an agent turn is retried after a temporary provider error; default 30 s, 90 s, 3 min. `[]` = no retry. */
  agentRetryDelaysMs?: readonly number[];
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
  /** B-064: turns per coordinator task (Settings `coordinatorMaxTurns`). Default 5. */
  coordinatorMaxTurns?: number;
  /** B-064: quiet time after a child session changed state before the coordinator's next turn. Default 30 000 ms. */
  coordinatorDebounceMs?: number;
}

/** The limits Orchestrator.setLimits can change at runtime (B-026). */
export type SchedulerLimits = Pick<OrchestratorConfig, 'maxParallel' | 'maxPerProject' | 'providerConcurrency'>;

/** Longest `note` accepted by Orchestrator.resume. */
export const MAX_RESUME_NOTE_CHARS = 4000;
/** B-112 (D-183): how long to wait before each retry of an agent turn that hit a temporary provider error. */
export const DEFAULT_AGENT_RETRY_DELAYS_MS: readonly number[] = [30_000, 90_000, 180_000];

/** Thrown by Orchestrator.resume when the task cannot be resumed; `code` is machine-readable (API 409/400). */
export class ResumeError extends Error {
  constructor(
    readonly code: ResumeBlocker | 'not_found' | 'unsupported' | 'invalid_reviewer' | 'invalid_note' | 'invalid_max_iterations' | 'invalid_budget_cap' | 'budget_exhausted' | 'ask_in_progress',
    message: string,
  ) {
    super(message);
    this.name = 'ResumeError';
  }
}

/** A dependency given with createTask / addDependency (B-058). */
export interface DependencyInput {
  taskId: string;
  kind: TaskDepKind;
}

/**
 * Thrown by the dependency API (B-058); `code` maps to HTTP: `not_found`/`not_a_dependency` 404; `stack_started`,
 * `already_finished`, `not_open` 409; the rest 400.
 */
export class DependencyError extends Error {
  constructor(
    readonly code:
      | 'not_found'
      | 'unknown_dependency'
      | 'cycle'
      | 'multiple_stack'
      | 'stack_cross_project'
      | 'stack_started'
      | 'already_finished'
      | 'not_a_dependency'
      | 'not_open'
      | 'invalid_decision'
      | 'unsupported',
    message: string,
  ) {
    super(message);
    this.name = 'DependencyError';
  }
}

/**
 * Thrown by Orchestrator.requestBaseSync (B-059); `code` maps to HTTP: `not_found` 404, every other code 409.
 * `terminal`: a finished task is never rebased (fork it instead, B-023); `not_running`: queued, not started, or no
 * worktree yet; `too_late`: waiting for the PR approval or creating the PR (no step boundary left to apply it at);
 * `unsupported`: the workspace cannot rebase; `needs_confirmation`: the new base changes test files or `.aidev/**`
 * (`sync.files`) — nothing is queued until the request is repeated with `confirm: true`.
 */
export class BaseSyncError extends Error {
  constructor(
    readonly code: 'not_found' | 'terminal' | 'not_running' | 'too_late' | 'unsupported' | 'needs_confirmation',
    message: string,
    readonly sync?: { from: string; to: string; branch: string; files: string[] },
  ) {
    super(message);
    this.name = 'BaseSyncError';
  }
}

/**
 * Result of Orchestrator.requestBaseSync (B-059). Not advanced: `reason` (BaseSyncReason) and `detail` say why —
 * notably `no_remote` / `fetch_failed`: the base is only ever taken from a fresh fetch, never from local refs.
 */
export type BaseSyncResult =
  | { advanced: false; reason: BaseSyncReason; detail?: string }
  | { advanced: true; from: string; to: string; branch: string; confirmedFiles?: string[] };

/** B-059: a path whose change in a new base needs the user's confirmation: a test file (integrity heuristic) or `.aidev/**`. */
export function baseSyncSensitive(path: string): boolean {
  return isTestFile(path) || path === '.aidev' || path.startsWith('.aidev/');
}

/** Body of Orchestrator.decideCrossEvent (B-058). `first`: the task that goes first (default: the one that started first). */
export interface CrossEventDecision {
  action: CrossEventAction;
  first?: string;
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
  budgetCap?: number | null;
}

/** B-115: thrown by Orchestrator.rerun; `code` is machine-readable (API 404/409). */
export type RerunBlocker = 'not_found' | 'coordinator' | 'not_ended' | 'finished' | 'already_rerun';
export class RerunError extends Error {
  constructor(
    readonly code: RerunBlocker,
    message: string,
  ) {
    super(message);
    this.name = 'RerunError';
  }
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
/**
 * Thrown by Orchestrator.approveProposal / rejectProposal (B-063); `code` maps to HTTP: `not_found` 404;
 * `not_open`, `unsupported`, `coordinator_ended` 409; `invalid_payload` 400 (the proposal is then marked `failed`).
 * `coordinator_ended` (D-163): the proposal's coordinator has ended or is stopping, so its proposals can only be rejected.
 */
export class ProposalError extends Error {
  constructor(
    readonly code: 'not_found' | 'not_open' | 'unsupported' | 'invalid_payload' | 'coordinator_ended' | 'ask_in_progress' | 'turn_cap' | 'invalid_instruction' | 'invalid_approvals',
    message: string,
  ) {
    super(message);
    this.name = 'ProposalError';
  }
}

/** B-106 (D-177): which approvals a task asks for; a missing field keeps the current value. */
export interface ApprovalsPatch {
  approvePlan?: boolean;
  approvePR?: boolean;
}

/** B-106: approvals chosen for the parts of a split when it is approved, by part key; a missing part or field keeps the epic's default. */
export type SplitApprovals = Record<string, { plan?: boolean; pr?: boolean }>;

/** B-106: why a task of an epic kept an approval setting: it has created its PR, or it waits for that approval right now. */
export interface ApprovalsSkipped {
  taskId: string;
  reason: 'finished' | 'waiting';
}

/**
 * Thrown by Orchestrator.setApprovals (B-106): `not_found` 404; `finished` (the session created its PR: nothing is left to
 * approve) and `waiting` (it waits for that approval now: approve or reject it instead of turning it off) 409.
 */
export class ApprovalsError extends Error {
  constructor(
    readonly code: 'not_found' | 'finished' | 'waiting',
    message: string,
  ) {
    super(message);
    this.name = 'ApprovalsError';
  }
}

/**
 * Thrown by Orchestrator.signOffEpic (B-086, D-162): `not_found` 404, `not_coordinator` 400, `terminal` 409 — also while a
 * stop or an earlier sign-off is still ending the run (D-163), so a second sign-off never writes a second `epic_signed_off`.
 */
export class EpicSignoffError extends Error {
  constructor(
    readonly code: 'not_found' | 'not_coordinator' | 'terminal',
    message: string,
  ) {
    super(message);
    this.name = 'EpicSignoffError';
  }
}

/** What Orchestrator.signOffEpic did. */
export interface EpicSignoff {
  /** Ids of the proposals that were still open and are now rejected ("epic signed off"). */
  openRejected: number[];
  /** Child sessions of the epic; never stopped by a sign-off. */
  children: string[];
}

/** Reason stored on the proposals a sign-off rejects, and the end detail of the coordinator (D-162). */
export const EPIC_SIGNOFF_REJECT_REASON = 'epic signed off';
export const EPIC_SIGNOFF_DETAIL = 'signed off by user';
/** Reason stored on the proposals still open when their coordinator ends for any other reason (D-163). */
export const COORDINATOR_ENDED_REJECT_REASON = 'coordinator ended';

/** B-091: a running coordinator and its `maxParallel` slot (see Orchestrator.coordinators). */
export type CoordinatorSlot = 'held' | 'released' | 'requested';
/** Why a coordinator waiting between turns woke up: a child changed state, or (D-164) a decision left nothing to react to. */
export type CoordinatorWake = 'change' | 'settled';
interface CoordinatorRun {
  dirty: boolean;
  timer?: ReturnType<typeof setTimeout>;
  wake?: (why: CoordinatorWake) => void;
  slot: CoordinatorSlot;
  grant?: () => void;
  decided?: () => void;
  /** D-164: a decision left nothing to react to after the wake, while it waited for its slot: the turn is skipped. */
  settleOnGrant?: boolean;
  /** B-102 (D-175): proposals the user sent back with a change, not yet put into a turn's prompt. */
  revisions?: { proposalId: number; instruction: string }[];
}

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
  /** B-102: ended (FAILED / STOPPED) tasks whose agent is answering a question right now; no resume meanwhile. */
  private readonly endedAsks = new Map<string, TaskRunner>();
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
  /** B-058: running tasks held at a step boundary, with the check that releases each one. */
  private readonly paused = new Map<string, () => void>();
  /** > 0 while approveProposal creates a split: no task may start before all of them exist (B-063). */
  private kickHold = 0;
  /** B-057: fed every recorded event; absent without `deps.crossEvents`. */
  private readonly overlaps?: OverlapDetector;
  private readonly handoffs?: HandoffDetector;
  /** B-059: base syncs requested for running tasks, taken by the runner at its next eligible step boundary. */
  private readonly baseSyncs = new Map<string, BaseSyncRequest>();
  /**
   * B-064: each running coordinator: `dirty` = a child changed state and no wait took it yet; `timer` = the debounce in progress;
   * `wake` = the waiting coordinator's resolve. B-091 (D-164): `slot` = whether it holds a `maxParallel` slot (`held`, only
   * while a turn runs), gave it back while waiting (`released`) or asked for one again (`requested`, `grant` resolves it);
   * `decided` (B-092) = the resolve of a coordinator at its turn cap waiting until no proposal is open.
   */
  private readonly coordinators = new Map<string, CoordinatorRun>();
  /** B-091: coordinators that asked for a slot for their next turn, in ask order; served before the task queue (D-164). */
  private readonly slotRequests: string[] = [];

  constructor(
    private readonly deps: OrchestratorDeps,
    config: OrchestratorConfig = {},
  ) {
    this.config = {
      maxIterations: config.maxIterations ?? 5,
      defaultBudgetCap: config.defaultBudgetCap ?? null,
      agentTimeoutMs: config.agentTimeoutMs ?? 30 * 60 * 1000,
      agentRetryDelaysMs: config.agentRetryDelaysMs ?? DEFAULT_AGENT_RETRY_DELAYS_MS,
      gateEnvRetries: config.gateEnvRetries ?? 2,
      maxPatchChars: config.maxPatchChars ?? DEFAULT_MAX_PATCH_CHARS,
      shutdownPrWaitMs: config.shutdownPrWaitMs ?? 30_000,
      maxParallel: positiveInt(config.maxParallel ?? 1, 'maxParallel'),
      maxPerProject: positiveInt(config.maxPerProject ?? 1, 'maxPerProject'),
      providerConcurrency: providerLimits(config.providerConcurrency ?? {}),
      coordinatorMaxTurns: positiveInt(config.coordinatorMaxTurns ?? DEFAULT_COORDINATOR_MAX_TURNS, 'coordinatorMaxTurns'),
      coordinatorDebounceMs: Math.max(0, config.coordinatorDebounceMs ?? DEFAULT_COORDINATOR_DEBOUNCE_MS),
    };
    this.agentSlots = new KeyedSemaphores(this.config.providerConcurrency);
    this.host = {
      deps: this.deps,
      config: this.config,
      record: (body, actor) => this.record(body, actor),
      isShuttingDown: () => this.shuttingDown,
      acquireAgentSlot: (providerId, signal) => this.agentSlots.acquire(providerId, signal),
      pauseGate: (taskId, signal) => this.pauseGate(taskId, signal),
      stackBase: (taskId) => this.stackBase(taskId),
      takeBaseSync: (taskId) => {
        const req = this.baseSyncs.get(taskId);
        this.baseSyncs.delete(taskId);
        return req;
      },
      takeHandoffs: (taskId, iteration) => this.takeHandoffs(taskId, iteration),
      coordinator: {
        children: (taskId) => this.children(taskId),
        dependsOn: (taskId) => this.dependencies(taskId).flatMap((d) => this.deps.tasks.get(d.dependsOn) ?? []),
        ...(this.deps.proposals ? { proposals: this.deps.proposals } : {}),
        maxTurns: () => this.config.coordinatorMaxTurns,
        waitForChange: (taskId, signal) => this.coordinatorWait(taskId, signal),
        takeSlot: (taskId, signal) => this.coordinatorTakeSlot(taskId, signal),
        waitForDecisions: (taskId, signal) => this.coordinatorWaitDecisions(taskId, signal),
        takeRevisions: (taskId) => {
          const c = this.coordinators.get(taskId);
          const r = c?.revisions ?? [];
          if (c) c.revisions = undefined;
          return r;
        },
      },
    };
    if (deps.crossEvents) {
      const detectorDeps = {
        tasks: deps.tasks,
        audit: deps.audit,
        crossEvents: deps.crossEvents,
        // Running or waiting for an approval: both hold a runner (D-124).
        activeTaskIds: () => this.runningTaskIds(),
        record: (body: OrchestratorEventBody, actor: Actor) => this.record(body, actor),
      };
      this.overlaps = new OverlapDetector(detectorDeps);
      this.handoffs = new HandoffDetector(detectorDeps);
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

  /**
   * Running tasks, the parallel limit, queued tasks (B-026; GET /api/slots). B-091 (D-164): a coordinator counts as running
   * only while a turn runs; one waiting for its sessions or your decisions is `waiting`, one waiting for a slot for its next
   * turn is `queued`.
   */
  slots(): SlotsView {
    let waiting = 0;
    for (const c of this.coordinators.values()) if (c.slot === 'released') waiting++;
    return { running: this.slotsInUse(), max: this.config.maxParallel, queued: this.queue.length + this.slotRequests.length, waiting };
  }

  /** B-091: where coordinator `taskId` stands with its `maxParallel` slot; undefined when it is not running. */
  coordinatorSlot(taskId: string): CoordinatorSlot | undefined {
    return this.coordinators.get(taskId)?.slot;
  }

  /** Runs holding a `maxParallel` slot: every runner except the coordinators between two turns (B-091). */
  private slotsInUse(): number {
    let free = 0;
    for (const c of this.coordinators.values()) if (c.slot !== 'held') free++;
    return this.runners.size - free;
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

  /**
   * Create a task in CREATED and queue it (D-06). `dependsOn` (B-058): checked before anything is created
   * (DependencyError); the task starts only once every dependency is PR_CREATED.
   */
  createTask(input: NewTaskInput, opts: { dependsOn?: DependencyInput[] } = {}): Task {
    if (!this.deps.projects.get(input.projectId)) throw new Error(`project not found: ${input.projectId}`);
    if (input.maxIterations != null && input.maxIterations < 1) throw new Error('maxIterations must be >= 1');
    if (input.budgetCap != null && (!Number.isInteger(input.budgetCap) || input.budgetCap < 1)) throw new Error('budgetCap must be an integer >= 1');
    const dependsOn = [...new Map((opts.dependsOn ?? []).map((d) => [d.taskId, d])).values()];
    const checked: DependencyInput[] = [];
    for (const d of dependsOn) {
      this.checkDependency(input.projectId, undefined, d, checked);
      checked.push(d);
    }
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
        ...(task.budgetCap !== null ? { budgetCap: task.budgetCap } : {}),
        ...agentChoice('implementer', task.implementerProvider, task.implementerModel, task.implementerEffort),
        ...agentChoice('reviewer', task.reviewerProvider, task.reviewerModel, task.reviewerEffort),
      },
      'user',
    );
    if (task.forkedFrom && task.forkPoint) {
      this.record({ type: 'task_forked', taskId: task.id, from: task.forkedFrom, fromSeq: this.deps.tasks.get(task.forkedFrom)?.seq ?? null, sha: task.forkPoint }, 'user');
    }
    for (const d of dependsOn) this.storeDependency(task.id, d);
    this.queue.push(task.id);
    this.kick();
    return task;
  }

  // ---------------------------------------------------------------- dependencies (B-058)

  /** What `taskId` depends on, oldest first. */
  dependencies(taskId: string): TaskDepRef[] {
    return (this.deps.taskDeps?.list({ taskId }) ?? []).map((d) => ({ dependsOn: d.dependsOn, kind: d.kind }));
  }

  /**
   * The dependencies of `taskId` that are not PR_CREATED yet (B-058): a queued task does not start and a running
   * one is held at its next step boundary while this is not empty. A FAILED/STOPPED dependency keeps it waiting
   * (until resumed to PR_CREATED, or until the user removes the dependency).
   */
  waitingOn(taskId: string): WaitingOn[] {
    const out: WaitingOn[] = [];
    for (const d of this.deps.taskDeps?.list({ taskId }) ?? []) {
      const t = this.deps.tasks.get(d.dependsOn);
      if (t && t.state !== 'PR_CREATED') out.push({ taskId: t.id, seq: t.seq, state: t.state, kind: d.kind });
    }
    return out;
  }

  /** Running tasks held at a step boundary by an unmet dependency (B-058). */
  pausedTaskIds(): string[] {
    return [...this.paused.keys()];
  }

  /**
   * Make `taskId` depend on `dep.taskId` (B-058; an existing pair changes kind). `stack` only for a task that has
   * not started (else `stack_started`: fork the other task instead, B-023) and within one project. A running
   * task given an unmet dependency is held at its next step boundary.
   */
  addDependency(taskId: string, dep: DependencyInput, opts: { crossEventId?: number } = {}): TaskDepRef[] {
    const task = this.deps.tasks.get(taskId);
    if (!task) throw new DependencyError('not_found', `task not found: ${taskId}`);
    if (task.state === 'PR_CREATED') throw new DependencyError('already_finished', `task #${task.seq} is already PR_CREATED`);
    const others = this.dependencies(taskId)
      .filter((d) => d.dependsOn !== dep.taskId)
      .map((d) => ({ taskId: d.dependsOn, kind: d.kind }));
    this.checkDependency(task.projectId, task, dep, others);
    this.storeDependency(taskId, dep, opts.crossEventId);
    this.depsChanged();
    return this.dependencies(taskId);
  }

  /** Remove a dependency (B-058); a task waiting only for it starts / continues. */
  removeDependency(taskId: string, dependsOn: string): TaskDepRef[] {
    const store = this.depStore();
    if (!this.deps.tasks.get(taskId)) throw new DependencyError('not_found', `task not found: ${taskId}`);
    const removed = store.list({ taskId }).find((d) => d.dependsOn === dependsOn);
    if (!removed || !store.remove(taskId, dependsOn)) throw new DependencyError('not_a_dependency', `task ${taskId} does not depend on ${dependsOn}`);
    const deps = this.dependencies(taskId);
    this.record({ type: 'deps_changed', taskId, removed: { dependsOn, kind: removed.kind }, deps }, 'user');
    this.depsChanged();
    return deps;
  }

  /**
   * Decide an open cross-session event (B-058). `ignore` → `dismissed`. `sequence` / `stack` (exactly two tasks):
   * the second task gets an `after` / `stack` dependency on the first (`first`, default startOrder: the one
   * that started first), so a running second task is held at its next step boundary until the first is
   * PR_CREATED → `resolved`. The decision is stored on the row and audited (`cross_event_decided`).
   */
  decideCrossEvent(id: number, decision: CrossEventDecision): CrossEvent {
    const store = this.deps.crossEvents;
    if (!store) throw new DependencyError('unsupported', 'cross-session events are not enabled');
    const row = store.get(id);
    if (!row) throw new DependencyError('not_found', `cross event not found: ${id}`);
    if (row.status !== 'open') throw new DependencyError('not_open', `cross event ${id} is already ${row.status}`);
    const { action } = decision;
    let stored: Record<string, unknown> = { action };
    let first: string | undefined;
    if (row.kind === 'handoff') {
      // B-060: approve → the findings go into the receiver's next implement prompt (takeHandoffs); reject → nothing is sent.
      if (action !== 'approve' && action !== 'reject' && action !== 'ignore') throw new DependencyError('invalid_decision', `a handoff is approved or rejected (ignore = reject), not "${String(action)}"`);
    } else if (action === 'approve' || action === 'reject') {
      throw new DependencyError('invalid_decision', `${action} is only for handoff events`);
    }
    if (action === 'sequence' || action === 'stack') {
      if (row.taskIds.length !== 2) throw new DependencyError('invalid_decision', `${action} needs exactly two tasks; this event has ${row.taskIds.length}`);
      if (decision.first !== undefined && !row.taskIds.includes(decision.first)) throw new DependencyError('invalid_decision', `first must be one of ${row.taskIds.join(', ')}`);
      const pair = row.taskIds as [string, string];
      const [f, second] = decision.first !== undefined ? [decision.first, pair.find((t) => t !== decision.first)!] : startOrder(this.deps.audit, this.deps.tasks, pair);
      const kind: TaskDepKind = action === 'stack' ? 'stack' : 'after';
      this.addDependency(second, { taskId: f, kind }, { crossEventId: id });
      first = f;
      stored = { action, first: f, second, kind };
    } else if (action !== 'ignore' && action !== 'approve' && action !== 'reject') {
      throw new DependencyError('invalid_decision', `unknown action: ${String(action)}`);
    }
    const updated = store.update(id, { status: action === 'ignore' || action === 'reject' ? 'dismissed' : 'resolved', decision: stored });
    for (const taskId of row.taskIds) {
      this.record({ type: 'cross_event_decided', taskId, crossEventId: id, kind: row.kind, action, taskIds: row.taskIds, ...(first ? { first } : {}) }, 'user');
    }
    return updated;
  }

  /**
   * B-060: the approved handoffs addressed to `taskId` that no prompt has carried yet. Each is marked applied (once only)
   * and recorded as `handoff_applied`; the findings are redacted (`redactSecrets`). Unapproved / rejected ones are never returned.
   */
  private takeHandoffs(taskId: string, iteration: number): HandoffSection[] {
    const store = this.deps.crossEvents;
    if (!store) return [];
    const out: HandoffSection[] = [];
    for (const row of store.list({ kind: 'handoff', status: 'resolved', taskId })) {
      const p = row.payload as HandoffEventPayload;
      const d = (row.decision ?? {}) as { action?: string; applied?: boolean };
      if (p.to !== taskId || d.action !== 'approve' || d.applied) continue;
      store.update(row.id, { decision: { ...d, applied: true, appliedIteration: iteration } });
      const fromSeq = this.deps.tasks.get(p.from)?.seq ?? null;
      const findings = p.findings.map((f) => ({ ...f, message: redactSecrets(f.message) }));
      out.push({ fromSeq, findings });
      this.record({ type: 'handoff_applied', taskId, from: p.from, fromSeq, crossEventId: row.id, findingCount: findings.length, iteration }, 'system');
    }
    return out;
  }

  // ---------------------------------------------------------------- coordinator proposals (B-063)

  /** The tasks created by (children of) a coordinator task, by seq. */
  children(taskId: string): Task[] {
    return this.deps.tasks.list({ parentTaskId: taskId });
  }

  /** B-064: change `coordinatorMaxTurns` (Settings); a running coordinator reads it at its next turn. */
  setCoordinatorMaxTurns(n: number): void {
    this.config.coordinatorMaxTurns = positiveInt(n, 'coordinatorMaxTurns');
  }

  /**
   * B-064: wait until a child of the coordinator ended (debounced; B-107), or at once if one already did since the last wait.
   * B-091 (D-164): the slot is given back for the wait; the next turn takes one with `coordinatorTakeSlot`. Resolves `settled`
   * when a proposal decision left no proposal open and no child session unfinished (D-164).
   */
  private async coordinatorWait(taskId: string, signal: AbortSignal): Promise<CoordinatorWake> {
    const c = this.coordinators.get(taskId);
    if (!c) throw new Error(`coordinator ${taskId} is not running`);
    c.settleOnGrant = false;
    if (c.dirty && !c.timer) {
      c.dirty = false;
      return 'change';
    }
    this.releaseCoordinatorSlot(c);
    return this.coordinatorChange(c, signal);
  }

  /**
   * B-091 (D-164): before every turn after the first — whatever the wait before it was (a child change, the cap wait, the
   * fast path) — the coordinator takes a `maxParallel` slot (no-op when it holds one). A decision that left nothing to react
   * to while it waited for the slot (D-164 f) → the slot is given back and this resolves `settled`: no turn runs.
   */
  private async coordinatorTakeSlot(taskId: string, signal: AbortSignal): Promise<CoordinatorWake> {
    const c = this.coordinators.get(taskId);
    if (!c) throw new Error(`coordinator ${taskId} is not running`);
    await this.acquireCoordinatorSlot(taskId, c, signal);
    const settle = c.settleOnGrant === true;
    c.settleOnGrant = false;
    // Only a decision settles it: a turn woken by the last child ending is the epic's wrap-up turn (D-154) and still runs.
    if (!settle || !this.coordinatorSettled(taskId)) return 'change';
    this.releaseCoordinatorSlot(c);
    return 'settled';
  }

  /** D-164: nothing left for coordinator `taskId` to react to: no proposal open, every child session (if any) ended. */
  private coordinatorSettled(taskId: string): boolean {
    // D-175: a revision the user asked for is something to react to.
    if (this.coordinators.get(taskId)?.revisions?.length) return false;
    return !this.hasOpenProposals(taskId) && this.children(taskId).every((t) => isTerminalState(t.state));
  }

  /**
   * B-092 (D-164): a coordinator at its turn cap waits, without a slot, until none of its proposals is open (each one approved,
   * rejected or failed); child sessions changing state do not wake it. Resolves at once when none is open.
   */
  private coordinatorWaitDecisions(taskId: string, signal: AbortSignal): Promise<void> {
    const c = this.coordinators.get(taskId);
    if (!c) return Promise.reject(new Error(`coordinator ${taskId} is not running`));
    if (!this.hasOpenProposals(taskId)) return Promise.resolve();
    this.releaseCoordinatorSlot(c);
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const onAbort = () => {
        c.decided = undefined;
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      c.decided = () => {
        signal.removeEventListener('abort', onAbort);
        c.decided = undefined;
        resolve();
      };
    });
  }

  private hasOpenProposals(taskId: string): boolean {
    return (this.deps.proposals?.list({ coordinatorTaskId: taskId, status: ['open'] }).length ?? 0) > 0;
  }

  /** B-091: the coordinator stops counting against `maxParallel` (a queued task may take the slot now). */
  private releaseCoordinatorSlot(c: CoordinatorRun): void {
    if (c.slot !== 'held') return;
    c.slot = 'released';
    this.kick();
  }

  /**
   * B-091 (D-164): take a `maxParallel` slot for the coordinator's next turn: at once when one is free, else at the next one
   * that frees up, before any queued task (FIFO among coordinators). Rejects (and drops the request) on abort.
   */
  private acquireCoordinatorSlot(taskId: string, c: CoordinatorRun, signal: AbortSignal): Promise<void> {
    if (c.slot === 'held') return Promise.resolve();
    if (signal.aborted) return Promise.reject(signal.reason);
    if (!this.shuttingDown && this.slotRequests.length === 0 && this.slotsInUse() < this.config.maxParallel) {
      c.slot = 'held';
      this.emitSlots();
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        c.grant = undefined;
        c.slot = 'released';
        const i = this.slotRequests.indexOf(taskId);
        if (i >= 0) this.slotRequests.splice(i, 1);
        this.emitSlots();
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      c.slot = 'requested';
      c.grant = () => {
        signal.removeEventListener('abort', onAbort);
        c.grant = undefined;
        c.slot = 'held';
        resolve();
      };
      this.slotRequests.push(taskId);
      this.emitSlots();
    });
  }

  /** The debounced "a child changed state" wait of `coordinatorWait` (B-064). */
  private coordinatorChange(c: CoordinatorRun, signal: AbortSignal): Promise<CoordinatorWake> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const onAbort = () => {
        c.wake = undefined;
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      c.wake = (why) => {
        signal.removeEventListener('abort', onAbort);
        c.wake = undefined;
        c.dirty = false;
        resolve(why);
      };
    });
  }

  /**
   * B-064: child session `taskId` ended; wake its coordinator after the debounce (each one ending restarts it). B-107 (D-178):
   * called only for a terminal state — a turn for every state change (planning, implementing, waiting…) used up the
   * coordinator's turns before the sessions had produced anything it could react to.
   */
  private childChanged(taskId: string): void {
    if (this.coordinators.size === 0) return;
    const parent = this.deps.tasks.get(taskId)?.parentTaskId;
    const c = parent ? this.coordinators.get(parent) : undefined;
    if (!c) return;
    c.dirty = true;
    if (c.timer) clearTimeout(c.timer);
    c.timer = setTimeout(() => {
      c.timer = undefined;
      c.wake?.('change');
    }, this.config.coordinatorDebounceMs);
    c.timer.unref?.();
  }

  private proposalStore() {
    if (!this.deps.proposals) throw new ProposalError('unsupported', 'coordinator proposals are not enabled');
    return this.deps.proposals;
  }

  private openProposal(id: number): Proposal {
    const row = this.proposalStore().get(id);
    if (!row) throw new ProposalError('not_found', `proposal not found: ${id}`);
    if (row.status !== 'open') throw new ProposalError('not_open', `proposal ${id} is already ${row.status}`);
    return row;
  }

  private atomic<T>(fn: () => T): T {
    return this.deps.transaction ? this.deps.transaction(fn) : fn();
  }

  /** Record `proposal_decided` (actor `user`) on the coordinator task and on every other affected task. */
  private recordProposalDecided(p: Proposal, action: 'approve' | 'reject' | 'fail', extra: { createdTaskIds?: string[]; reason?: string; affected?: string[]; revise?: boolean } = {}): void {
    const body = {
      proposalId: p.id,
      kind: p.kind,
      action,
      coordinatorTaskId: p.coordinatorTaskId,
      ...(extra.createdTaskIds ? { createdTaskIds: extra.createdTaskIds } : {}),
      ...(extra.reason !== undefined ? { reason: extra.reason } : {}),
      ...(extra.revise ? { revise: true as const } : {}),
    };
    const ids = [...new Set([p.coordinatorTaskId, ...(extra.createdTaskIds ?? []), ...(extra.affected ?? [])])];
    for (const taskId of ids) if (this.deps.tasks.get(taskId)) this.record({ type: 'proposal_decided', taskId, ...body }, 'user');
  }

  /**
   * Approve an open proposal of a coordinator (B-063): the harness does what it says, nothing else does.
   * - `split`: creates every part as a task of the coordinator's project (`parentTaskId` = coordinator, `after`
   *   dependencies between the parts by key), all or none; nothing exists until it is approved.
   * - `depends_on` / `stack`: addDependency (D-137: `stack` only for a task that has not started, else the
   *   DependencyError `stack_started`; such an error leaves the proposal open).
   * - `brief`: only marks it read. `handoff`: ProposalError `unsupported` (B-060), proposal stays open.
   * The payload is whatever an agent wrote: an invalid one, or one naming missing / foreign tasks, marks the
   * proposal `failed` and throws ProposalError `invalid_payload`.
   * B-106 (D-177): `opts.approvals` sets plan / PR approval per part of a split (by key); a part or field left out keeps the
   * coordinator's own flags (the epic's default). Given for another kind, or naming a part that is not in the split →
   * ProposalError `invalid_approvals`, the proposal stays open.
   */
  approveProposal(id: number, opts: { approvals?: SplitApprovals } = {}): Proposal {
    const store = this.proposalStore();
    const row = this.openProposal(id);
    const owner = this.deps.tasks.get(row.coordinatorTaskId);
    if (owner && (isTerminalState(owner.state) || this.runners.get(owner.id)?.stopping)) {
      throw new ProposalError('coordinator_ended', `coordinator #${owner.seq} has ended; its proposals can only be rejected`);
    }
    this.refuseWhileAnswering(row);
    const chosen = opts.approvals && Object.keys(opts.approvals).length > 0 ? opts.approvals : undefined;
    if (chosen && row.kind !== 'split') throw new ProposalError('invalid_approvals', `approvals can only be chosen for a split, not for a ${row.kind} proposal`);
    if (row.kind === 'handoff') throw new ProposalError('unsupported', 'handoff proposals are not supported yet (B-060)');
    const fail = (reason: string): never => {
      store.decide(id, 'failed', { reason });
      this.recordProposalDecided(store.get(id)!, 'fail', { reason });
      throw new ProposalError('invalid_payload', reason);
    };
    const coordinator = this.deps.tasks.get(row.coordinatorTaskId);
    if (!coordinator) return fail(`coordinator task not found: ${row.coordinatorTaskId}`);
    const parsed = parseProposalPayload(row.kind, row.payload);
    if (!parsed.ok) return fail(parsed.issues.join('; '));
    const own = (taskId: string, field: string): Task => {
      const t = this.deps.tasks.get(taskId);
      if (!t) return fail(`${field}: task not found: ${taskId}`);
      if (t.projectId !== coordinator.projectId) return fail(`${field}: task ${taskId} belongs to another project`);
      return t;
    };
    const decided = (decision: unknown, extra: { createdTaskIds?: string[]; affected?: string[] } = {}): Proposal => {
      store.decide(id, 'approved', decision);
      const done = store.get(id)!;
      this.recordProposalDecided(done, 'approve', extra);
      return done;
    };
    const v = parsed.value;
    switch (v.kind) {
      case 'brief':
        return decided({ acknowledged: true });
      case 'depends_on': {
        const target = own(v.payload.taskId, 'taskId');
        own(v.payload.dependsOn, 'dependsOn');
        return this.atomic(() => {
          this.addDependency(target.id, { taskId: v.payload.dependsOn, kind: 'after' });
          return decided({ taskId: target.id, dependsOn: v.payload.dependsOn, kind: 'after' }, { affected: [target.id] });
        });
      }
      case 'stack': {
        const target = own(v.payload.taskId, 'taskId');
        own(v.payload.on, 'on');
        return this.atomic(() => {
          this.addDependency(target.id, { taskId: v.payload.on, kind: 'stack' });
          return decided({ taskId: target.id, on: v.payload.on, kind: 'stack' }, { affected: [target.id] });
        });
      }
      case 'split': {
        const order = splitOrder(v.payload.tasks)!;
        // B-106 (D-177): a choice for a part that is not in the split is a stale or wrong request: nothing is created.
        const unknown = Object.keys(chosen ?? {}).filter((k) => !order.some((part) => part.key === k));
        if (unknown.length) throw new ProposalError('invalid_approvals', `approvals name parts that are not in this split: ${unknown.join(', ')}`);
        const approvalsOf = (key: string) => ({
          plan: chosen?.[key]?.plan ?? coordinator.approvePlan,
          pr: chosen?.[key]?.pr ?? coordinator.approvePR,
        });
        // Only the parts that differ from the epic's default are written to the decision.
        const differing = Object.fromEntries(
          order.map((part) => [part.key, approvalsOf(part.key)] as const).filter(([, a]) => a.plan !== coordinator.approvePlan || a.pr !== coordinator.approvePR),
        );
        const created: string[] = [];
        this.kickHold++;
        try {
          const result = this.atomic(() => {
            const ids = new Map<string, string>();
            for (const part of order) {
              const task = this.createTask(
                {
                  projectId: coordinator.projectId,
                  description: part.description,
                  skill: part.skill ?? null,
                  // B-110 (D-181): a part without a flow of its own runs the flow chosen for the epic (name or edited definition).
                  flow: part.flow ?? coordinator.flow ?? null,
                  flowDef: part.flow ? null : (coordinator.flowDef ?? null),
                  approvePlan: approvalsOf(part.key).plan,
                  approvePR: approvalsOf(part.key).pr,
                  parentTaskId: coordinator.id,
                },
                {
                  dependsOn: partDeps(part).map((k) => ({ taskId: ids.get(k)!, kind: k === part.stackOn ? ('stack' as const) : ('after' as const) })),
                },
              );
              created.push(task.id);
              ids.set(part.key, task.id);
            }
            return decided(
              { createdTaskIds: created, keys: Object.fromEntries(ids), ...(Object.keys(differing).length ? { approvals: differing } : {}) },
              { createdTaskIds: created },
            );
          });
          return result;
        } catch (e) {
          // Rolled back: the tasks are gone from the DB, so they must not start.
          for (const taskId of created) {
            const i = this.queue.indexOf(taskId);
            if (i >= 0) this.queue.splice(i, 1);
          }
          throw e;
        } finally {
          this.kickHold--;
          this.kick();
        }
      }
      default:
        return fail('unsupported proposal kind');
    }
  }

  /** Reject an open proposal (any kind): nothing is created or changed; audited like an approval (`action: reject`). */
  /**
   * B-102 (D-175): send an open proposal back to its coordinator with a change ("split the UI in two"). The proposal is
   * rejected with that text as its reason, and the coordinator runs a turn now (not only when a session changes state) whose
   * prompt names the change, so it proposes again. Refused: `coordinator_ended` (ended or stopping), `turn_cap` (no turn
   * left; raise the cap in Settings), `ask_in_progress`, `invalid_instruction` (empty).
   */
  reviseProposal(id: number, instruction: string): Proposal {
    const store = this.proposalStore();
    const row = this.openProposal(id);
    const text = instruction.trim();
    if (!text) throw new ProposalError('invalid_instruction', 'say what the coordinator should change');
    const owner = this.deps.tasks.get(row.coordinatorTaskId);
    const c = this.coordinators.get(row.coordinatorTaskId);
    if (!owner || !c || isTerminalState(owner.state) || this.runners.get(owner.id)?.stopping) {
      throw new ProposalError('coordinator_ended', 'the coordinator has ended, so it cannot propose again');
    }
    this.refuseWhileAnswering(row);
    if (owner.iteration >= this.config.coordinatorMaxTurns) {
      throw new ProposalError('turn_cap', `the coordinator has used its ${owner.iteration} turn(s); raise the turn limit in Settings to let it propose again`);
    }
    // Before the decision is recorded: the event must not find "nothing left to react to" and end the coordinator.
    c.revisions = [...(c.revisions ?? []), { proposalId: id, instruction: text }];
    const done = this.atomic(() => {
      store.decide(id, 'rejected', { reason: text, revise: true });
      const d = store.get(id)!;
      this.recordProposalDecided(d, 'reject', { reason: text, revise: true });
      return d;
    });
    // Its next turn runs now: at once when it is waiting, else right after the turn in progress.
    c.dirty = true;
    if (c.wake && !c.timer) c.wake('change');
    return done;
  }

  /**
   * B-102 (D-174): while the coordinator answers a question, none of its proposals is decided: a decision can end the
   * coordinator (nothing open, every session ended) under the answering turn.
   */
  private refuseWhileAnswering(row: Proposal): void {
    if (this.runners.get(row.coordinatorTaskId)?.answering) {
      throw new ProposalError('ask_in_progress', 'the coordinator is answering a question; decide once the answer is in');
    }
  }

  rejectProposal(id: number, reason?: string, byHarness = false): Proposal {
    const store = this.proposalStore();
    const row = this.openProposal(id);
    // A sign-off or the coordinator's end (`byHarness`) rejects whatever is open; only the user's decision waits for the answer.
    if (!byHarness) this.refuseWhileAnswering(row);
    const why = reason?.trim() ? reason.trim() : undefined;
    return this.atomic(() => {
      store.decide(id, 'rejected', why !== undefined ? { reason: why } : {});
      const done = store.get(id)!;
      const target = (row.payload as { taskId?: unknown } | null)?.taskId;
      this.recordProposalDecided(done, 'reject', { ...(why !== undefined ? { reason: why } : {}), affected: typeof target === 'string' ? [target] : [] });
      return done;
    });
  }

  /**
   * B-086 (D-162): the user signs off the epic of coordinator `taskId`: every open proposal is rejected (reason "epic signed
   * off"), `epic_signed_off` is audited, then the coordinator ends STOPPED `coordinator_done` ("signed off by user"); a running
   * coordinator ends once its run sees the abort (asynchronously), a queued one at once. Child sessions are not touched: they
   * keep running and their PR / merge needs no sign-off. Throws EpicSignoffError (`terminal` once the coordinator has ended).
   */
  signOffEpic(taskId: string): EpicSignoff {
    const task = this.deps.tasks.get(taskId);
    if (!task) throw new EpicSignoffError('not_found', `task not found: ${taskId}`);
    if (task.kind !== 'coordinator') throw new EpicSignoffError('not_coordinator', `task #${task.seq} is not a coordinator`);
    if (isTerminalState(task.state) || this.resumes.has(taskId)) throw new EpicSignoffError('terminal', `coordinator #${task.seq} has already ended`);
    // D-163: a run already aborted (Stop, or a sign-off still ending it) counts as ended: first one wins.
    if (this.runners.get(taskId)?.stopping) throw new EpicSignoffError('terminal', `coordinator #${task.seq} is already stopping`);
    const open = this.deps.proposals?.list({ coordinatorTaskId: taskId, status: ['open'] }) ?? [];
    const openRejected: number[] = [];
    for (const p of open) {
      this.rejectProposal(p.id, EPIC_SIGNOFF_REJECT_REASON, true);
      openRejected.push(p.id);
    }
    const children = this.children(taskId).map((c) => c.id);
    this.record({ type: 'epic_signed_off', taskId, children, openRejected }, 'user');
    const end = { reason: 'coordinator_done' as const, detail: EPIC_SIGNOFF_DETAIL };
    const runner = this.runners.get(taskId);
    if (runner) {
      runner.abort(new Error(EPIC_SIGNOFF_DETAIL), end);
      return { openRejected, children };
    }
    const i = this.queue.indexOf(taskId);
    if (i >= 0) this.queue.splice(i, 1);
    this.endStored(task, 'STOPPED', end.reason, end.detail);
    this.kick();
    return { openRejected, children };
  }

  private depStore(): TaskDepStore {
    if (!this.deps.taskDeps) throw new DependencyError('unsupported', 'task dependencies are not enabled');
    return this.deps.taskDeps;
  }

  /** `task` undefined = a task being created (nothing depends on it yet, so no cycle; not started). `others`: its other deps. */
  private checkDependency(projectId: string, task: Task | undefined, dep: DependencyInput, others: readonly DependencyInput[]): void {
    const store = this.depStore();
    if (dep.kind !== 'after' && dep.kind !== 'stack') throw new DependencyError('unknown_dependency', `unknown dependency kind: ${String(dep.kind)}`);
    const target = this.deps.tasks.get(dep.taskId);
    if (!target) throw new DependencyError('unknown_dependency', `task not found: ${dep.taskId}`);
    if (task && closesCycle(store.list(), task.id, target.id)) {
      throw new DependencyError('cycle', `task #${task.seq} cannot depend on #${target.seq}: that would make a dependency cycle`);
    }
    if (dep.kind !== 'stack') return;
    if (target.projectId !== projectId) throw new DependencyError('stack_cross_project', `#${target.seq} belongs to another project; stack works within one repository`);
    if (others.some((d) => d.kind === 'stack')) throw new DependencyError('multiple_stack', 'a task can be stacked on one task only');
    if (task && (task.state !== 'CREATED' || this.runners.has(task.id))) {
      throw new DependencyError('stack_started', `task #${task.seq} has already started; fork #${target.seq} instead (POST /api/tasks/${target.id}/fork)`);
    }
  }

  private storeDependency(taskId: string, dep: DependencyInput, crossEventId?: number): void {
    this.depStore().set(taskId, dep.taskId, dep.kind);
    const deps = this.dependencies(taskId);
    this.record({ type: 'deps_changed', taskId, added: { dependsOn: dep.taskId, kind: dep.kind }, deps, ...(crossEventId !== undefined ? { crossEventId } : {}) }, 'user');
  }

  /** A dependency was added/removed: release held tasks whose dependencies are now met, start queued ones. */
  private depsChanged(): void {
    this.releasePaused();
    this.kick();
  }

  private releasePaused(): void {
    for (const release of [...this.paused.values()]) release();
  }

  /** TaskRunnerHost.pauseGate: hold `taskId` while it waits for a dependency; undefined (no tick) when it does not. */
  private pauseGate(taskId: string, signal: AbortSignal): Promise<void> | undefined {
    const waiting = this.waitingOn(taskId);
    if (waiting.length === 0) return undefined;
    this.record({ type: 'task_paused', taskId, waitingOn: waiting }, 'system');
    return new Promise<void>((resolve, reject) => {
      const done = () => {
        this.paused.delete(taskId);
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        done();
        reject(signal.reason);
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      this.paused.set(taskId, () => {
        if (this.waitingOn(taskId).length > 0) return;
        done();
        this.record({ type: 'task_unpaused', taskId }, 'system');
        resolve();
      });
    });
  }

  /** TaskRunnerHost.stackBase: the last commit (and PR base branch) of the task `taskId` is stacked on. */
  private stackBase(taskId: string): { baseRef: string; baseBranch?: string } | undefined {
    const dep = this.deps.taskDeps?.list({ taskId }).find((d) => d.kind === 'stack');
    const on = dep && this.deps.tasks.get(dep.dependsOn);
    if (!on) return undefined;
    const sha = lastCommitSha(this.deps.audit, on.id) ?? on.baseRef;
    if (!sha) return undefined;
    // Like a fork (D-118, Q13b): the PR goes to the original base branch, not to aidev/<on>.
    const created = this.deps.audit.list({ taskId: on.id }).find((e) => e.type === 'workspace_created')?.payload as { baseBranch?: string } | undefined;
    const baseBranch = created?.baseBranch;
    this.record({ type: 'task_stacked', taskId, on: on.id, onSeq: on.seq, sha, ...(baseBranch ? { baseBranch } : {}) }, 'system');
    return { baseRef: sha, ...(baseBranch ? { baseBranch } : {}) };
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
      sha = lastCommitSha(this.deps.audit, sourceId);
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
      budgetCap: opts.budgetCap !== undefined ? opts.budgetCap : src.budgetCap,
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

  /** B-115: why `taskId` cannot be run again from the start (null = it can). Synchronous; the views show it. */
  rerunCheck(taskId: string): RerunBlocker | null {
    const t = this.deps.tasks.get(taskId);
    if (!t) return 'not_found';
    if (t.kind === 'coordinator') return 'coordinator';
    if (t.state === 'PR_CREATED') return 'finished';
    if (t.state !== 'FAILED' && t.state !== 'STOPPED') return 'not_ended';
    return this.deps.tasks.list({ rerunOf: t.id }).length > 0 ? 'already_rerun' : null;
  }

  /**
   * B-115 (D-185): run an ended session again from the start. The old session is not touched (its branch, worktree and audit
   * stay): a new session is created with the same settings, on the commit the repository is at now, and takes the old one's
   * place — same epic (`parentTaskId`), the same dependencies, and every session that waited for the old one now waits for
   * the new one. Only a FAILED or STOPPED session, once (`already_rerun` names the session that replaced it).
   */
  rerun(taskId: string): Task {
    const old = this.deps.tasks.get(taskId);
    const blocker = this.rerunCheck(taskId);
    if (!old || blocker) {
      const by = old && this.deps.tasks.list({ rerunOf: old.id })[0];
      const why: Record<RerunBlocker, string> = {
        not_found: `task not found: ${taskId}`,
        coordinator: 'an epic cannot be run again; create it again',
        finished: `session #${old?.seq} created its PR; there is nothing to run again`,
        not_ended: `session #${old?.seq} is ${old?.state}; only a failed or stopped session can be run again`,
        already_rerun: `session #${old?.seq} was already run again as session #${by?.seq}`,
      };
      throw new RerunError(blocker ?? 'not_found', why[blocker ?? 'not_found']);
    }
    const run = (): Task => {
      const task = this.createTask(
        {
          projectId: old.projectId,
          description: old.description,
          // The skill as requested (null = Auto), not the one the Decider picked last time.
          skill: old.skill,
          approvePlan: old.approvePlan,
          approvePR: old.approvePR,
          maxIterations: old.maxIterations,
          budgetCap: old.budgetCap,
          implementerProvider: old.implementerProvider,
          implementerModel: old.implementerModel,
          implementerEffort: old.implementerEffort,
          reviewerProvider: old.reviewerProvider,
          reviewerModel: old.reviewerModel,
          reviewerEffort: old.reviewerEffort,
          forkedFrom: old.forkedFrom,
          forkPoint: old.forkPoint,
          flow: old.flow,
          flowDef: old.flowDef,
          parentTaskId: old.parentTaskId,
          rerunOf: old.id,
        },
        { dependsOn: this.dependencies(old.id).map((d) => ({ taskId: d.dependsOn, kind: d.kind })) },
      );
      // Sessions that waited for the old one would wait for ever (a FAILED dependency never becomes PR_CREATED).
      const moved: { taskId: string; seq: number }[] = [];
      for (const d of this.deps.taskDeps?.list({ dependsOn: old.id }) ?? []) {
        const waiting = this.deps.tasks.get(d.taskId);
        if (!waiting || waiting.state === 'PR_CREATED') continue;
        this.depStore().remove(d.taskId, old.id);
        this.record({ type: 'deps_changed', taskId: d.taskId, removed: { dependsOn: old.id, kind: d.kind }, deps: this.dependencies(d.taskId) }, 'user');
        this.storeDependency(d.taskId, { taskId: task.id, kind: d.kind });
        moved.push({ taskId: waiting.id, seq: waiting.seq });
      }
      this.record({ type: 'task_rerun', taskId: old.id, by: task.id, bySeq: task.seq }, 'user');
      this.record({ type: 'task_rerun_of', taskId: task.id, of: old.id, ofSeq: old.seq, moved }, 'user');
      return task;
    };
    const task = this.atomic(run);
    this.depsChanged();
    return task;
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
   * B-059: the user asks to sync a running task onto its base (`POST /api/tasks/:id/sync-base`). The new base is only
   * ever a value the harness just obtained itself, never a ref the agent's worktree can write: the tip of the task's PR
   * base branch fetched from the remote in this call (`Workspace.baseAdvanced`; no remote / fetch error / `fetch:
   * false` → `{advanced: false, reason}`), or — for a task stacked on A (D-137) — A's last commit with a sha in A's
   * audit (`lastCommitSha`), and only while A is neither running nor queued. Not a forward move → `{advanced: false}`.
   * When `from..to` changes test files or `.aidev/**`, nothing is queued unless `confirm` (BaseSyncError
   * `needs_confirmation` with the files). Otherwise the request is queued (`base_sync_requested`) and the runner
   * rebases onto exactly that `to` at its next eligible step boundary (never now, never by the agent). Never fetches on
   * its own (Q13).
   */
  async requestBaseSync(taskId: string, opts: { fetch?: boolean; confirm?: boolean } = {}): Promise<BaseSyncResult> {
    const task = this.deps.tasks.get(taskId);
    if (!task) throw new BaseSyncError('not_found', `task not found: ${taskId}`);
    if (isTerminalState(task.state)) throw new BaseSyncError('terminal', `task is ${task.state}; a finished task is not rebased — fork it instead (POST /api/tasks/${taskId}/fork)`);
    const runner = this.runners.get(taskId);
    const handle = storedHandle(this.deps, task);
    if (!runner?.started || !handle) throw new BaseSyncError('not_running', 'the task is not running (a queued task starts from the current base anyway)');
    if (task.state === 'AWAITING_PR_APPROVAL' || runner.prStarted) throw new BaseSyncError('too_late', 'the task is at its PR step; there is no step boundary left to rebase at — fork it instead');
    const ws = this.deps.workspace;
    if (!ws.baseAdvanced || !ws.rebase || !ws.checkForward || !ws.filesBetween) throw new BaseSyncError('unsupported', 'this workspace cannot rebase');
    const stack = this.deps.taskDeps?.list({ taskId }).find((d) => d.kind === 'stack');
    let adv: { from: string; to: string; branch: string };
    if (stack) {
      const on = stack.dependsOn;
      const branch = `aidev/${on}`;
      if (this.runners.has(on) || this.queue.includes(on)) return { advanced: false, reason: 'stack_base_running', detail: `task ${on} is still running; sync once it has stopped` };
      const to = lastCommitSha(this.deps.audit, on);
      if (!to) return { advanced: false, reason: 'no_commit', detail: `task ${on} has no commit yet` };
      const fwd = await ws.checkForward(handle, to);
      if (fwd !== 'ok') return { advanced: false, reason: fwd === 'diverged' ? 'diverged' : 'up_to_date', ...(fwd === 'unknown_commit' ? { detail: `commit ${to} of task ${on} is not in the repository` } : {}) };
      adv = { from: handle.baseRef, to, branch };
    } else {
      if (opts.fetch === false) return { advanced: false, reason: 'fetch_disabled', detail: 'the new base is only taken from a fresh fetch of the remote' };
      const probe = await ws.baseAdvanced(handle, handle.baseBranch ? { branch: handle.baseBranch } : {});
      if (!probe.advanced) return { advanced: false, reason: probe.reason, ...(probe.detail ? { detail: probe.detail } : {}) };
      adv = { from: probe.from, to: probe.to, branch: probe.branch };
    }
    const files = (await ws.filesBetween(handle, adv.from, adv.to)).filter(baseSyncSensitive);
    if (files.length > 0 && !opts.confirm) {
      throw new BaseSyncError(
        'needs_confirmation',
        `the new base ${adv.to.slice(0, 12)} changes test files or .aidev/** (${files.join(', ')}); its gate baseline would replace the task's — repeat with confirm: true to sync anyway`,
        { ...adv, files },
      );
    }
    if (!this.runners.has(taskId)) throw new BaseSyncError('not_running', 'the task finished while its base was checked');
    const confirmed = files.length > 0 ? { confirmedFiles: files } : {};
    this.baseSyncs.set(taskId, { ...adv, ...confirmed });
    this.record({ type: 'base_sync_requested', taskId, ...adv, ...confirmed }, 'user');
    return { advanced: true, ...adv, ...confirmed };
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
    if (!task || task.kind === 'coordinator' || this.runners.has(taskId) || this.queue.includes(taskId) || this.resuming.has(taskId)) return 'not_resumable_state';
    const history = this.deps.audit.list({ taskId });
    const stages: RecordedGateStage[] = history.filter((e) => e.type === 'gate_results').map((e) => e.payload as RecordedGateStage);
    // The state the task was in when it last ended (the `from` of its last move into a terminal state).
    const lastActiveState = history
      .filter((e) => e.type === 'task_state' && isTerminalState((e.payload as { to: TaskState }).to))
      .map((e) => (e.payload as { from: TaskState }).from)
      .at(-1);
    // B-052: a flow other than `standard` is judged by its own gate steps.
    const blocker = resumeBlocker({ ...task, gateBaseline: this.deps.tasks.getGateBaseline(taskId), lastActiveState }, stages, to, () => taskResumeFlowShape(this.deps, task));
    if (blocker) return blocker;
    // B-059: the review must not continue on a branch whose rebase is unfinished, or whose G1 has not run since.
    if (to === 'REVIEWING') {
      if (openBaseSync(this.deps.audit, taskId)) return 'base_sync_incomplete';
      const rebased = history.findLastIndex((e) => e.type === 'base_rebased');
      if (rebased >= 0 && !history.slice(rebased + 1).some((e) => e.type === 'gate_results' && (e.payload as RecordedGateStage).stage === 'g1')) return 'gates_not_passed';
    }
    return existsSync(task.worktreePath!) ? null : 'no_worktree';
  }

  /**
   * B-116 (D-187): the id of the flow step a resume into IMPLEMENTING starts at, for the task view. undefined for
   * `standard` (its only writing step) and when the flow cannot be read.
   */
  resumeStep(taskId: string): string | undefined {
    const task = this.deps.tasks.get(taskId);
    const shape = task && task.kind !== 'coordinator' ? taskResumeFlowShape(this.deps, task) : undefined;
    if (!shape) return undefined;
    return resumeWriteStep(shape.steps, this.deps.audit.list({ taskId })) ?? shape.steps.findLast(isWriteStep)?.id;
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
    // B-102: the answering turn reads the worktree the resume would reset.
    if (this.endedAsks.has(taskId)) throw new ResumeError('ask_in_progress', `task ${taskId} cannot be resumed while the agent answers a question`);
    const blocker = this.resumeCheck(taskId, opts.from);
    if (blocker) throw new ResumeError(blocker, `task ${taskId} cannot be resumed into ${opts.from}: ${blocker}`);
    await this.checkResumeBudget(task, opts.budgetCap);
    // Guard the awaits below against a second resume of the same task.
    this.resuming.add(taskId);
    try {
      const handle = storedHandle(this.deps, task);
      if (!handle) throw new ResumeError('no_worktree', `task ${taskId} has no stored worktree, branch or base ref`);
      // B-059: an interrupted harness rebase that cannot be matched to "before" or "after" blocks the resume.
      const sync = await baseSyncRecovery(this.deps, task, handle);
      if (sync?.kind === 'unknown') throw new ResumeError('base_sync_incomplete', `task ${taskId} cannot be resumed: ${sync.why}`);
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

  /**
   * B-072: a new cap must be an integer above the tokens the task has used (`invalid_budget_cap`). Without one, a task
   * whose effective cap (task → skill → settings) is already used up is refused `budget_exhausted`, so a resume never
   * starts only to stop again at its first turn boundary.
   */
  private async checkResumeBudget(task: Task, budgetCap: number | undefined): Promise<void> {
    const used = tokensUsedBy(this.deps.audit, task.id);
    if (budgetCap !== undefined) {
      if (!Number.isInteger(budgetCap) || budgetCap <= used) {
        throw new ResumeError('invalid_budget_cap', `budgetCap must be an integer above the ${used} budget token(s) already used`);
      }
      return;
    }
    let skill: Skill | undefined;
    if (task.budgetCap === null && task.resolvedSkill) {
      try {
        skill = await this.deps.skills.get(task.resolvedSkill, task.worktreePath ?? undefined);
      } catch {
        skill = undefined; // the run reports an unreadable skill itself (config_error)
      }
    }
    const cap = effectiveBudgetCap(task, skill, this.config.defaultBudgetCap);
    if (cap !== null && used >= cap) {
      throw new ResumeError('budget_exhausted', `task ${task.id} has used its token budget (${used} of ${cap}); give a higher budgetCap to resume`);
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
    if (opts.budgetCap !== undefined) this.deps.tasks.update(taskId, { budgetCap: opts.budgetCap });
    this.resumes.set(taskId, opts);
    this.queue.push(taskId);
    this.kick();
    return this.deps.tasks.get(taskId)!;
  }

  /**
   * B-106 (D-177): change which approvals a task asks for after it was created. The approval step reads the stored flags
   * when it is reached, so this works for a queued or running session; a step already passed is not asked again.
   * - A session: ApprovalsError `finished` once it created its PR; `waiting` when the patch turns off the approval it waits
   *   for right now (approve or reject that one instead).
   * - A coordinator: its flags are the default of the sessions of its later splits. With `children`, every session of the
   *   epic that has not created its PR gets the patch too; one that cannot take a flag is listed in `skipped`, not an error.
   * Each changed task gets an `approvals_changed` event (actor `user`); nothing is recorded when nothing changes.
   */
  setApprovals(taskId: string, patch: ApprovalsPatch, opts: { children?: boolean } = {}): { task: Task; changed: string[]; skipped: ApprovalsSkipped[] } {
    const task = this.deps.tasks.get(taskId);
    if (!task) throw new ApprovalsError('not_found', `task not found: ${taskId}`);
    const changed: string[] = [];
    const skipped: ApprovalsSkipped[] = [];
    /** Why `t` cannot take the patch as a whole (`finished`) or one flag of it (`waiting`); undefined = it can. */
    const blocked = (t: Task): { reason: ApprovalsSkipped['reason']; flag?: keyof ApprovalsPatch } | undefined => {
      if (t.kind === 'coordinator') return undefined;
      if (t.state === 'PR_CREATED') return { reason: 'finished' };
      if (t.state === 'AWAITING_PLAN_APPROVAL' && patch.approvePlan === false && t.approvePlan) return { reason: 'waiting', flag: 'approvePlan' };
      if (t.state === 'AWAITING_PR_APPROVAL' && patch.approvePR === false && t.approvePR) return { reason: 'waiting', flag: 'approvePR' };
      return undefined;
    };
    const apply = (t: Task, p: ApprovalsPatch, epicTaskId?: string): void => {
      const next = { approvePlan: p.approvePlan ?? t.approvePlan, approvePR: p.approvePR ?? t.approvePR };
      if (next.approvePlan === t.approvePlan && next.approvePR === t.approvePR) return;
      this.deps.tasks.update(t.id, next);
      changed.push(t.id);
      this.record({ type: 'approvals_changed', taskId: t.id, ...next, previous: { approvePlan: t.approvePlan, approvePR: t.approvePR }, ...(epicTaskId ? { epicTaskId } : {}) }, 'user');
    };
    const own = blocked(task);
    if (own?.reason === 'finished') throw new ApprovalsError('finished', `session #${task.seq} has created its PR; there is nothing left to approve`);
    if (own) throw new ApprovalsError('waiting', `session #${task.seq} is waiting for this approval now; approve or reject it instead`);
    this.atomic(() => {
      const epic = task.kind === 'coordinator' && opts.children ? task.id : undefined;
      apply(task, patch, epic);
      if (!epic) return;
      for (const child of this.children(task.id).sort((a, b) => a.seq - b.seq)) {
        const b = blocked(child);
        if (b) skipped.push({ taskId: child.id, reason: b.reason });
        if (b?.reason === 'finished') continue;
        // A session waiting for one approval still takes the other flag.
        apply(child, b?.flag ? { ...patch, [b.flag]: undefined } : patch, epic);
      }
    });
    return { task: this.deps.tasks.get(taskId)!, changed, skipped };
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

  /**
   * B-102 (D-176): send the finished change back to the agent at the PR approval. `comment` says what to change; the last
   * writing step runs again with it, then gates, review and the PR approval again. The task does not end.
   */
  requestPRChanges(taskId: string, comment: string): void {
    const text = comment.trim();
    if (!text) throw new Error('say what the agent should change');
    if (text.length > MAX_RESUME_NOTE_CHARS) throw new Error(`the change request is longer than ${MAX_RESUME_NOTE_CHARS} characters`);
    this.decide(taskId, 'pr', { approved: false, changes: redactSecrets(text) });
  }

  /** D-04: task → STOPPED, branch/worktree kept. */
  rejectPR(taskId: string, comment?: string): void {
    this.decide(taskId, 'pr', { approved: false, comment });
  }

  /**
   * B-102 (D-172): ask the agent of a task a question while it waits for a plan / PR approval; resolves with the answer.
   * Nothing about the task changes. Throws AskError (`not_waiting`, `ask_in_progress`, `limit`, `budget`, or why no answer came).
   */
  ask(taskId: string, question: string): Promise<{ askId: number; answer: string }> {
    const runner = this.runners.get(taskId);
    if (runner) return runner.ask(question);
    return this.askEnded(taskId, question);
  }

  /**
   * B-102 (D-174): ask the coordinator about one of its open proposals; resolves with the answer. The proposal stays open and
   * unchanged. Throws AskError: `not_found`, `not_waiting` (decided already, or the coordinator ended), `coordinator_busy`
   * (it is in a turn), `ask_in_progress`, `limit`, `budget`, or why no answer came.
   */
  askProposal(id: number, question: string): Promise<{ askId: number; answer: string; taskId: string }> {
    const p = this.deps.proposals?.get(id);
    if (!p) return Promise.reject(new AskError('not_found', `proposal not found: ${id}`));
    if (p.status !== 'open') return Promise.reject(new AskError('not_waiting', `proposal ${id} is already ${p.status}`));
    const runner = this.runners.get(p.coordinatorTaskId);
    if (!runner || this.shuttingDown) return Promise.reject(new AskError('not_waiting', `the coordinator of proposal ${id} is not running`));
    return runner.askProposal(p, question).then((r) => ({ ...r, taskId: p.coordinatorTaskId }));
  }

  /**
   * B-102 (D-173): a question about a session that ended FAILED / STOPPED. It is not a run: it takes no `maxParallel` slot
   * (only a turn slot of the provider), changes no state, and a resume is refused while the agent answers.
   */
  private async askEnded(taskId: string, question: string): Promise<{ askId: number; answer: string }> {
    const task = this.deps.tasks.get(taskId);
    if (this.shuttingDown || !task || (task.state !== 'FAILED' && task.state !== 'STOPPED') || this.resumes.has(taskId) || this.resuming.has(taskId)) {
      throw new AskError('not_waiting', `task ${taskId} is not waiting for an approval and has not ended FAILED / STOPPED`);
    }
    if (this.endedAsks.has(taskId)) throw new AskError('ask_in_progress', 'the agent is still answering the previous question');
    const runner = new TaskRunner(this.host, taskId);
    this.endedAsks.set(taskId, runner);
    try {
      return await runner.askEnded(question, endedAskCount(this.deps.audit.list({ taskId })));
    } finally {
      this.endedAsks.delete(taskId);
    }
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

  /**
   * Resolves when no task is running and nothing queued can start: the queue is empty or holds only tasks waiting
   * for a dependency (B-058); after shutdown(), when no task is running.
   */
  whenIdle(): Promise<void> {
    if (this.runners.size === 0 && (this.shuttingDown || this.queue.every((id) => this.waitingOn(id).length > 0))) return Promise.resolve();
    return new Promise((res) => this.idleWaiters.push(res));
  }

  /**
   * Server shutdown (D-86): stop starting queued tasks, abort every running task and dispose its gate
   * session (killing gate process trees) WITHOUT recording a terminal state, so `recover()` marks it
   * `interrupted` on the next start (D-07). Runs are shut down concurrently; resolves once all have unwound.
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const r of this.endedAsks.values()) r.abort(new Error('orchestrator shutdown'));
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

  /** B-072: change the app-wide default token cap (Settings screen; null = none); applies at the next turn boundary. */
  setDefaultBudgetCap(n: number | null): void {
    if (n !== null && (!Number.isInteger(n) || n < 1)) throw new Error('budgetCap must be an integer >= 1');
    this.config.defaultBudgetCap = n;
  }

  // ---------------------------------------------------------------- queue

  /**
   * Start queued tasks while a slot is free (B-025): each time the first queued task whose project runs
   * fewer than `maxPerProject` tasks (B-026). Wakes whenIdle() waiters once nothing runs; emits slots_changed.
   */
  private kick(): void {
    if (this.kickHold > 0) return; // B-063: a split is being created; its caller kicks afterwards
    while (!this.shuttingDown && this.slotsInUse() < this.config.maxParallel) {
      // B-091 (D-164): a coordinator waiting to run its next turn goes before every queued task, so an epic never starves.
      const asking = this.slotRequests.shift();
      if (asking !== undefined) {
        this.coordinators.get(asking)?.grant?.();
        continue;
      }
      // B-058: a task waiting for a dependency stays queued without holding back the tasks behind it.
      // B-064: a coordinator holds a maxParallel slot (only during a turn, B-091) but never a project slot (it never writes).
      const i = this.queue.findIndex((id) => {
        const t = this.deps.tasks.get(id);
        return (t === undefined || t.kind === 'coordinator' || this.projectRunning(t.projectId) < this.config.maxPerProject) && this.waitingOn(id).length === 0;
      });
      if (i < 0) break;
      const [taskId] = this.queue.splice(i, 1);
      this.start(taskId!);
    }
    this.emitSlots();
    if (this.runners.size === 0 && (this.shuttingDown || this.queue.every((id) => this.waitingOn(id).length > 0))) {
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
    if (last && last.running === now.running && last.max === now.max && last.queued === now.queued && last.waiting === now.waiting) return;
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
    const started = this.deps.tasks.get(taskId);
    if (started && started.kind !== 'coordinator') this.runProjects.set(taskId, started.projectId);
    if (started?.kind === 'coordinator') this.coordinators.set(taskId, { dirty: false, slot: 'held' });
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
        const c = this.coordinators.get(taskId);
        if (c?.timer) clearTimeout(c.timer);
        this.coordinators.delete(taskId);
        const asked = this.slotRequests.indexOf(taskId);
        if (asked >= 0) this.slotRequests.splice(asked, 1);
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

  /**
   * D-163: a coordinator that ended (any end reason: turn cap, budget, stop, sign-off, failure, restart) leaves no proposal
   * open — each one still open is rejected ("coordinator ended"), audited like any rejection. Never throws.
   */
  private closeProposalsOf(taskId: string): void {
    const store = this.deps.proposals;
    if (!store || this.deps.tasks.get(taskId)?.kind !== 'coordinator') return;
    for (const p of store.list({ coordinatorTaskId: taskId, status: ['open'] })) {
      try {
        this.rejectProposal(p.id, COORDINATOR_ENDED_REJECT_REASON, true);
      } catch {
        // best effort: the proposal may have been decided meanwhile
      }
    }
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
    if (body.type === 'task_finished') {
      this.baseSyncs.delete(body.taskId); // B-059: a sync not applied by the end is dropped
      this.closeProposalsOf(body.taskId);
    }
    // B-058: a task reaching PR_CREATED releases held tasks that waited only for it (queued ones start once its run ends).
    if (body.type === 'task_state' && body.to === 'PR_CREATED' && this.paused.size > 0) this.releasePaused();
    // B-107 (D-178): only a session that ended (PR created, failed, stopped) gives its coordinator something to react to.
    if (body.type === 'task_state' && isTerminalState(body.to)) this.childChanged(body.taskId);
    // B-092: a coordinator waiting at its turn cap ends once its last open proposal is decided.
    if (body.type === 'proposal_decided' && body.taskId === body.coordinatorTaskId) {
      const c = this.coordinators.get(body.taskId);
      if (c?.decided && !this.hasOpenProposals(body.taskId)) c.decided();
      // D-164: waiting between turns, the decision left nothing to react to (no open proposal, every child ended): it ends.
      else if (c?.wake && this.coordinatorSettled(body.taskId)) c.wake('settled');
      // Woken already, its next turn waits for a slot: skip that turn once the slot is granted (coordinatorTakeSlot).
      else if (c && c.slot !== 'held' && this.coordinatorSettled(body.taskId)) c.settleOnGrant = true;
    }
    // After the listeners, so they see the commit's `diff` before any `overlap_detected` it causes.
    if (this.overlaps) {
      try {
        this.overlaps.observe(body);
      } catch {
        // detection is advisory (B-057): it must never break the run
      }
    }
    if (this.handoffs) {
      try {
        this.handoffs.observe(body);
      } catch {
        // advisory too (B-060)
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
