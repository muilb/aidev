import { existsSync } from 'node:fs';
import type { AuditLog } from '../audit/auditLog.js';
import type { ProjectStore, Task, TaskStore } from '../db/stores.js';
import type { Decider, FindingResolution, SkillChoice } from '../decider/types.js';
import type { GateResult, GateRunner, GateSession, GateStage, GateStageInput } from '../gates/types.js';
import { MODEL_PREFIX } from '../providers/errors.js';
import { isBlockedToolCall } from '../providers/g0.js';
import type { AgentPhase } from '../providers/phase.js';
import type { AgentEvent, AgentProvider } from '../providers/types.js';
import type { Skill, SkillRegistry } from '../skills/types.js';
import type { Actor, EndReason, Finding, ReviewResult, TaskState } from '../types.js';
import { isTerminalState } from '../types.js';
import type { DiffResult, Workspace, WorkspaceHandle } from '../workspace/types.js';
import type { AgentRole, OrchestratorEventBody, ResumeAgentOverride, UsageTotals } from './events.js';
import { implementerProviderError, type ResolveProvider } from './agentProviders.js';
import { findingSetKey, gateFindings, lastRoundFindings } from './findings.js';
import { implementPrompt, planPrompt, reviewPrompt, reviewRetryPrompt, truncateText } from './prompts.js';
import { parseReview } from './review.js';
import { assertTransition, canResume, type ResumeState } from './stateMachine.js';

/** Collaborators, all behind interfaces so real implementations can be swapped in (M2–M6). */
export interface TaskRunnerDeps {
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

/** The part of the orchestrator config a run reads (all defaults already applied). */
export interface TaskRunnerConfig {
  /** Used when neither the task nor gates.yaml sets max_iterations. Read when the run starts. */
  maxIterations: number;
  /** Per agent turn (D-18). */
  agentTimeoutMs: number;
  /** How many times a stage is re-run while a gate reports env_error (D-03). */
  gateEnvRetries: number;
  /** Cap for a patch stored in audit events or embedded in prompts / Decider calls. */
  maxPatchChars: number;
}

/**
 * What a TaskRunner gets from its owner (the Orchestrator): the shared collaborators and config, the one
 * place that writes the audit log and notifies subscribers, and whether the owner is shutting down (D-86).
 * The runner never reaches back into the queue or other runners.
 */
export interface TaskRunnerHost {
  readonly deps: TaskRunnerDeps;
  /** Live object: a later change of `maxIterations` applies to runs that start afterwards. */
  readonly config: Readonly<TaskRunnerConfig>;
  /** Append to the audit log and emit to subscribers. */
  record(body: OrchestratorEventBody, actor: Actor): void;
  isShuttingDown(): boolean;
  /**
   * Wait for a free agent-turn slot of `providerId` (B-026, per-vendor concurrency). Resolves with the
   * release function; rejects with `signal.reason` when the signal aborts while waiting.
   */
  acquireAgentSlot(providerId: string, signal: AbortSignal): Promise<() => void>;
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

/** The round's committed diff (B-050): the full result for gates, the capped patch for prompts and the Decider. */
interface RoundDiff {
  diff: DiffResult;
  patch: string;
}

/**
 * A failed step (B-050). `next` is where the current behaviour goes: `implement` = a failed round (the findings
 * go to the implementer; stuck / max_iterations are the coordinator's), `plan` = re-plan with `feedback`,
 * `end` = the task ends with `end`. A step never moves on to another step by itself.
 */
export interface StepFail {
  ok: false;
  findings: Finding[];
  next: 'implement' | 'plan' | 'end';
  end?: { state: 'FAILED' | 'STOPPED'; reason: EndReason; detail?: string };
  feedback?: string;
  /** Review findings left open for the next VERIFYING_FINDINGS (D-25); undefined = unchanged. */
  openReviewFindings?: Finding[];
}

/** Result of a step function (B-050): pass (with the step's output) or a typed failure. */
export type StepResult<T extends object = object> = ({ ok: true } & T) | StepFail;

/** State of a gate stage (D-121b). */
const STAGE_STATE: Record<GateStage, TaskState> = { plan: 'G_PLAN', g1: 'G1', g2: 'G2', g3: 'G3', g4: 'G4' };

interface PendingApproval {
  taskId: string;
  kind: ApprovalKind;
  resolve: (d: ApprovalDecision) => void;
}

/**
 * Model/effort of a role for one turn (B-031): the task's own value, else the skill's `agents.<role>`. The skill's
 * values apply only to the provider they were written for: its own `provider`, or (when it names none) the default
 * provider, i.e. only if the task did not pick another one.
 */
function skillAwareAgent(ctx: RunContext, role: AgentRole, providerId: string): { model?: string; effort?: string } {
  const t = ctx.task;
  const [taskProvider, taskModel, taskEffort] = role === 'implementer' ? [t.implementerProvider, t.implementerModel, t.implementerEffort] : [t.reviewerProvider, t.reviewerModel, t.reviewerEffort];
  const sk = ctx.skill?.agents?.[role];
  const skillApplies = sk !== undefined && (sk.provider ?? (taskProvider ? undefined : providerId)) === providerId;
  return { model: taskModel ?? (skillApplies ? sk.model : undefined) ?? undefined, effort: taskEffort ?? (skillApplies ? sk.effort : undefined) ?? undefined };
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

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * REVIEWING reviews HEAD without re-running G1/G2, so HEAD must be the commit those gates passed on
 * (the last `commit` event with a sha) and the branch must still differ from baseRef (B-019 review).
 * Returns null when the workspace cannot report HEAD (optional `Workspace.head`).
 */
export async function reviewTargetBlocker(deps: Pick<TaskRunnerDeps, 'audit' | 'workspace'>, taskId: string, handle: WorkspaceHandle, signal?: AbortSignal): Promise<'head_changed' | 'empty_diff' | null> {
  const ws = deps.workspace;
  const expected = deps.audit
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
export function storedHandle(deps: Pick<TaskRunnerDeps, 'audit' | 'projects'>, task: Task): WorkspaceHandle | undefined {
  const project = deps.projects.get(task.projectId);
  if (!project || !task.worktreePath || !task.branch || !task.baseRef) return undefined;
  const created = deps.audit.list({ taskId: task.id }).find((e) => e.type === 'workspace_created')?.payload as { baseBranch?: string } | undefined;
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
function baseBranchOf(deps: Pick<TaskRunnerDeps, 'audit'>, taskId: string): { baseBranch?: string } {
  const created = deps.audit.list({ taskId }).find((e) => e.type === 'workspace_created')?.payload as { baseBranch?: string } | undefined;
  return created?.baseBranch ? { baseBranch: created.baseBranch } : {};
}

/** The vendor of the task's last reviewer turn (audit `providerId`), if any. */
export function lastReviewerProvider(deps: Pick<TaskRunnerDeps, 'audit'>, taskId: string): string | undefined {
  return deps.audit
    .list({ taskId })
    .filter((e) => e.type === 'agent_prompt' && (e.payload as { role?: string }).role === 'reviewer')
    .map((e) => (e.payload as { providerId: string }).providerId)
    .at(-1);
}

/**
 * One run of one task through the SPEC §4 state machine: a fresh run from CREATED, or a resumed run
 * (B-019). Owns the run context, the task's stop signal and its pending approval; every step is written
 * through `host.record`. Created by the Orchestrator, which decides when a run starts (queue, D-06).
 */
export class TaskRunner {
  private readonly stop = new AbortController();
  private ctx?: RunContext;
  private pending?: PendingApproval;
  private readonly deps: TaskRunnerDeps;
  private readonly config: Readonly<TaskRunnerConfig>;

  constructor(
    private readonly host: TaskRunnerHost,
    readonly taskId: string,
  ) {
    this.deps = host.deps;
    this.config = host.config;
  }

  // ---------------------------------------------------------------- used by the owner

  /** The run context exists (run() got past its first checks). */
  get started(): boolean {
    return this.ctx !== undefined;
  }

  /** PR creation has begun: from then on the task is neither stopped (D-41) nor aborted by shutdown (D-92). */
  get prStarted(): boolean {
    return this.ctx?.prStarted === true;
  }

  /** Abort the run (user stop, shutdown). What the run records depends on the owner's `isShuttingDown()`. */
  abort(reason: Error): void {
    this.stop.abort(reason);
  }

  /** The approval this run is waiting for, if any. */
  pendingApproval(): { taskId: string; kind: ApprovalKind } | undefined {
    return this.pending && { taskId: this.pending.taskId, kind: this.pending.kind };
  }

  /** Answer the pending approval of `kind`; false (nothing recorded) when the run is not waiting for it. */
  decide(kind: ApprovalKind, decision: ApprovalDecision): boolean {
    const p = this.pending;
    if (!p || p.kind !== kind) return false;
    this.record({ type: 'approval', taskId: this.taskId, kind, approved: decision.approved, comment: decision.comment }, 'user');
    p.resolve(decision);
    return true;
  }

  // ---------------------------------------------------------------- run

  /**
   * Run the task to a terminal state (or, on shutdown, leave it where it is, D-86). `resume` set: the task
   * is FAILED|STOPPED and continues from `resume.from`; otherwise it must be CREATED.
   */
  async run(resume?: ResumeOptions): Promise<void> {
    const { taskId, stop } = this;
    const task = this.deps.tasks.get(taskId);
    if (!task || (resume ? !canResume(task.state, resume.from) : task.state !== 'CREATED')) return;
    const ctx: RunContext = {
      task,
      state: task.state,
      // D-24: a resumed task keeps counting from its stored iteration.
      iteration: resume ? task.iteration : 0,
      stop,
      usage: { implementer: { inputTokens: 0, outputTokens: 0 }, reviewer: { inputTokens: 0, outputTokens: 0 } },
    };
    this.ctx = ctx;
    let end: TaskEnd | undefined;
    try {
      await (resume ? this.resumeTask(ctx, resume) : this.runTask(ctx));
    } catch (e) {
      // D-86: on shutdown leave the task in its current state; recover() marks it interrupted.
      if (this.host.isShuttingDown()) return; // `finally` below still releases the gate session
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
      await this.disposeGates();
    }
    if (this.host.isShuttingDown() && !isTerminalState(ctx.state)) return;
    this.record(
      { type: 'task_finished', taskId, state: ctx.state, reason: end?.reason, detail: end?.detail, iterations: ctx.iteration, usage: ctx.usage },
      'system',
    );
    ctx.finished = true;
  }

  /** Release the gate session (kills gate process trees); once. A no-op before the gates exist. */
  async disposeGates(): Promise<void> {
    const ctx = this.ctx;
    if (!ctx || ctx.gatesDisposed || !ctx.gates) return;
    ctx.gatesDisposed = true;
    try {
      await ctx.gates.dispose?.();
    } catch {
      // best effort
    }
  }

  /** Last resort when run() itself threw (e.g. the DB write of the terminal state failed): force FAILED. */
  forceFail(e: unknown): void {
    const { taskId } = this;
    const detail = `unexpected orchestrator error: ${errorMessage(e)}`;
    try {
      const t = this.deps.tasks.get(taskId);
      if (t && !isTerminalState(t.state)) {
        this.deps.tasks.update(taskId, { state: 'FAILED', endReason: 'internal_error', endDetail: detail });
        this.record({ type: 'task_state', taskId, from: t.state, to: 'FAILED', iteration: t.iteration, reason: 'internal_error', detail }, 'system');
      }
      if (!this.ctx?.finished) {
        const ctx = this.ctx;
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

  // ---------------------------------------------------------------- standard coordinator

  /** The run context of the current run; the step functions read it instead of taking it as a parameter. */
  private get rc(): RunContext {
    if (!this.ctx) throw new Error('TaskRunner: no run context');
    return this.ctx;
  }

  /** Throw the terminal end a failed step asks for. */
  private endWith(f: StepFail): never {
    const end = f.end ?? { state: 'FAILED', reason: 'internal_error', detail: `step failed with next=${f.next}` };
    throw new TaskEnd(end.state, end.reason, end.detail);
  }

  /** Workspace, skill, gate session and iteration cap of a fresh run; then PLANNING → G_PLAN → [AWAITING_PLAN_APPROVAL] and the loop. */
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
    const forkBase = source ? { baseRef: task.forkPoint!, ...baseBranchOf(deps, source.id) } : {};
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
    const maxIterations = task.maxIterations ?? ctx.skill?.maxIterations ?? gates.loop.maxIterations ?? config.maxIterations;
    this.checkStopped(ctx);

    // ---- PLANNING → G_PLAN → [AWAITING_PLAN_APPROVAL]; a rejected plan re-plans with the comment (not a round, D-24).
    let plan = '';
    let feedback: string | undefined;
    for (;;) {
      const planned = await this.stepPlan({ feedback, forkedFrom: source?.seq });
      if (!planned.ok) this.endWith(planned);
      plan = planned.plan;
      const approval = await this.stepApproval('plan');
      if (approval.ok) break;
      if (approval.next !== 'plan') this.endWith(approval);
      feedback = approval.feedback;
    }

    await this.runLoop(plan, maxIterations);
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
      const used = lastReviewerProvider(deps, stored.id);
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

    const stub = storedHandle(deps, stored);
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
      const target = await this.collab(ctx, 'workspace_error', () => reviewTargetBlocker(deps, stored.id, handle, signal));
      if (target) throw new TaskEnd('FAILED', 'workspace_error', `cannot resume into REVIEWING: ${target === 'head_changed' ? 'HEAD is not the last gated commit' : 'the task branch has no changes'}`);
    }

    // The skill actually used by the first run (D-39); the Decider is not asked again.
    if (stored.resolvedSkill) {
      ctx.skill = await this.collab(ctx, 'config_error', () => deps.skills.get(stored.resolvedSkill!, ctx.handle?.cwd));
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
    let maxIterations = deps.tasks.get(stored.id)?.maxIterations ?? ctx.skill?.maxIterations ?? gates.loop.maxIterations ?? config.maxIterations;
    // An exhausted cap would end the very next round: resuming into IMPLEMENTING grants one more round.
    if (opts.from === 'IMPLEMENTING') maxIterations = Math.max(maxIterations, ctx.iteration + 1);
    this.checkStopped(ctx);
    await this.runLoop(stored.plan ?? '', maxIterations, opts.from, opts.note);
  }

  /**
   * The `standard` coordinator (B-050; B-051 replaces it with the flow interpreter): the steps in the fixed
   * SPEC §4 order IMPLEMENTING → G1 → G2 → [VERIFYING_FINDINGS] → REVIEWING → G3 → G4, round counting,
   * stuck / max_iterations (D-09, D-24), then [AWAITING_PR_APPROVAL] → PR_CREATED.
   * `resumeAt: 'REVIEWING'` (B-019): the first round skips implementing and G1/G2 and starts at the review.
   */
  private async runLoop(plan: string, maxIterations: number, resumeAt?: ResumeState, note?: string): Promise<void> {
    const ctx = this.rc;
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
      const last = lastRoundFindings(this.deps.audit.list({ taskId: ctx.task.id }), ctx.iteration);
      findings = last.findings;
      openReviewFindings = last.open;
    }
    for (;;) {
      // Resumed at REVIEWING: no implement step this round; the committed diff is reviewed as is.
      let round: StepResult<RoundDiff>;
      if (reviewOnly) round = await this.roundDiff(true);
      else {
        const guidance = note;
        note = undefined; // first implement round after the resume only
        round = await this.stepImplement({ plan, findings, note: guidance, alreadyImplementing: enteredImplementing });
        enteredImplementing = false;
      }
      const outcome = round.ok ? await this.checkRound(plan, round, openReviewFindings, reviewOnly) : round;
      reviewOnly = false;
      if (outcome.ok) break;
      if (outcome.next !== 'implement') this.endWith(outcome);
      if (outcome.openReviewFindings) openReviewFindings = outcome.openReviewFindings;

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

    const approval = await this.stepApproval('pr');
    if (!approval.ok) this.endWith(approval);
    await this.stepPr({ plan });
  }

  /** Gates + review of one round in the fixed `standard` order; the first failing step ends the round. */
  private async checkRound(plan: string, round: RoundDiff, openReviewFindings: Finding[], reviewOnly: boolean): Promise<StepResult> {
    for (const stage of reviewOnly ? [] : (['g1', 'g2'] as const)) {
      const gate = await this.stepGate(stage, { plan, diff: round.diff });
      if (!gate.ok) return gate;
    }
    const reviewed = await this.stepReview({ plan, patch: round.patch, openReviewFindings });
    if (!reviewed.ok) return reviewed;
    const g3 = await this.stepGate('g3', { review: reviewed.review, plan });
    if (!g3.ok) return g3;
    return this.stepGate('g4', { diff: round.diff, plan });
  }

  // ---------------------------------------------------------------- step functions (one per flow step kind, D-123)

  /**
   * `plan` step (+ its `plan` gate): PLANNING → planner turn → stored plan → G_PLAN. A failed G_PLAN asks to end
   * the task FAILED `plan_gate_failed`; it never re-plans (D-22). `forkedFrom`: seq of the fork source (B-023).
   */
  private async stepPlan(input: { feedback?: string; forkedFrom?: number }): Promise<StepResult<{ plan: string }>> {
    const ctx = this.rc;
    const { task } = ctx;
    if (ctx.state !== 'PLANNING') this.transition(ctx, 'PLANNING');
    const description = input.forkedFrom !== undefined ? `${forkNote(input.forkedFrom, task.forkPoint!)}\n\n${task.description}` : task.description;
    const plan = (await this.runAgent(ctx, 'implementer', 'plan', planPrompt({ task: description, skill: ctx.skill, feedback: input.feedback }))).finalText.trim();
    this.deps.tasks.update(task.id, { plan });
    const gate = await this.stepGate('plan', { plan });
    return gate.ok ? { ok: true, plan } : gate;
  }

  /**
   * `approval` step: pauses only when the task enables approvePlan / approvePR, else passes at once.
   * Rejected plan → `next: 'plan'` with the comment as feedback; rejected PR → end STOPPED `pr_rejected`.
   */
  private async stepApproval(point: ApprovalKind): Promise<StepResult> {
    const ctx = this.rc;
    if (!(point === 'plan' ? ctx.task.approvePlan : ctx.task.approvePR)) return { ok: true };
    this.transition(ctx, point === 'plan' ? 'AWAITING_PLAN_APPROVAL' : 'AWAITING_PR_APPROVAL');
    const d = await this.waitForApproval(ctx, point);
    if (d.approved) return { ok: true };
    if (point === 'plan') return { ok: false, findings: [], next: 'plan', feedback: d.comment?.trim() || 'The plan was rejected. Propose a different plan.' };
    return { ok: false, findings: [], next: 'end', end: { state: 'STOPPED', reason: 'pr_rejected', detail: d.comment } };
  }

  /**
   * `implement` step = one round (D-24, D-121a): iteration + 1, IMPLEMENTING (not recorded again when the resume
   * already moved there, B-020), implementer turn with the previous round's findings (+ the resume note), commit,
   * then the round's diff (`roundDiff`; an empty diff fails the round, D-84).
   */
  private async stepImplement(input: { plan: string; findings: Finding[]; note?: string; alreadyImplementing?: boolean }): Promise<StepResult<RoundDiff>> {
    const ctx = this.rc;
    const { deps } = this;
    const { task } = ctx;
    const handle = ctx.handle!;
    ctx.iteration++;
    if (!input.alreadyImplementing) this.transition(ctx, 'IMPLEMENTING');
    await this.runAgent(
      ctx,
      'implementer',
      'implement',
      implementPrompt({ task: task.description, plan: input.plan, iteration: ctx.iteration, skill: ctx.skill, findings: input.findings, note: input.note }),
    );
    const { sha } = await this.collab(ctx, 'workspace_error', () =>
      deps.workspace.commit(handle, `aidev(${task.id}): iteration ${ctx.iteration}`, { signal: ctx.stop.signal }),
    );
    this.record({ type: 'commit', taskId: task.id, iteration: ctx.iteration, sha }, 'system');
    return this.roundDiff(false);
  }

  /**
   * The committed diff (baseRef..HEAD) of the round, recorded once. It is fixed for the rest of the round: gate
   * artifacts are restored away and never committed (D-85), the reviewer is read-only. Empty → a failed round
   * "no changes were made" (D-84); at a resume into REVIEWING (`reviewOnly`) the task ends instead, since
   * REVIEWING → IMPLEMENTING is not a valid move.
   */
  private async roundDiff(reviewOnly: boolean): Promise<StepResult<RoundDiff>> {
    const ctx = this.rc;
    const diff: DiffResult = await this.collab(ctx, 'workspace_error', () => this.deps.workspace.diff(ctx.handle!, { signal: ctx.stop.signal }));
    const capped = truncateText(diff.patch, this.config.maxPatchChars);
    this.record(
      { type: 'diff', taskId: ctx.task.id, iteration: ctx.iteration, diff: { ...diff, patch: capped.text }, truncated: capped.truncated },
      'system',
    );
    if (diff.files.length === 0 && diff.patch.trim() === '') {
      if (reviewOnly) throw new TaskEnd('FAILED', 'workspace_error', 'cannot resume into REVIEWING: the task branch has no changes');
      return { ok: false, findings: [{ file: '', line: 0, severity: 'major', message: 'no changes were made', source: 'aidev' }], next: 'implement' };
    }
    return { ok: true, diff, patch: capped.text };
  }

  /**
   * `gate` step of one stage: plan → G_PLAN, g1 → G1, g2 → G2, g3 (`verdict`) → G3, g4 (`diff-size`) → G4.
   * env_error re-runs the stage (D-21, D-03; terminal when the retries run out). D-91: the worktree is restored
   * once per round, after G2 or after a failed G1. Fail: the failed gates' findings (G3: the review's findings
   * when it has any, which also stay open for VERIFYING_FINDINGS; G4 clears the open review findings); a failed
   * G_PLAN ends the task (D-22), any other stage goes back to `implement`.
   */
  private async stepGate(stage: GateStage, input: Pick<GateStageInput, 'plan' | 'review' | 'diff'>): Promise<StepResult> {
    const ctx = this.rc;
    this.transition(ctx, STAGE_STATE[stage]);
    const results = await this.runGateStage(ctx, ctx.gates!, stage, input);
    const failed = results.some((r) => r.status === 'fail');
    if (failed && stage === 'plan') {
      const findings = this.gateFindings(results);
      return { ok: false, findings, next: 'end', end: { state: 'FAILED', reason: 'plan_gate_failed', detail: findings.map((f) => f.message).join('; ') } };
    }
    if ((failed && stage === 'g1') || stage === 'g2') await this.restoreWorktree(ctx, stage);
    if (!failed) return { ok: true };
    if (stage === 'g3') {
      const review = input.review!;
      return { ok: false, findings: review.findings.length > 0 ? review.findings : this.gateFindings(results), next: 'implement', openReviewFindings: review.findings };
    }
    return { ok: false, findings: this.gateFindings(results), next: 'implement', ...(stage === 'g4' ? { openReviewFindings: [] } : {}) };
  }

  /**
   * `review` step: first VERIFYING_FINDINGS when the previous review left open findings (D-25, SPEC §6.2; the
   * unresolved ones fail the round and stay open, D-05), then REVIEWING: reviewer turn, unparsable JSON retried
   * once then FAILED (SPEC §4), and a "fail" verdict without findings gets a synthetic major finding (D-36).
   * Passing means "reviewed": the verdict itself is judged by the following G3 (`verdict`) gate.
   */
  private async stepReview(input: { plan: string; patch: string; openReviewFindings: Finding[] }): Promise<StepResult<{ review: ReviewResult }>> {
    const ctx = this.rc;
    if (input.openReviewFindings.length > 0) {
      this.transition(ctx, 'VERIFYING_FINDINGS');
      const unresolved: Finding[] = [];
      for (const finding of input.openReviewFindings) {
        const resolution = await this.checkFinding(ctx, finding, input.patch);
        this.record(
          { type: 'finding_check', taskId: ctx.task.id, iteration: ctx.iteration, finding, resolution },
          resolution.source === 'jev' ? 'jev' : 'system',
        );
        if (!resolution.resolved) unresolved.push(finding);
      }
      this.checkStopped(ctx);
      // D-05: returning to the implementer still counts as an iteration.
      if (unresolved.length > 0) return { ok: false, findings: unresolved, next: 'implement', openReviewFindings: unresolved };
    }

    if (ctx.state !== 'REVIEWING') this.transition(ctx, 'REVIEWING');
    const review = await this.runReview(ctx, input.plan, input.patch);
    // D-36: a "fail" verdict without findings must not slip through the threshold-based G3.
    if (review.verdict === 'fail' && review.findings.length === 0) {
      review.findings.push({ id: 'F0', file: '', line: 0, severity: 'major', message: 'reviewer verdict fail without findings', source: 'review' });
    }
    return { ok: true, review };
  }

  /** `pr` step: restore the worktree, last stop check (D-41), create the PR, PR_CREATED. Errors end FAILED `pr_error`. */
  private async stepPr(input: { plan: string }): Promise<StepResult> {
    const ctx = this.rc;
    const { deps } = this;
    const { task } = ctx;
    const handle = ctx.handle!;
    await this.restoreWorktree(ctx, 'pr');
    // Last chance for stop(); once PR creation starts, stop() returns false (D-41).
    this.checkStopped(ctx);
    ctx.prStarted = true;
    const pr = await this.collab(ctx, 'pr_error', () =>
      deps.workspace.createPullRequest(
        handle,
        {
          title: `aidev: ${task.description.split('\n')[0]!.slice(0, 72)}`,
          body: `${task.description}\n\n## Plan\n${input.plan}\n\n_Generated by aidev in ${ctx.iteration} iteration(s)._`,
        },
        { signal: ctx.stop.signal },
      ),
    );
    deps.tasks.update(task.id, { prUrl: pr.url, prKind: pr.kind });
    this.record({ type: 'pr_created', taskId: task.id, pr }, 'system');
    this.transition(ctx, 'PR_CREATED');
    return { ok: true };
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
    const chosen = ((role === 'implementer' ? ctx.task.implementerProvider : ctx.task.reviewerProvider) ?? ctx.skill?.agents?.[role]?.provider) ?? undefined;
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
      skill = await this.collab(ctx, 'config_error', () => deps.skills.get(task.skill!, ctx.handle?.cwd));
      if (!skill) throw new TaskEnd('FAILED', 'config_error', `unknown skill: ${task.skill}`);
    } else {
      // B-037: a draft skill is never picked by Auto (it stays selectable explicitly).
      const all = (await this.collab(ctx, 'config_error', () => deps.skills.list(ctx.handle?.cwd))).filter((s) => s.kind !== 'draft');
      if (all.length > 0) {
        try {
          choice = await deps.decider.chooseSkill({
            taskDescription: task.description,
            options: all.map((s) => ({ name: s.name, description: s.whenToUse ?? s.description })),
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
      let waitedMs: number | undefined; // B-027: set only when the stage queued for a gate lock
      const results = await gates.run(stage, {
        ...extra,
        taskId: ctx.task.id,
        description: ctx.task.description,
        iteration: ctx.iteration,
        workspace: ctx.handle!,
        signal: ctx.stop.signal,
        projectId: ctx.task.projectId,
        onLockWait: (w) => (waitedMs = (waitedMs ?? 0) + w.waitedMs),
      });
      const waited = waitedMs !== undefined ? { waitedMs } : {};
      this.record({ type: 'gate_results', taskId: ctx.task.id, stage, iteration: ctx.iteration, attempt, results, ...waited }, 'gate');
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

  /**
   * One agent turn: first wait for a turn slot of the provider (B-026; stop ends the wait, and the wait is
   * not part of the turn's timeout, D-18), then run the turn.
   */
  private async runAgent(
    ctx: RunContext,
    role: AgentRole,
    phase: AgentPhase,
    prompt: string,
    sessionId?: string,
  ): Promise<{ finalText: string; sessionId: string }> {
    const provider = this.providerFor(ctx, role);
    let release: () => void;
    try {
      release = await this.host.acquireAgentSlot(provider.id, ctx.stop.signal);
    } catch (e) {
      if (ctx.stop.signal.aborted) throw new TaskEnd('STOPPED', 'user_stop');
      throw e;
    }
    try {
      return await this.agentTurn(ctx, provider, role, phase, prompt, sessionId);
    } finally {
      release();
    }
  }

  /** One agent turn with stop + timeout (D-18). Records the prompt and every event. */
  private async agentTurn(
    ctx: RunContext,
    provider: AgentProvider,
    role: AgentRole,
    phase: AgentPhase,
    prompt: string,
    sessionId?: string,
  ): Promise<{ finalText: string; sessionId: string }> {
    const actor = agentActor(role, provider);
    const base = { taskId: ctx.task.id, role, providerId: provider.id, phase, iteration: ctx.iteration };
    // Model/effort of this role: task (B-005) > skill (B-031); neither → not passed, the provider keeps its own default.
    const { model, effort } = skillAwareAgent(ctx, role, provider.id);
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

  private record(body: OrchestratorEventBody, actor: Actor): void {
    this.host.record(body, actor);
  }
}

/** Plan-prompt preamble of a forked task (B-023). */
function forkNote(seq: number, sha: string): string {
  return `Note: this task was forked from #${seq} at ${sha.slice(0, 12)}. The worktree already contains the changes committed up to that point; build on them and plan only the remaining work.`;
}
