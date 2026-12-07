import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { flowAgentIssues, flowUsesAgents, loadRoster, withSessionAgents, type SessionAgentChoice } from '../agents/flowAgents.js';
import type { AgentConfig, ResolvedAgent } from '../agents/types.js';
import type { AuditLog } from '../audit/auditLog.js';
import type { AskPoint } from './events.js';
import type { ProjectStore, Proposal, ProposalStore, Task, TaskStore } from '../db/stores.js';
import type { Decider, FindingResolution, FlowChoice, SkillChoice } from '../decider/types.js';
import { runFlow, stepGateList, type FlowHost, type FlowResume, type RoundDiff, type StepEnd, type StepFail, type StepResult } from '../flows/interpreter.js';
import { DEFAULT_FLOW, loadFlow, loadFlowAt, loadFlowAtSync, loadFlows } from '../flows/loader.js';
import type { FlowDefinition, FlowStep, ReviewMerge } from '../flows/schema.js';
import { FlowsConfigError, ON_FAIL_FAIL } from '../flows/schema.js';
import { gateStepStage, internalGateOf, isWriteStep, onFailTarget, parseFlow, reviewMerge } from '../flows/validate.js';
import { cleanEnv } from '../workspace/git.js';
import type { GateResult, GateRunner, GateSession, GateStage, GateStageInput } from '../gates/types.js';
import { matchesAny } from '../gates/glob.js';
import { diffSnapshots, hashFile, snapshotWorktree, type Snapshot } from '../gates/snapshot.js';
import { MODEL_PREFIX } from '../providers/errors.js';
import { isBlockedToolCall } from '../providers/g0.js';
import type { AgentPhase } from '../providers/phase.js';
import type { AgentEvent, AgentProvider, AgentRunInput } from '../providers/types.js';
import type { Skill, SkillRegistry } from '../skills/types.js';
import type { Actor, EndReason, Finding, ReviewResult, TaskState } from '../types.js';
import { isTerminalState } from '../types.js';
import type { DiffResult, Workspace, WorkspaceHandle } from '../workspace/types.js';
import type { AgentRole, OrchestratorEventBody, ResumeAgentOverride, UsageTotals } from './events.js';
import { implementerProviderError, type ResolveProvider } from './agentProviders.js';
import { budgetTokens, effectiveBudgetCap, tokensUsedBy } from './budget.js';
import { childLine, epicSessionFlow, proposalLine, runCoordinatorLoop } from './coordinator.js';
export { epicSessionFlow };
import { lastCommitSha, openBaseSync, type BaseSyncPending } from './crossSession.js';
import { dedupeFindings, findingSetKey, gateFindings, lastRoundFindings } from './findings.js';
import { askPrompt, askProposalPrompt, implementPrompt, planPrompt, reviewPrompt, reviewRetryPrompt, truncateText, withHandoffs, type HandoffSection } from './prompts.js';
import { mergeReviews, parseReview, type ReviewerOutcome } from './review.js';
import { assertTransition, canResume, resumeBlocker, resumeFlowShape, resumeWriteStep, resumedRunMaxIterations, type RecordedGateStage, type ResumeFlowShape, type ResumeState } from './stateMachine.js';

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
  /**
   * Resolve the flow a task runs (B-051). Default: `loadFlow` — built-in → `<aidev home>/flows` → the
   * `.aidev/flows` committed in the task's worktree (`worktree`), like gates.yaml (D-46, D-82). A thrown
   * error ends the task FAILED `config_error`.
   */
  loadFlow?: (name: string | null, worktree: string) => Promise<FlowDefinition>;
  /** Settings switch (D-121c), read when a flow is loaded: only then is `review: none` accepted (B-054). Default off. */
  allowFlowsWithoutReview?: () => boolean;
  /**
   * B-066: the roster defaults from Settings (`implementer`, `reviewer`, D-119), read when a flow names an agent. The roster is
   * then defaults ∪ `~/.aidev/agents.yaml` ∪ the `.aidev/agents.yaml` committed in the worktree (at `baseRef` on a resume).
   */
  agentDefaults?: () => Record<string, AgentConfig>;
  /**
   * B-108: model/effort of a coordinator's turns from Settings (`defaultCoordinator`), read at each turn. Order: the
   * coordinator task's own model > this > the Settings implementer default (a coordinator runs as the implementer role).
   */
  coordinatorDefault?: () => { model?: string; effort?: string };
  /** B-064: extra summary of a child session for the coordinator prompt (the server's stepper, `/summary`); never a transcript. */
  childSummary?: (task: Task) => string | undefined;
}

/** The part of the orchestrator config a run reads (all defaults already applied). */
export interface TaskRunnerConfig {
  /** Used when neither the task nor gates.yaml sets max_iterations. Read when the run starts. */
  maxIterations: number;
  /** B-072: app-wide token cap when neither the task nor its skill sets one; null = none. Read at each turn boundary. */
  defaultBudgetCap: number | null;
  /** Per agent turn (D-18). */
  agentTimeoutMs: number;
  /**
   * B-112 (D-183): waits before an agent turn is run again after a temporary provider error (`isTransientAgentError`);
   * one retry per entry, in order. Empty = never retry.
   */
  agentRetryDelaysMs: readonly number[];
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
  /**
   * B-058: called before every flow step; a promise = the task is held (unmet dependency) and the step starts
   * once it resolves (rejects with `signal.reason` on abort); undefined = go on without an extra tick.
   */
  pauseGate?(taskId: string, signal: AbortSignal): Promise<void> | undefined;
  /** B-058: where a fresh (non-fork) run's worktree starts, for a task stacked on another; undefined = the repo HEAD. */
  stackBase?(taskId: string): { baseRef: string; baseBranch?: string } | undefined;
  /**
   * B-059: take (remove) the pending base sync of `taskId`, if any. Called only at a step boundary where a sync can be
   * applied (see `baseSyncable`).
   */
  takeBaseSync?(taskId: string): BaseSyncRequest | undefined;
  /**
   * B-060: take the approved handoffs of `taskId` not yet put into a prompt (marks them applied, records `handoff_applied`).
   * Called once per implement round, right before its prompt is built.
   */
  takeHandoffs?(taskId: string, iteration: number): HandoffSection[];
  /** B-064: what a coordinator task needs from its owner; absent → a coordinator task ends FAILED `config_error`. */
  coordinator?: {
    children(taskId: string): Task[];
    /** The tasks `taskId` waits for (its dependencies). */
    dependsOn(taskId: string): Task[];
    proposals?: ProposalStore;
    /** `coordinatorMaxTurns`, read at every turn. */
    maxTurns(): number;
    /**
     * Resolves after a child of `taskId` changed state (debounced, or at once if one did since the last wait); rejects on
     * abort. B-091: the coordinator's `maxParallel` slot is given back for the wait and taken again before this resolves.
     */
    waitForChange(taskId: string, signal: AbortSignal): Promise<'change' | 'settled'>;
    /** B-091 (D-164): take a `maxParallel` slot for the next turn; `settled` = nothing left to react to (slot given back). */
    takeSlot(taskId: string, signal: AbortSignal): Promise<'change' | 'settled'>;
    /** B-092: resolves once no proposal of `taskId` is open (slot given back meanwhile); rejects on abort. */
    waitForDecisions(taskId: string, signal: AbortSignal): Promise<void>;
    /** B-102 (D-175): take the revisions the user asked for (`reviseProposal`) since the coordinator's last turn. */
    takeRevisions?(taskId: string): { proposalId: number; instruction: string }[];
  };
}

/**
 * B-059: a base sync queued by Orchestrator.requestBaseSync. `to` was fetched by the harness in that request (or is
 * the last audited commit of the task this one is stacked on), never read from a ref the agent can write; `from` is
 * the task's base it was checked against. `confirmedFiles`: test / `.aidev/**` files of `from..to` the user confirmed.
 */
export interface BaseSyncRequest {
  from: string;
  to: string;
  branch: string;
  confirmedFiles?: string[];
}

/** B-059: what the interpreter last handed the round's review steps and gate steps, for a re-run after a rebase. */
interface BaseSyncSeen {
  reviewOpen: Map<string, Finding[]>;
  reproFiles?: string[];
}

/** B-059: the round's diff after a harness rebase, and the round's review when it ran again on it. */
type RebasedRound = RoundDiff & { review?: ReviewResult };

/**
 * B-059: how a resume finishes a base sync left open by an earlier run (`openBaseSync`), judged from the stored
 * `base_ref` and the task branch: `complete` = base_ref is still `from` and the branch contains `to` (rebased, not
 * stored); `record` = base_ref is `to` and the branch contains it (stored, `base_rebased` missing); `drop` = base_ref is
 * `from`, the branch does not contain `to` and HEAD is still the last commit before the sync (never rebased);
 * `unknown` = anything else, or the workspace cannot tell — the resume is refused (`base_sync_incomplete`).
 */
export type BaseSyncRecovery =
  | { kind: 'complete' | 'record' | 'drop'; pending: BaseSyncPending }
  | { kind: 'unknown'; pending: BaseSyncPending; why: string };

export async function baseSyncRecovery(
  deps: Pick<TaskRunnerDeps, 'audit' | 'workspace'>,
  task: Pick<Task, 'id' | 'baseRef'>,
  handle: WorkspaceHandle,
  signal?: AbortSignal,
): Promise<BaseSyncRecovery | null> {
  const pending = openBaseSync(deps.audit, task.id);
  if (!pending) return null;
  const ws = deps.workspace;
  const unknown = (why: string): BaseSyncRecovery => ({ kind: 'unknown', pending, why: `the rebase onto ${pending.to} (from ${pending.from}) was interrupted and ${why}` });
  if (!ws.containsCommit || !ws.head) return unknown('this workspace cannot check the task branch');
  let hasTo: boolean;
  let head: string;
  try {
    hasTo = await ws.containsCommit(handle, pending.to, { signal });
    head = await ws.head(handle, { signal });
  } catch (e) {
    return unknown(`the task branch cannot be read: ${errorMessage(e)}`);
  }
  if (task.baseRef === pending.to) return hasTo ? { kind: 'record', pending } : unknown('base_ref is the new base, but the task branch does not contain it');
  if (task.baseRef !== pending.from) return unknown(`base_ref is ${task.baseRef ?? 'unset'}, neither the old nor the new base`);
  if (hasTo) return ws.withCheckout ? { kind: 'complete', pending } : unknown('this workspace cannot check out the new base to capture its gate baseline');
  const before = lastCommitSha(deps.audit, task.id) ?? pending.from;
  return head === before ? { kind: 'drop', pending } : unknown(`HEAD (${head}) is neither the last commit before the sync nor on the new base`);
}

export type ApprovalKind = 'plan' | 'pr';

export interface ApprovalDecision {
  approved: boolean;
  comment?: string;
  /** B-102 (D-176), PR only, with `approved: false`: not a rejection; the agent makes these changes and the flow runs on. */
  changes?: string;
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
  /**
   * New token cap for the task (integer above the tokens already used, B-072); stored on the task. Without it a task
   * whose cap is already used up cannot be resumed (`budget_exhausted`).
   */
  budgetCap?: number;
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
  /** B-072: budget tokens used by earlier runs of the task (from the audit, `tokensUsedBy`); this run's are in `budgetUsed`. */
  priorTokens: number;
  /** B-109: budget tokens of this run's turns so far (`budgetTokens` of every usage event, not rounded). */
  budgetUsed?: number;
  /** Set right before createPullRequest starts; from then on stop() is refused (D-41). */
  prStarted?: boolean;
  /** task_finished has been recorded. */
  finished?: boolean;
  /** The gate session has been disposed. */
  gatesDisposed?: boolean;
  /**
   * B-052: the state a fresh run entered for its setup (workspace, skill, gates, flow), i.e. the state of the flow's
   * first step. The first step's own move into that state is then not recorded again (consumed by the next transition).
   */
  setupState?: TaskState;
  /**
   * B-059: the round's diff recomputed after a harness rebase (and the review that ran again on it); replaces the
   * interpreter's stale ones until the next round (the review: until a review step runs again).
   */
  rebasedRound?: RebasedRound;
  /** B-066: the roster, loaded only when the flow names an agent (by name). */
  roster?: Map<string, ResolvedAgent>;
  /** B-066: provider of each roster agent used in this run, keyed `${role}:${name}` (the same agent may plan and review); session (writing/plan steps) by name. */
  agentProviders?: Record<string, AgentProvider>;
  agentSessions?: Record<string, string>;
  /** B-113: id of the flow step whose agent turn is running (plan / writing / review step); recorded on the turn's events. */
  turnStep?: string;
  /**
   * B-108: the roster agent that ran the last plan/writing turn of this run (null = the default implementer; unset = no such
   * turn in this run yet, the stored one counts). It is the one "Ask the agent" asks.
   */
  lastAgent?: string | null;
  /** B-066: hashes of the repro files (null = absent); a `fix` step must leave them as they are. */
  reproLock?: { files: string[]; hashes: Record<string, string | null> };
}

/**
 * D-91 by flow (B-052): the g1/g2 gate steps after which the worktree is restored even when they pass — those not
 * followed (internal `plan`/`verdict`/`diff-size` gate steps aside) by another g1/g2 gate step, i.e. the last gate
 * step before the next agent turn, review, approval or PR. A failed g1/g2 gate step always restores. `standard`: g2.
 */
export function restorePoints(flow: FlowDefinition): Set<string> {
  const steps = flow.steps;
  const scripted = (i: number) => {
    const s = steps[i];
    return s?.kind === 'gate' && !internalGateOf(s);
  };
  const out = new Set<string>();
  steps.forEach((s, i) => {
    if (!scripted(i)) return;
    let j = i + 1;
    while (steps[j]?.kind === 'gate' && !scripted(j)) j++;
    if (!scripted(j)) out.add(s.id);
  });
  return out;
}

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

/** B-113: `{ step }` for the events of an agent turn that a flow step runs (plan, writing or review); nothing for other turns. */
function turnStepOf(ctx: { turnStep?: string }, phase: AgentPhase): { step?: string } {
  return ctx.turnStep && (phase === 'plan' || phase === 'implement' || phase === 'review') ? { step: ctx.turnStep } : {};
}

/** Write scope / shell switch of one agent turn (B-035); fields are set only when restricting. */
export interface TurnScope {
  writeScopes?: string[][];
  bash?: false;
}

/**
 * Scope of an implement turn (B-035): skill `tools.writeAllow` and the flow step's `allow_write` are kept as separate
 * lists, so G0 checks each write target against both (= the intersection, without intersecting globs). The skill's
 * `tools.bash: false` removes the shell tools. Plan/review turns get no scope (they are read-only anyway).
 */
export function implementScope(
  skill: Pick<Skill, 'tools'> | undefined,
  stepAllowWrite: string[] | undefined,
  /** B-066: the step's roster agent: its `allow_write` is a third list; `access: read` = nothing writable and no shell. */
  agent?: Pick<AgentConfig, 'access' | 'allow_write'>,
): TurnScope {
  if (agent?.access === 'read') return { writeScopes: [[]], bash: false };
  const lists = [skill?.tools?.writeAllow, stepAllowWrite, agent?.allow_write].filter((l): l is string[] => l !== undefined).map((l) => [...l]);
  return { ...(lists.length ? { writeScopes: lists } : {}), ...(skill?.tools?.bash === false ? { bash: false as const } : {}) };
}

/** B-066: a roster agent's instructions at the end of the prompt (the phase marker stays the first line, D-26). */
export function agentPrompt(prompt: string, phase: AgentPhase, agent: Pick<ResolvedAgent, 'name' | 'access' | 'prompt'>): string {
  const parts = [prompt];
  if (agent.access === 'read' && phase === 'implement') {
    parts.push(`## Read-only agent\nYou are agent "${agent.name}" with read-only access: do not create, modify or delete any file. Any change fails this step.`);
  }
  if (agent.prompt?.trim()) parts.push(`## Agent "${agent.name}"\n${agent.prompt.trim()}`);
  return parts.join('\n\n');
}

const ROLE_ACTOR: Record<AgentRole, Actor> = { implementer: 'claude', reviewer: 'codex' };

/**
 * Audit actor of an agent: the vendor that actually ran (claude / codex); the role stays in the
 * payload (`role`, `providerId`). FakeProvider keeps the role mapping of D-27 (D-95).
 */
export function agentActor(role: AgentRole, provider: Pick<AgentProvider, 'id'>): Actor {
  return provider.id === 'claude' || provider.id === 'codex' || provider.id === 'copilot' ? provider.id : ROLE_ACTOR[role];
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
  const expected = lastCommitSha(deps.audit, taskId); // B-059: a harness rebase moves it too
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

/** The task runs the built-in `standard` flow by name (no override; NULL = `standard`): resume keeps the SPEC rules. */
function isStandardTask(task: Pick<Task, 'flow' | 'flowDef'>): boolean {
  return !task.flowDef && (task.flow === null || task.flow === DEFAULT_FLOW);
}

/** Most tasks whose resume shape is cached at once (oldest-used dropped first). */
const FLOW_SHAPE_CACHE_MAX = 64;

interface CachedShape {
  key: string;
  /** null: the flow could not be read (cached too, so a broken flow is not re-read on every request). */
  shape: ResumeFlowShape | null;
}

/** Resume shape of the flow of each task (B-052): from its last run or the last lookup; a small LRU (Map order = recency). */
const flowShapes = new Map<string, CachedShape>();

/** What the shape depends on: the base commit and the flow (name, or the stored `flow_def`). */
function flowShapeKey(task: Pick<Task, 'baseRef' | 'flow' | 'flowDef'>): string {
  return `${task.baseRef ?? ''}\0${task.flowDef ? `def:${task.flowDef}` : (task.flow ?? '')}`;
}

function cacheShape(taskId: string, key: string, shape: ResumeFlowShape | null): void {
  flowShapes.delete(taskId);
  flowShapes.set(taskId, { key, shape });
  while (flowShapes.size > FLOW_SHAPE_CACHE_MAX) flowShapes.delete(flowShapes.keys().next().value!);
}

/**
 * The resume shape of a task's flow for `resumeBlocker` (B-052), or undefined for `standard` (and when the flow
 * cannot be read: the resumed run loads it again and ends `config_error`). Synchronous for
 * Orchestrator.resumeCheck: the shape cached for this task (its last run, or an earlier call here, a failure too,
 * keyed by task, base commit and flow), else `flow_def`, else the named flow with the project source read from the
 * base commit (`git show <baseRef>:.aidev/flows/<name>.yaml`, at most one spawn per task and flow). Callers ask
 * only when they need it (REVIEWING, or an integrity result to judge); a result computed without the worktree
 * on disk is not cached.
 */
export function taskResumeFlowShape(deps: Pick<TaskRunnerDeps, 'allowFlowsWithoutReview'>, task: Task): ResumeFlowShape | undefined {
  if (isStandardTask(task)) return undefined;
  const key = flowShapeKey(task);
  const known = flowShapes.get(task.id);
  if (known && known.key === key) {
    cacheShape(task.id, key, known.shape); // most recently used
    return known.shape ?? undefined;
  }
  const allowFlowsWithoutReview = deps.allowFlowsWithoutReview?.() === true;
  const worktreeThere = !!task.worktreePath && existsSync(task.worktreePath);
  let flow: FlowDefinition | undefined;
  try {
    if (task.flowDef) flow = parseFlow(JSON.parse(task.flowDef), 'flow_def', { allowFlowsWithoutReview }).flow;
    else {
      const readProjectFile = (file: string): string | null => {
        if (!worktreeThere || !task.baseRef) return null;
        try {
          const spec = `${task.baseRef}:.aidev/flows/${file}`;
          return execFileSync('git', ['show', spec], { cwd: task.worktreePath!, env: cleanEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 10_000 });
        } catch {
          return null;
        }
      };
      flow = loadFlowAtSync(task.flow, { allowFlowsWithoutReview, readProjectFile });
    }
  } catch {
    flow = undefined;
  }
  const shape = flow ? resumeFlowShape(flow) : null;
  if (task.flowDef || worktreeThere) cacheShape(task.id, key, shape);
  return shape ?? undefined;
}

/** The state a task was in when it last ended (the `from` of its last move into a terminal state). */
function lastActiveStateOf(entries: readonly { type: string; payload: unknown }[]): TaskState | undefined {
  return entries
    .filter((e) => e.type === 'task_state' && isTerminalState((e.payload as { to: TaskState }).to))
    .map((e) => (e.payload as { from: TaskState }).from)
    .at(-1);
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
/** B-102: questions the user may ask at one approval (each is a full agent turn). */
export const MAX_QUESTIONS_PER_APPROVAL = 10;

/** B-102: why a question cannot be asked or got no answer; `code` is machine-readable (API 409 / 502). */
export class AskError extends Error {
  constructor(
    readonly code: 'not_found' | 'not_waiting' | 'coordinator_busy' | 'ask_in_progress' | 'limit' | 'budget' | 'no_worktree' | 'agent_error' | 'read_only' | 'stopped',
    message: string,
  ) {
    super(message);
    this.name = 'AskError';
  }
}

/** B-102: questions asked since the task last ended (`task_finished`); a resume and its new end start the count again. */
export function endedAskCount(events: readonly { type: string }[]): number {
  let n = 0;
  for (const e of events) {
    if (e.type === 'task_finished' || e.type === 'task_resumed') n = 0;
    else if (e.type === 'agent_question') n++;
  }
  return n;
}

export class TaskRunner {
  private readonly stop = new AbortController();
  private ctx?: RunContext;
  private pending?: PendingApproval;
  /** B-102: a question is being answered right now (one at a time; the approval cannot be decided meanwhile). */
  private asking = false;
  /** B-102: questions asked at the approval the run is waiting for now (reset with each wait). */
  private asked = 0;
  /** B-102 (D-174), coordinator only: a `coordinate` turn is running; questions asked per proposal; the answer in progress. */
  private inTurn = false;
  private readonly proposalAsks = new Map<number, number>();
  private askSettled: Promise<void> = Promise.resolve();
  /** B-086: the end an abort asked for instead of `user_stop` (epic sign-off). */
  private endOverride?: { reason: EndReason; detail?: string };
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

  /**
   * Abort the run (user stop, shutdown). What the run records depends on the owner's `isShuttingDown()`. `end` replaces the
   * `user_stop` the abort would otherwise end with (B-086: an epic sign-off ends the coordinator `coordinator_done`).
   */
  abort(reason: Error, end?: { reason: EndReason; detail?: string }): void {
    if (end && !this.stop.signal.aborted) this.endOverride = end;
    this.stop.abort(reason);
  }

  /** The run was aborted (user stop, epic sign-off, shutdown) and is on its way to its end (D-163). */
  get stopping(): boolean {
    return this.stop.signal.aborted;
  }

  /** B-102: the agent is answering a question right now. */
  get answering(): boolean {
    return this.asking;
  }

  /** The approval this run is waiting for, if any. */
  pendingApproval(): { taskId: string; kind: ApprovalKind } | undefined {
    return this.pending && { taskId: this.pending.taskId, kind: this.pending.kind };
  }

  /** Answer the pending approval of `kind`; false (nothing recorded) when the run is not waiting for it. */
  decide(kind: ApprovalKind, decision: ApprovalDecision): boolean {
    const p = this.pending;
    if (!p || p.kind !== kind) return false;
    // B-102: the answering turn uses the worktree and the agent's session; the next step must not start under it.
    if (this.asking) throw new AskError('ask_in_progress', 'the agent is answering a question; decide once the answer is in');
    this.record({ type: 'approval', taskId: this.taskId, kind, approved: decision.approved, comment: decision.changes ?? decision.comment, ...(decision.changes ? { changes: true as const } : {}) }, 'user');
    p.resolve(decision);
    return true;
  }

  /**
   * B-102 (D-172): ask the agent a question while the run waits for an approval. One read-only turn (phase `ask`: read tools
   * only, empty write scope, no shell) in the implementer's session, so the plan / the change is in context. The task's
   * state, plan and pending approval do not change. Files the turn changed anyway are discarded and the answer is
   * withheld. The turn's tokens count toward the task's budget. Throws AskError when it cannot be asked.
   */
  async ask(question: string): Promise<{ askId: number; answer: string }> {
    const ctx = this.ctx;
    const p = this.pending;
    if (!ctx || !p || ctx.stop.signal.aborted) throw new AskError('not_waiting', `task ${this.taskId} is not waiting for an approval`);
    if (this.asking) throw new AskError('ask_in_progress', 'the agent is still answering the previous question');
    if (this.asked >= MAX_QUESTIONS_PER_APPROVAL) throw new AskError('limit', `at most ${MAX_QUESTIONS_PER_APPROVAL} questions per approval; decide, or reject with a comment`);
    try {
      this.checkBudget(ctx);
    } catch (e) {
      throw new AskError('budget', e instanceof TaskEnd ? (e.detail ?? 'token budget used up') : errorMessage(e));
    }
    const askId = ++this.asked;
    return this.answer(ctx, p.kind, askId, question);
  }

  /**
   * B-102 (D-173): ask the agent about a session that ended FAILED / STOPPED. The runner is made for this one question (it
   * is not a run: no state change, no gates, no `task_finished`). The turn reopens the stored worktree as it is, continues the
   * implementer's stored session when the provider still has it (else starts a new one, once), and is told how the session ended.
   * `asked`: questions already asked since the session ended.
   */
  async askEnded(question: string, asked: number): Promise<{ askId: number; answer: string }> {
    const task = this.deps.tasks.get(this.taskId);
    if (!task || (task.state !== 'FAILED' && task.state !== 'STOPPED') || task.kind === 'coordinator') {
      throw new AskError('not_waiting', `task ${this.taskId} has no agent to ask right now`);
    }
    if (this.asking) throw new AskError('ask_in_progress', 'the agent is still answering the previous question');
    if (asked >= MAX_QUESTIONS_PER_APPROVAL) throw new AskError('limit', `at most ${MAX_QUESTIONS_PER_APPROVAL} questions after a session ended; resume it with a note, or fork it`);
    const stub = storedHandle(this.deps, task);
    if (!stub || !existsSync(stub.cwd)) throw new AskError('no_worktree', 'the session has no worktree (it ended before one was created, or it was removed), so the agent has nothing to look at');
    const ctx: RunContext = {
      task,
      state: task.state,
      iteration: task.iteration,
      stop: this.stop,
      handle: stub,
      implementerSession: task.implementerSessionId ?? undefined,
      usage: { implementer: { inputTokens: 0, outputTokens: 0 }, reviewer: { inputTokens: 0, outputTokens: 0 } },
      priorTokens: tokensUsedBy(this.deps.audit, this.taskId),
    };
    if (task.resolvedSkill) {
      try {
        ctx.skill = await this.deps.skills.get(task.resolvedSkill, stub.cwd);
      } catch {
        // the skill only sets model / effort / budget defaults here; without it the provider's own apply
      }
    }
    // B-108: the roster agent that did the last plan/writing turn answers, in its stored conversation.
    const stored = this.deps.tasks.getAgentSessions(this.taskId);
    if (stored.last) {
      ctx.agentSessions = { ...stored.sessions };
      try {
        const defaults = this.deps.agentDefaults?.();
        const roster = await loadRoster({ ...(defaults ? { defaults } : {}), repoPath: stub.cwd });
        ctx.roster = new Map(withSessionAgents(roster, this.sessionAgentChoice(ctx, roster)).map((a) => [a.name, a]));
      } catch {
        // an unreadable roster: the default implementer answers
      }
    }
    try {
      this.checkBudget(ctx);
    } catch (e) {
      throw new AskError('budget', e instanceof TaskEnd ? (e.detail ?? 'token budget used up') : errorMessage(e));
    }
    this.ctx = ctx;
    return this.answer(ctx, 'ended', asked + 1, question);
  }

  /**
   * B-108: who a question goes to: the roster agent that ran the session's last plan/writing turn (its own conversation, model
   * and prompt), so the one that answers is the one that did the work. Undefined = the default implementer: a flow without
   * agents, a last turn it ran itself, or an agent that is no longer in the roster. A coordinator always answers itself.
   */
  private askAgent(ctx: RunContext): ResolvedAgent | undefined {
    if (ctx.task.kind === 'coordinator') return undefined;
    const name = ctx.lastAgent !== undefined ? ctx.lastAgent : this.deps.tasks.getAgentSessions(this.taskId).last;
    return name ? ctx.roster?.get(name) : undefined;
  }

  /**
   * B-102 (D-174): ask the coordinator about one of its open proposals. Only between its turns (it waits for sessions or for
   * decisions): a question during a turn is refused `coordinator_busy`, and the next turn waits until the answer is in, so
   * two turns never share the worktree and the agent session. No `maxParallel` slot is taken. The proposal is not changed.
   */
  async askProposal(proposal: Proposal, question: string): Promise<{ askId: number; answer: string }> {
    const ctx = this.ctx;
    const co = this.host.coordinator;
    if (!ctx || !co || !ctx.handle || ctx.task.kind !== 'coordinator' || ctx.finished || isTerminalState(ctx.state) || ctx.stop.signal.aborted) {
      throw new AskError('not_waiting', `coordinator ${this.taskId} has ended or is stopping`);
    }
    if (this.inTurn) throw new AskError('coordinator_busy', 'the coordinator is in the middle of a turn; ask again when it has finished');
    if (this.asking) throw new AskError('ask_in_progress', 'the coordinator is still answering the previous question');
    const asked = this.proposalAsks.get(proposal.id) ?? 0;
    if (asked >= MAX_QUESTIONS_PER_APPROVAL) throw new AskError('limit', `at most ${MAX_QUESTIONS_PER_APPROVAL} questions per proposal; approve it, or reject it with a reason`);
    try {
      this.checkBudget(ctx);
    } catch (e) {
      throw new AskError('budget', e instanceof TaskEnd ? (e.detail ?? 'token budget used up') : errorMessage(e));
    }
    this.proposalAsks.set(proposal.id, asked + 1);
    const created = this.deps.audit.list({ taskId: this.taskId }).filter((e) => e.type === 'proposals_created').map((e) => e.payload as { ids?: number[]; rationales?: (string | null)[] });
    const rationale = created.flatMap((c) => (c.ids ?? []).map((id, i) => ({ id, r: c.rationales?.[i] }))).find((x) => x.id === proposal.id)?.r;
    const prompt = askProposalPrompt({
      turn: ctx.iteration,
      question,
      epic: ctx.task.description,
      proposal: `proposal ${proposal.id} ${proposal.kind}: ${truncateText(JSON.stringify(proposal.payload, null, 1), 8000)}`,
      rationale,
      children: co.children(this.taskId).map((c) => childLine(c, co.dependsOn(c.id), this.deps.childSummary?.(c), this.deps.tasks.list({ rerunOf: c.id })[0])),
      others: (co.proposals?.list({ coordinatorTaskId: this.taskId }) ?? []).filter((p) => p.id !== proposal.id).map(proposalLine),
    });
    const done = this.answer(ctx, 'proposal', asked + 1, question, { proposalId: proposal.id, prompt });
    // The coordinator's next turn waits for this (see `coordinatorTask`).
    this.askSettled = done.then(
      () => undefined,
      () => undefined,
    );
    return done;
  }

  /** One question, one read-only turn; shared by `ask` (at an approval), `askEnded` and `askProposal`. */
  private async answer(ctx: RunContext, kind: AskPoint, askId: number, question: string, about?: { proposalId: number; prompt: string }): Promise<{ askId: number; answer: string }> {
    this.asking = true;
    const base = { taskId: this.taskId, kind, askId, ...(about ? { proposalId: about.proposalId } : {}) };
    this.record({ type: 'agent_question', ...base, question }, 'user');
    const fail = (reason: 'agent_error' | 'read_only' | 'stopped', detail: string): never => {
      this.record({ type: 'agent_answer_failed', ...base, reason, detail }, 'system');
      throw new AskError(reason, detail);
    };
    try {
      const before = await snapshotWorktree(ctx.handle!.cwd, { signal: ctx.stop.signal });
      const task = this.deps.tasks.get(this.taskId) ?? ctx.task;
      const end = kind === 'ended' ? { state: task.state, reason: task.endReason, detail: task.endDetail } : undefined;
      const prompt = about?.prompt ?? askPrompt({ point: kind === 'proposal' ? 'plan' : kind, iteration: ctx.iteration, question, task: task.description, plan: task.plan ?? undefined, end });
      const agent = about ? undefined : this.askAgent(ctx);
      const turn = () => this.runAgent(ctx, 'implementer', 'ask', prompt, undefined, { writeScopes: [[]], bash: false }, agent);
      let r: { finalText: string };
      try {
        try {
          r = await turn();
        } catch (e) {
          // An ended session's stored agent session may be gone (expired, another machine): ask once more in a new one.
          const session = agent ? ctx.agentSessions?.[agent.name] : ctx.implementerSession;
          if (kind !== 'ended' || !session || ctx.stop.signal.aborted) throw e;
          if (agent) {
            const { [agent.name]: _gone, ...rest } = ctx.agentSessions ?? {};
            ctx.agentSessions = rest;
          } else ctx.implementerSession = undefined;
          r = await turn();
        }
      } catch (e) {
        // A failed answer never ends the task: the approval keeps waiting. (A stop ends it through the wait itself.)
        if (ctx.stop.signal.aborted) return fail('stopped', 'the session was stopped');
        return fail('agent_error', e instanceof TaskEnd ? (e.detail ?? e.reason ?? 'agent error') : errorMessage(e));
      }
      const d = diffSnapshots(before, await snapshotWorktree(ctx.handle!.cwd, { signal: ctx.stop.signal }));
      const changed = [...d.added, ...d.modified, ...d.removed].sort();
      if (changed.length > 0) {
        const findings = changed.map((f) => ({ file: f, line: 0, severity: 'major' as const, message: `${f} was changed while answering a question, which must not modify files.`, source: 'aidev' }));
        this.record({ type: 'step_guard_failed', taskId: this.taskId, iteration: ctx.iteration, step: 'ask', guard: 'read_only', findings }, 'system');
        await this.restoreWorktree(ctx, 'step_guard');
        return fail('read_only', `the agent changed files while answering (discarded): ${changed.join(', ')}`);
      }
      const answer = r.finalText.trim();
      if (!answer) return fail('agent_error', 'the agent gave an empty answer');
      const answerer = agent ? this.agentProvider(ctx, 'implementer', agent) : this.providerFor(ctx, 'implementer');
      this.record({ type: 'agent_answer', ...base, answer, providerId: answerer.id, ...(agent ? { agent: agent.name } : {}) }, agentActor('implementer', answerer));
      return { askId, answer };
    } catch (e) {
      if (e instanceof AskError) throw e;
      return fail('agent_error', errorMessage(e));
    } finally {
      this.asking = false;
    }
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
      priorTokens: resume ? tokensUsedBy(this.deps.audit, taskId) : 0,
    };
    this.ctx = ctx;
    let end: TaskEnd | undefined;
    try {
      await (resume ? this.resumeTask(ctx, resume) : task.kind === 'coordinator' ? this.coordinatorTask(ctx) : this.runTask(ctx));
    } catch (e) {
      // D-86: on shutdown leave the task in its current state; recover() marks it interrupted.
      if (this.host.isShuttingDown()) return; // `finally` below still releases the gate session
      end =
        e instanceof TaskEnd
          ? e
          : stop.signal.aborted
            ? new TaskEnd('STOPPED', 'user_stop')
            : new TaskEnd('FAILED', 'internal_error', errorMessage(e));
      // B-086: an abort that names its own end (epic sign-off) is not recorded as a plain user stop.
      if (this.endOverride && stop.signal.aborted && end.reason === 'user_stop') end = new TaskEnd('STOPPED', this.endOverride.reason, this.endOverride.detail);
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

  // ---------------------------------------------------------------- flow (B-051)

  /** The run context of the current run; the step functions read it instead of taking it as a parameter. */
  private get rc(): RunContext {
    if (!this.ctx) throw new Error('TaskRunner: no run context');
    return this.ctx;
  }

  /** Throw the terminal end a failed step asks for. */
  private endWith(end: StepEnd): never {
    throw new TaskEnd(end.state, end.reason, end.detail);
  }

  /**
   * The flow of the task (B-051): `tasks.flow` (NULL = `standard`). The project's `.aidev/flows` is read as of the
   * base commit: on a fresh run that is the new worktree itself; on a resume (`atBase`, B-052) it is read from
   * `baseRef` through `Workspace.readBaseFile`, so whatever the agent committed to `.aidev/flows` never changes the
   * flow of its own task (a workspace without `readBaseFile` falls back to the worktree). Unknown or invalid →
   * FAILED `config_error`.
   */
  private async loadTaskFlow(ctx: RunContext, name: string | null, atBase = false): Promise<FlowDefinition> {
    const flow = await this.readTaskFlow(ctx, name, atBase);
    if (!isStandardTask(ctx.task)) cacheShape(ctx.task.id, flowShapeKey(this.deps.tasks.get(ctx.task.id) ?? ctx.task), resumeFlowShape(flow));
    return flow;
  }

  private async readTaskFlow(ctx: RunContext, name: string | null, atBase: boolean): Promise<FlowDefinition> {
    const handle = ctx.handle!;
    const cwd = handle.cwd;
    const ws = this.deps.workspace;
    const allowFlowsWithoutReview = this.deps.allowFlowsWithoutReview?.() === true;
    return this.collab(ctx, 'config_error', async () => {
      // B-054: a flow override given at creation (`tasks.flow_def`) is validated again here and wins over the name.
      if (ctx.task.flowDef) {
        let raw: unknown;
        try {
          raw = JSON.parse(ctx.task.flowDef);
        } catch {
          throw new FlowsConfigError([{ file: 'flow_def', path: '', message: 'stored flow override is not valid JSON' }]);
        }
        const r = parseFlow(raw, 'flow_def', { allowFlowsWithoutReview });
        if (!r.flow) throw new FlowsConfigError(r.issues);
        return r.flow;
      }
      if (this.deps.loadFlow) return this.deps.loadFlow(name, cwd);
      if (atBase && ws.readBaseFile) {
        const signal = ctx.stop.signal;
        return loadFlowAt(name, { allowFlowsWithoutReview, readProjectFile: (file) => ws.readBaseFile!(handle, `.aidev/flows/${file}`, { signal }) });
      }
      return loadFlow(name, { repoPath: cwd, allowFlowsWithoutReview });
    });
  }

  /**
   * B-066: when the flow names agents, load the roster (the project's `.aidev/agents.yaml` as committed in the worktree; at
   * `baseRef` on a resume, like the flow) and check that every named agent exists and may write where it writes. A problem
   * ends the task FAILED `config_error` before any agent turn. A flow without agents never reads the roster.
   */
  private async loadStepAgents(ctx: RunContext, flow: FlowDefinition, atBase: boolean): Promise<void> {
    if (!flowUsesAgents(flow)) return;
    const handle = ctx.handle!;
    const ws = this.deps.workspace;
    const defaults = this.deps.agentDefaults?.();
    const signal = ctx.stop.signal;
    const roster = await this.collab(ctx, 'config_error', () =>
      loadRoster({
        ...(defaults ? { defaults } : {}),
        ...(atBase && ws.readBaseFile ? { readProjectFile: () => ws.readBaseFile!(handle, '.aidev/agents.yaml', { signal }) } : { repoPath: handle.cwd }),
      }),
    );
    const sessionRoster = withSessionAgents(roster, this.sessionAgentChoice(ctx, roster));
    const issues = flowAgentIssues(flow, sessionRoster, flow.name);
    if (issues.length > 0) throw new TaskEnd('FAILED', 'config_error', `flow "${flow.name}": ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`);
    ctx.roster = new Map(sessionRoster.map((a) => [a.name, a]));
  }

  /** B-108: what the session chose for its two roles (task > skill), for `withSessionAgents`. */
  private sessionAgentChoice(ctx: RunContext, roster: readonly ResolvedAgent[]): Record<'implementer' | 'reviewer', SessionAgentChoice> {
    const t = ctx.task;
    const of = (role: AgentRole): SessionAgentChoice => {
      const provider = ((role === 'implementer' ? t.implementerProvider : t.reviewerProvider) ?? ctx.skill?.agents?.[role]?.provider) ?? undefined;
      const runs = provider ?? roster.find((a) => a.name === role && a.source === 'default')?.provider;
      const own = runs ? skillAwareAgent(ctx, role, runs) : {};
      return { ...(provider ? { provider } : {}), ...(own.model ? { model: own.model } : {}), ...(own.effort ? { effort: own.effort } : {}) };
    };
    return { implementer: of('implementer'), reviewer: of('reviewer') };
  }

  /**
   * State of the flow's first step for the setup of a fresh run (B-052): IMPLEMENTING when the flow is known before
   * the worktree exists (`flow_def`, or `tasks.flow` loaded with the project's own checkout as the project source)
   * and starts with an implement step; PLANNING otherwise (`standard`, a flow the Decider picks later, a load error —
   * the flow is loaded and checked again once the worktree exists).
   */
  private async firstStepState(ctx: RunContext, repoPath: string | undefined): Promise<'PLANNING' | 'IMPLEMENTING'> {
    const { task } = ctx;
    const allowFlowsWithoutReview = this.deps.allowFlowsWithoutReview?.() === true;
    let flow: FlowDefinition | undefined;
    try {
      if (task.flowDef) flow = parseFlow(JSON.parse(task.flowDef), 'flow_def', { allowFlowsWithoutReview }).flow;
      else if (task.flow && repoPath) flow = this.deps.loadFlow ? await this.deps.loadFlow(task.flow, repoPath) : await loadFlow(task.flow, { repoPath, allowFlowsWithoutReview });
    } catch {
      /* reported when the flow is loaded from the worktree */
    }
    const first = flow?.steps[0];
    return first && isWriteStep(first) ? 'IMPLEMENTING' : 'PLANNING';
  }

  /**
   * B-054: the flow name of a fresh run. A task with `flow`/`flow_def` keeps it; otherwise the Decider chooses
   * (skill `defaultFlow` → else `standard`) and a non-standard answer is stored in `tasks.flow` so a resume reuses it.
   * `flow_selected` is audited only when the Decider was really asked (Jev) or the answer is not `standard`.
   */
  private async chooseFlowName(ctx: RunContext): Promise<string | null> {
    const { task } = ctx;
    if (task.flow || task.flowDef) return task.flow;
    const defaultFlow = ctx.skill?.defaultFlow;
    let options: { name: string; description: string }[] = [];
    try {
      const all = await loadFlows({ repoPath: ctx.handle!.cwd, allowFlowsWithoutReview: this.deps.allowFlowsWithoutReview?.() === true });
      options = all.flows.map((f) => ({ name: f.name, description: f.description }));
    } catch {
      /* the flow itself is loaded (and checked) next; the Decider then has nothing to pick from */
    }
    let choice: FlowChoice;
    let failed = false;
    try {
      choice = await this.deps.decider.chooseFlow({ taskDescription: task.description, options, ...(defaultFlow ? { defaultFlow } : {}), signal: ctx.stop.signal });
    } catch (e) {
      failed = true;
      choice = { flow: defaultFlow ?? DEFAULT_FLOW, source: 'fallback' };
      this.record({ type: 'decider_error', taskId: task.id, call: 'chooseFlow', error: errorMessage(e), fallback: choice }, 'system');
      this.checkStopped(ctx);
    }
    // A Jev answer that is not a known flow falls back to the default; a fallback answer is loaded as is (unknown → config_error).
    if (choice.source === 'jev' && !options.some((o) => o.name === choice.flow)) choice = { flow: defaultFlow ?? DEFAULT_FLOW, source: 'fallback' };
    if (choice.flow !== DEFAULT_FLOW) this.deps.tasks.update(task.id, { flow: choice.flow });
    if (!failed && (choice.source === 'jev' || choice.flow !== DEFAULT_FLOW)) {
      this.record({ type: 'flow_selected', taskId: task.id, flow: choice.flow, choice }, choice.source === 'jev' ? 'jev' : 'system');
    }
    return choice.flow;
  }

  /**
   * The step functions as the flow interpreter sees them (B-051). `forkedFrom`: seq of the fork source, for
   * the plan prompt (B-023).
   */
  private flowHost(flow: FlowDefinition, forkedFrom?: number): FlowHost {
    const ctx = this.rc;
    // B-052: a flow without a plan step has no plan; its prompts and PR body leave the plan section out.
    const hasPlan = flow.steps.some((s) => s.kind === 'plan');
    const planOf = (plan: string) => (hasPlan ? plan : undefined);
    const restoreAfter = restorePoints(flow);
    // B-066: the step's roster agent (checked when the flow was loaded).
    const agentOf = (step: FlowStep): ResolvedAgent | undefined => ('agent' in step && step.agent !== undefined ? ctx.roster?.get(step.agent) : undefined);
    // B-113: the agent turns of a step carry the step's id, so the UI can name the step ("test", "build") and not only the turn type.
    const inStep = async <T>(step: FlowStep, run: () => Promise<T>): Promise<T> => {
      ctx.turnStep = step.id;
      try {
        return await run();
      } finally {
        ctx.turnStep = undefined;
      }
    };
    return {
      iteration: () => ctx.iteration,
      findingSetKey,
      end: (end) => this.endWith(end),
      plan: (step, input) => inStep(step, () => this.stepPlan({ ...input, forkedFrom, agent: agentOf(step) })),
      approval: (step) => this.stepApproval(step.point),
      implement: (step, input) =>
        inStep(step, () => this.stepImplement({
          plan: planOf(input.plan),
          findings: input.findings,
          note: input.note,
          changeRequest: input.changeRequest,
          alreadyImplementing: input.alreadyEntered,
          allowWrite: step.allow_write,
          stepPrompt: step.prompt,
          kind: step.kind,
          reproFiles: input.reproFiles,
          stepId: step.id,
          agent: agentOf(step),
        })),
      roundDiff: (reviewOnly) => this.roundDiff(reviewOnly),
      // Each stage gets exactly the inputs it always got (the gate context and the fakes see them).
      gate: (step, { stage, gates, plan, diff, review, reproFiles }) =>
        this.stepGate(
          stage,
          stage === 'plan' ? { plan } : stage === 'g3' ? { review, plan } : stage === 'g4' ? { diff, plan } : { plan, diff },
          { flow: flow.name, step: step.id, ...(gates ? { gates } : {}), ...(reproFiles ? { reproFiles } : {}) },
          restoreAfter.has(step.id),
        ),
      review: (step, input) =>
        inStep(step, () => this.stepReview({
          ...input,
          plan: planOf(input.plan),
          agent: agentOf(step),
          stepId: step.id,
          // B-067: several reviewers (checked against the roster when the flow was loaded).
          ...(step.agents ? { reviewers: step.agents.map((n) => this.rosterAgent(n)), merge: reviewMerge(step) } : {}),
        })),
      pr: (_step, input) => this.stepPr({ plan: planOf(input.plan) }),
      lockReproFiles: (files) => this.lockReproFiles(files),
    };
  }

  /** B-067: a roster agent by name (the flow's agents were checked against the roster when it was loaded). */
  private rosterAgent(name: string): ResolvedAgent {
    const agent = this.rc.roster?.get(name);
    if (!agent) throw new TaskEnd('FAILED', 'config_error', `unknown agent "${name}"`);
    return agent;
  }

  /** B-066: hash the repro files as the `repro` step left them (committed); a `fix` step must not change them. */
  private async lockReproFiles(files: string[]): Promise<void> {
    const ctx = this.rc;
    if (files.length === 0) return;
    const cwd = ctx.handle!.cwd;
    const hashes: Record<string, string | null> = {};
    for (const f of files) hashes[f] = (await hashFile(join(cwd, f))) ?? null;
    ctx.reproLock = { files, hashes };
    this.record({ type: 'repro_files_locked', taskId: ctx.task.id, iteration: ctx.iteration, files, hashes }, 'system');
  }

  /** B-058: every step first passes the host's pause gate (step boundary); not held → no extra tick, same events. */
  private pausable(h: FlowHost): FlowHost {
    const gate = this.host.pauseGate?.bind(this.host);
    if (!gate) return h;
    const held =
      <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
      (...a: A): Promise<R> => {
        const wait = gate(this.taskId, this.stop.signal);
        return wait ? wait.then(() => fn(...a)) : fn(...a);
      };
    return { ...h, plan: held(h.plan), approval: held(h.approval), implement: held(h.implement), gate: held(h.gate), review: held(h.review), pr: held(h.pr) };
  }

  /**
   * B-059: a pending base sync is applied at the next step boundary that can take a failure back to a writing step:
   * before an `implement` step, or before a gate/review step whose `on_fail` is not `fail` (never before plan, G_PLAN,
   * approval or pr; the request then waits for a later boundary, and is dropped when the run ends). Runs after the
   * pause gate (B-058). A conflict or a failing re-run fails the current round: before `implement` its findings are
   * added to the round's input, otherwise the step fails with them and follows its `on_fail`.
   * After a rebase the round's diff (and, when the round's review ran again, its review) replaces the interpreter's
   * stale one for the following steps, until a writing step starts a new round or a review step runs again.
   */
  private baseSyncable(h: FlowHost, flow: FlowDefinition): FlowHost {
    if (!this.host.takeBaseSync || !this.deps.workspace.rebase) return h;
    const ctx = this.rc;
    const eligible = (step: FlowStep) =>
      (step.kind === 'gate' ? gateStepStage(step) !== 'plan' : step.kind === 'review') && onFailTarget(step) !== ON_FAIL_FAIL;
    // What the interpreter last handed each review step / the gate steps: a re-run after a rebase repeats it.
    const seen: BaseSyncSeen = { reviewOpen: new Map() };
    const failed = (sync: { findings: Finding[]; openReviewFindings?: Finding[] }): StepResult => ({
      ok: false,
      findings: sync.findings,
      next: 'on_fail',
      ...(sync.openReviewFindings ? { openReviewFindings: sync.openReviewFindings } : {}),
    });
    return {
      ...h,
      implement: async (step, input) => {
        const sync = await this.applyBaseSync(h, flow, step, input.plan, seen);
        ctx.rebasedRound = undefined; // a new round computes its own diff
        const findings = sync && !sync.ok ? [...input.findings, ...sync.findings] : input.findings;
        return h.implement(step, { ...input, findings });
      },
      gate: async (step, input) => {
        seen.reproFiles = input.reproFiles;
        if (eligible(step)) {
          const sync = await this.applyBaseSync(h, flow, step, input.plan, seen);
          if (sync && !sync.ok) return failed(sync);
        }
        const r = ctx.rebasedRound;
        if (!r) return h.gate(step, input);
        return h.gate(step, { ...input, ...(input.diff ? { diff: r.diff } : {}), ...(r.review ? { review: r.review } : {}) });
      },
      review: async (step, input) => {
        seen.reviewOpen.set(step.id, input.openReviewFindings);
        if (eligible(step)) {
          const sync = await this.applyBaseSync(h, flow, step, input.plan, seen);
          if (sync && !sync.ok) return failed(sync) as StepResult<{ review: ReviewResult }>;
        }
        const r = ctx.rebasedRound;
        const res = await h.review(step, r ? { ...input, patch: r.patch } : input);
        if (r) r.review = undefined; // the interpreter now holds this (fresh) review
        return res;
      },
    };
  }

  /**
   * B-059: rebase onto the base fetched by Orchestrator.requestBaseSync, if a sync is pending. Order: the request's
   * `from` must still be the task's base and its `to` still ahead (else `base_rebase_failed`, nothing done); restore
   * the tree; capture the new gate baseline on a temporary checkout of `to` (before touching the branch, so a failure
   * leaves everything as it was); `base_sync_pending`; harness rebase (conflict → aborted, `base_rebase_conflict`,
   * findings = the files; refused without conflict → `base_rebase_failed`, finding = git's message); then
   * `tasks.base_ref` + baseline together, a new gate session on that baseline, `base_rebased`, the new diff. A run that
   * ends between the rebase and `base_rebased` (crash, or base_ref changed under it) leaves the sync open; the next
   * resume finishes it (`finishBaseSync`). After the first round, the steps of the round that ran before `step` (after
   * its last writing step) run again on the rebased branch (same iteration, D-121a): g1/g2 gate steps, and the review
   * steps with the g3/g4 gate steps after them — a review of the old diff never reaches a verdict, diff-size, approval
   * or PR. Before an `implement` step nothing re-runs (the round's own steps follow). Undefined = nothing was done.
   *
   * Integrity (deliberate exception to D-103's write-once baseline): the new baseline is the state of the new base
   * commit — fetched by the harness from the remote, never a ref the agent can write — not the task worktree, so a
   * test the task removed or weakened is still missing/weaker than the new baseline and G1 `integrity` fails as before.
   * A new base that itself changes test files or `.aidev/**` is only queued after the user confirmed it (API 409
   * `needs_confirmation`); the confirmed files are recorded.
   */
  private async applyBaseSync(
    h: FlowHost,
    flow: FlowDefinition,
    step: FlowStep,
    plan: string,
    seen: BaseSyncSeen,
  ): Promise<{ ok: true } | { ok: false; findings: Finding[]; openReviewFindings?: Finding[] } | undefined> {
    const req = this.host.takeBaseSync?.(this.taskId);
    const ws = this.deps.workspace;
    const ctx = this.rc;
    if (!req || !ws.rebase || !ctx.handle) return undefined;
    const { deps } = this;
    const signal = ctx.stop.signal;
    const taskId = ctx.task.id;
    const handle = ctx.handle;
    const where = { from: req.from, to: req.to, branch: req.branch, iteration: ctx.iteration };
    const confirmed = req.confirmedFiles?.length ? { confirmedFiles: req.confirmedFiles } : {};
    const fwd = handle.baseRef !== req.from ? 'stale' : ws.checkForward ? await this.collab(ctx, 'workspace_error', () => ws.checkForward!(handle, req.to, { signal })) : 'ok';
    if (fwd !== 'ok') {
      const why = fwd === 'stale' ? `the task's base is no longer ${req.from}` : `the new base is ${fwd.replace('_', ' ')}`;
      this.record({ type: 'base_rebase_failed', taskId, ...where, error: `not applied: ${why}` }, 'system');
      return undefined;
    }
    // Only now: a gate step may need what the previous gate step left in the tree (D-91); the re-run below rebuilds it.
    await this.restoreWorktree(ctx, 'rebase');
    const baseline = ctx.gates?.exportBaseline ? await this.captureBaseline(ctx, handle, req.to) : undefined;
    this.record({ type: 'base_sync_pending', taskId, ...where, ...confirmed }, 'system');
    const r = await this.collab(ctx, 'workspace_error', () => ws.rebase!(handle, req.to, { signal }));
    const sha = req.to.slice(0, 12);
    const finding = (file: string, message: string): Finding => ({ file, line: 0, severity: 'major', message, source: 'aidev' });
    if (!r.ok && r.conflict) {
      this.record({ type: 'base_rebase_conflict', taskId, ...where, files: r.files }, 'system');
      const message = (f: string) =>
        `Rebasing this task onto the new base ${sha} (${req.branch}) conflicts in ${f}; the rebase was aborted. ` +
        `Rework your change to ${f} so it applies on top of the new base (see \`git show ${sha}:${f}\`).`;
      return { ok: false, findings: r.files.map((f) => finding(f, message(f))) };
    }
    if (!r.ok) {
      this.record({ type: 'base_rebase_failed', taskId, ...where, error: r.error }, 'system');
      return { ok: false, findings: [finding('', `Rebasing this task onto the new base ${sha} (${req.branch}) failed before it started; nothing was changed. git said: ${r.error}`)] };
    }
    if (!deps.tasks.rebaseBase(taskId, { from: req.from, to: r.newBaseRef, ...(baseline !== undefined ? { baseline } : {}) })) {
      // Same path as a crash between the rebase and the DB write: the sync stays open for the resume to finish.
      throw new TaskEnd('FAILED', 'workspace_error', `base_sync_incomplete: the branch was rebased onto ${req.to} but base_ref of the task is no longer ${req.from}; resume into IMPLEMENTING to finish the sync`);
    }
    ctx.handle = { ...handle, baseRef: r.newBaseRef };
    if (baseline !== undefined) await this.replaceGates(ctx, baseline);
    this.record({ type: 'base_rebased', taskId, ...where, to: r.newBaseRef, head: r.head, ...confirmed }, 'system');
    if (ctx.iteration === 0) return { ok: true };
    const diff = await h.roundDiff(false);
    if (!diff.ok) {
      ctx.rebasedRound = undefined;
      return { ok: false, findings: diff.findings };
    }
    const round: RebasedRound = { diff: diff.diff, patch: diff.patch };
    ctx.rebasedRound = round;
    if (isWriteStep(step)) return { ok: true };
    const at = flow.steps.indexOf(step);
    const first = flow.steps.slice(0, at).findLastIndex(isWriteStep) + 1;
    for (const s of flow.steps.slice(first, at)) {
      if (s.kind === 'review') {
        const res = await h.review(s, { plan, patch: round.patch, openReviewFindings: seen.reviewOpen.get(s.id) ?? [] });
        if (!res.ok) return { ok: false, findings: res.findings, ...(res.openReviewFindings ? { openReviewFindings: res.openReviewFindings } : {}) };
        round.review = res.review;
        continue;
      }
      if (s.kind !== 'gate') continue;
      const stage = gateStepStage(s);
      if (stage === 'plan') continue;
      const gates = stepGateList(s);
      const res = await h.gate(s, {
        stage,
        ...(gates ? { gates } : {}),
        plan,
        diff: round.diff,
        ...(round.review ? { review: round.review } : {}),
        ...(seen.reproFiles ? { reproFiles: seen.reproFiles } : {}),
      });
      if (!res.ok) return { ok: false, findings: res.findings, ...(res.openReviewFindings ? { openReviewFindings: res.openReviewFindings } : {}) };
    }
    return { ok: true };
  }

  /** B-059: the gate baseline of commit `to`, captured on a temporary checkout of it (never the task worktree). */
  private async captureBaseline(ctx: RunContext, handle: WorkspaceHandle, to: string): Promise<string | undefined> {
    const { deps } = this;
    const ws = deps.workspace;
    if (!ws.withCheckout) return undefined;
    const signal = ctx.stop.signal;
    const extraGates = ctx.skill?.extraGates ?? [];
    const capture = async (cwd: string) => {
      const s = await deps.gates.init({ taskId: ctx.task.id, workspace: { ...handle, cwd, baseRef: to }, extraGates, signal });
      try {
        return s.exportBaseline?.();
      } finally {
        await s.dispose?.();
      }
    };
    return this.collab(ctx, (e) => (e instanceof Error && e.name === 'GatesConfigError' ? 'config_error' : 'workspace_error'), () => ws.withCheckout!(handle, to, capture, { signal }));
  }

  /** B-059: a new gate session on `baseline` for the (rebased) handle, replacing the current one. */
  private async replaceGates(ctx: RunContext, baseline: string): Promise<void> {
    const { deps } = this;
    const fresh = await this.collab(
      ctx,
      (e) => (e instanceof Error && e.name === 'GatesConfigError' ? 'config_error' : 'internal_error'),
      () => deps.gates.init({ taskId: ctx.task.id, workspace: ctx.handle!, extraGates: ctx.skill?.extraGates ?? [], signal: ctx.stop.signal, baseline }),
    );
    await this.disposeGates();
    ctx.gates = fresh;
    ctx.gatesDisposed = false;
  }

  /**
   * B-059: a resumed run first finishes a base sync an earlier run left open (`base_sync_pending` without an outcome,
   * see `baseSyncRecovery`): rebased but not stored → baseline captured again on a checkout of the new base, base_ref
   * written, `base_rebased {recovered}`; stored but not recorded → `base_rebased {recovered}`; never rebased →
   * `base_rebase_failed {recovered}`. Anything else ends the run FAILED `workspace_error` "base_sync_incomplete"
   * (Orchestrator.resume refuses it beforehand with the same blocker).
   */
  private async finishBaseSync(ctx: RunContext): Promise<void> {
    const { deps } = this;
    const signal = ctx.stop.signal;
    const taskId = ctx.task.id;
    const handle = ctx.handle!;
    const task = deps.tasks.get(taskId);
    if (!task) return;
    const rec = await this.collab(ctx, 'workspace_error', () => baseSyncRecovery(deps, task, handle, signal));
    if (!rec) return;
    const p = rec.pending;
    const where = { from: p.from, to: p.to, branch: p.branch, iteration: ctx.iteration };
    if (rec.kind === 'unknown') throw new TaskEnd('FAILED', 'workspace_error', `base_sync_incomplete: ${rec.why}`);
    if (rec.kind === 'drop') {
      this.record({ type: 'base_rebase_failed', taskId, ...where, error: 'the run ended before the rebase; nothing was changed', recovered: true }, 'system');
      return;
    }
    if (rec.kind === 'complete') {
      const baseline = await this.captureBaseline(ctx, handle, p.to);
      if (!deps.tasks.rebaseBase(taskId, { from: p.from, to: p.to, ...(baseline !== undefined ? { baseline } : {}) })) {
        throw new TaskEnd('FAILED', 'workspace_error', `base_sync_incomplete: base_ref of the task is no longer ${p.from}`);
      }
    }
    ctx.handle = { ...handle, baseRef: p.to };
    const head = await this.collab(ctx, 'workspace_error', () => deps.workspace.head!(ctx.handle!, { signal }));
    this.record({ type: 'base_rebased', taskId, ...where, head, ...(p.confirmedFiles?.length ? { confirmedFiles: p.confirmedFiles } : {}), recovered: true }, 'system');
  }

  /** Workspace, skill, gate session, flow and iteration cap of a fresh run; then the flow from its first step. */
  private async runTask(ctx: RunContext): Promise<void> {
    const { deps, config } = this;
    const { task } = ctx;

    const project = deps.projects.get(task.projectId);
    // B-052: the setup below runs in the state of the flow's first step (PLANNING for `standard`); that step does not
    // record the move again. A flow only known after the worktree exists (Decider choice) sets up in PLANNING.
    const setupState = await this.firstStepState(ctx, project?.path);
    this.transition(ctx, setupState);
    ctx.setupState = setupState;
    if (!project) throw new TaskEnd('FAILED', 'internal_error', `project not found: ${task.projectId}`);
    const signal = ctx.stop.signal;
    // A fork starts from its fork point and keeps the source's PR base branch (B-023, Q13b); the gate baseline below is
    // captured on this worktree, i.e. integrity is measured against the fork point, not the source's base (D-103).
    const source = task.forkedFrom && task.forkPoint ? deps.tasks.get(task.forkedFrom) : undefined;
    const forkBase = source ? { baseRef: task.forkPoint!, ...baseBranchOf(deps, source.id) } : (this.host.stackBase?.(task.id) ?? {});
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
    const flow = await this.loadTaskFlow(ctx, await this.chooseFlowName(ctx));
    await this.loadStepAgents(ctx, flow, false);
    // Cap for the whole task (D-121a): task → skill → flow → gates.yaml → settings.
    const maxIterations = task.maxIterations ?? ctx.skill?.maxIterations ?? flow.max_iterations ?? gates.loop.maxIterations ?? config.maxIterations;
    this.checkStopped(ctx);

    await runFlow(this.pausable(this.baseSyncable(this.flowHost(flow, source?.seq), flow)), { flow, maxIterations });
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
        ...(opts.budgetCap !== undefined ? { budgetCap: opts.budgetCap } : {}),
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
    // B-059: a base sync an earlier run left half done is finished (or the run refused) before the baseline is read.
    await this.finishBaseSync(ctx);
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
    const flow = await this.loadTaskFlow(ctx, stored.flow, true);
    // B-052: resume() checked the gate runs against the flow shape it could read synchronously; check again against
    // the flow this run actually loaded (from the base commit).
    if (!isStandardTask(stored)) {
      const history = deps.audit.list({ taskId: stored.id });
      const stages = history.filter((e) => e.type === 'gate_results').map((e) => e.payload as RecordedGateStage);
      const blocker = resumeBlocker(
        { state: stored.state, worktreePath: stored.worktreePath, iteration: stored.iteration, lastActiveState: lastActiveStateOf(history) },
        stages,
        opts.from,
        resumeFlowShape(flow),
      );
      if (blocker) throw new TaskEnd('FAILED', 'config_error', `cannot resume into ${opts.from}: ${blocker} (flow "${flow.name}")`);
    }
    await this.loadStepAgents(ctx, flow, true);
    // B-066: the repro lock of the earlier run (its last `repro_files_locked`), for the `fix` guard and `{{changed_tests}}`.
    const locked = deps.audit.list({ taskId: stored.id }).findLast((e) => e.type === 'repro_files_locked')?.payload as { files: string[]; hashes: Record<string, string | null> } | undefined;
    if (locked) ctx.reproLock = { files: locked.files, hashes: locked.hashes };
    const capped = deps.tasks.get(stored.id)?.maxIterations ?? ctx.skill?.maxIterations ?? flow.max_iterations ?? gates.loop.maxIterations ?? config.maxIterations;
    // An exhausted cap would end the very next round: resuming into IMPLEMENTING grants one more round (B-082: the
    // cap of this run is never below the round it reaches, so the end reason matches the round shown).
    const maxIterations = resumedRunMaxIterations(capped, { to: opts.from, iteration: ctx.iteration });
    this.checkStopped(ctx);
    // REVIEWING (B-019): the flow starts at its review step, on the committed diff as it is. IMPLEMENTING (B-020):
    // the state is already IMPLEMENTING (resumeTransition), so the step must not record that move again; the
    // findings of the last failed round come back from the audit. Stuck detection starts fresh in both cases.
    let resume: FlowResume;
    if (opts.from === 'REVIEWING') resume = { at: 'REVIEWING', ...(opts.note ? { note: opts.note } : {}) };
    else {
      const history = deps.audit.list({ taskId: stored.id });
      const last = lastRoundFindings(history, ctx.iteration);
      // B-116 (D-187): the writing step the earlier run would have entered next, not always the last one of the flow.
      const stepId = resumeWriteStep(flow.steps, history);
      const first = stepId !== undefined ? flow.steps.find((s) => s.id === stepId) : flow.steps.findLast(isWriteStep);
      // A `repro` step counts the files of its turn against the diff before it; a resumed one has no earlier round to compare with.
      const diff = first?.kind === 'repro' ? await this.collab(ctx, 'workspace_error', () => deps.workspace.diff(handle, { signal })) : undefined;
      resume = { at: 'IMPLEMENTING', ...(stepId !== undefined ? { stepId } : {}), ...(diff ? { diff } : {}), findings: last.findings, openReviewFindings: last.open, ...(opts.note ? { note: opts.note } : {}) };
    }
    await runFlow(this.pausable(this.baseSyncable(this.flowHost(flow), flow)), {
      flow,
      maxIterations,
      plan: stored.plan ?? '',
      resume,
      ...(locked ? { reproFiles: locked.files } : {}),
    });
  }


  /**
   * B-064: a `kind: coordinator` task runs no flow (`coordinator.ts`). It gets its own worktree (from the repo HEAD, never
   * committed to) so its read-only turns cannot touch the user's checkout and a snapshot before/after each turn is reliable.
   */
  private async coordinatorTask(ctx: RunContext): Promise<void> {
    const { deps } = this;
    const { task } = ctx;
    const co = this.host.coordinator;
    this.transition(ctx, 'PLANNING');
    const project = deps.projects.get(task.projectId);
    if (!project) throw new TaskEnd('FAILED', 'internal_error', `project not found: ${task.projectId}`);
    const store = co?.proposals;
    if (!co || !store) throw new TaskEnd('FAILED', 'config_error', 'coordinator proposals are not enabled');
    const signal = ctx.stop.signal;
    const handle = await this.collab(ctx, 'workspace_error', () => deps.workspace.create({ taskId: task.id, repoPath: project.path }, { signal }));
    ctx.handle = handle;
    deps.tasks.update(task.id, { branch: handle.branch, worktreePath: handle.cwd, baseRef: handle.baseRef });
    this.record({ type: 'workspace_created', taskId: task.id, branch: handle.branch, cwd: handle.cwd, baseRef: handle.baseRef, ...(handle.baseBranch ? { baseBranch: handle.baseBranch } : {}) }, 'system');
    this.checkStopped(ctx);
    const coordinateTurn = async (prompt: string, sessionId: string | undefined) => {
      const before = await this.snapshot(ctx);
      // Read-only twice over: the `coordinate` phase gets the plan tool set (D-89), and an empty write scope + no shell for G0.
      const r = await this.runAgent(ctx, 'implementer', 'coordinate', prompt, sessionId, { writeScopes: [[]], bash: false });
      const d = diffSnapshots(before, await this.snapshot(ctx));
      const changed = [...d.added, ...d.modified, ...d.removed].sort();
      if (changed.length > 0) {
        const findings = changed.map((f) => ({ file: f, line: 0, severity: 'major' as const, message: `${f} was changed by the coordinator, which must not modify files.`, source: 'aidev' }));
        this.record({ type: 'step_guard_failed', taskId: task.id, iteration: ctx.iteration, step: 'coordinate', guard: 'read_only', findings }, 'system');
        await this.restoreWorktree(ctx, 'step_guard');
      }
      return { ...r, changed };
    };
    await runCoordinatorLoop({
      taskId: task.id,
      epic: task.description,
      ...(epicSessionFlow(task) ? { sessionFlow: epicSessionFlow(task)! } : {}),
      maxTurns: () => co.maxTurns(),
      childLines: () => co.children(task.id).map((c) => childLine(c, co.dependsOn(c.id), deps.childSummary?.(c), deps.tasks.list({ rerunOf: c.id })[0])),
      allChildrenEnded: () => {
        const kids = co.children(task.id);
        return kids.length > 0 && kids.every((c) => isTerminalState(c.state));
      },
      proposals: () => store.list({ coordinatorTaskId: task.id }),
      takeRevisions: () => (co.takeRevisions?.(task.id) ?? []).map((r) => `- proposal ${r.proposalId}: ${r.instruction}`),
      createProposal: (p) => store.create({ coordinatorTaskId: task.id, kind: p.kind, payload: p.payload }),
      enter: (state, turn) => {
        ctx.iteration = turn;
        if (ctx.state !== state) this.transition(ctx, state);
        else deps.tasks.update(task.id, { iteration: turn });
      },
      checkBudget: () => this.checkBudget(ctx),
      turn: async (prompt, sessionId) => {
        // B-102 (D-174): an answer to a question about a proposal uses the same worktree and agent session; let it finish.
        while (this.asking) await this.askSettled;
        this.checkStopped(ctx);
        this.inTurn = true;
        try {
          return await coordinateTurn(prompt, sessionId);
        } finally {
          this.inTurn = false;
        }
      },
      waitForChange: () => this.coordinatorWait(ctx, () => co.waitForChange(task.id, signal)),
      takeSlot: () => this.coordinatorWait(ctx, () => co.takeSlot(task.id, signal)),
      waitForDecisions: () => this.coordinatorWait(ctx, () => co.waitForDecisions(task.id, signal)),
      record: (body, actor) => this.record(body, actor),
      checkStopped: () => this.checkStopped(ctx),
      done: (detail) => {
        // A stop or sign-off that landed together with the last decision wins (its own end, D-162).
        this.checkStopped(ctx);
        throw new TaskEnd('STOPPED', 'coordinator_done', detail);
      },
    });
  }

  /** A coordinator wait: an abort ends the run as a stop (or sign-off); one that raced a wake-up is caught right after it. */
  private async coordinatorWait<T>(ctx: RunContext, wait: () => Promise<T>): Promise<T> {
    let r: T;
    try {
      r = await wait();
    } catch (e) {
      this.checkStopped(ctx);
      throw e;
    }
    this.checkStopped(ctx);
    return r;
  }

  // ---------------------------------------------------------------- step functions (one per flow step kind, D-123)

  /**
   * `plan` step: PLANNING → planner turn → stored plan. Its G_PLAN is the flow's next step (a gate step running
   * `plan`, D-123). `forkedFrom`: seq of the fork source (B-023).
   */
  private async stepPlan(input: { feedback?: string; forkedFrom?: number; agent?: ResolvedAgent }): Promise<StepResult<{ plan: string }>> {
    const ctx = this.rc;
    const { task } = ctx;
    // B-052: the move into PLANNING belongs to the plan step (not recorded again right after a PLANNING setup).
    this.transition(ctx, 'PLANNING');
    const description = input.forkedFrom !== undefined ? `${forkNote(input.forkedFrom, task.forkPoint!)}\n\n${task.description}` : task.description;
    const plan = (await this.runAgent(ctx, 'implementer', 'plan', planPrompt({ task: description, skill: ctx.skill, feedback: input.feedback }), undefined, undefined, input.agent)).finalText.trim();
    this.deps.tasks.update(task.id, { plan });
    return { ok: true, plan };
  }

  /**
   * `approval` step: pauses only when the task enables approvePlan / approvePR when the step is reached, else passes at once.
   * Rejected plan → `next: 'plan'` with the comment as feedback; rejected PR → end STOPPED `pr_rejected`.
   */
  private async stepApproval(point: ApprovalKind): Promise<StepResult> {
    const ctx = this.rc;
    // B-106 (D-177): the stored flags, not the ones the run started with: the user may change them while the task runs.
    const now = this.deps.tasks.get(ctx.task.id) ?? ctx.task;
    if (!(point === 'plan' ? now.approvePlan : now.approvePR)) return { ok: true };
    this.transition(ctx, point === 'plan' ? 'AWAITING_PLAN_APPROVAL' : 'AWAITING_PR_APPROVAL');
    const d = await this.waitForApproval(ctx, point);
    if (d.approved) return { ok: true };
    if (point === 'plan') return { ok: false, findings: [], next: 'plan', feedback: d.comment?.trim() || 'The plan was rejected. Propose a different plan.' };
    if (d.changes) return { ok: false, findings: [], next: 'changes', feedback: d.changes };
    return { ok: false, findings: [], next: 'end', end: { state: 'STOPPED', reason: 'pr_rejected', detail: d.comment } };
  }

  /**
   * `implement` step = one round (D-24, D-121a): iteration + 1, IMPLEMENTING (not recorded again when the resume
   * already moved there, B-020), implementer turn with the previous round's findings (+ the resume note), commit,
   * then the round's diff (`roundDiff`; an empty diff fails the round, D-84).
   */
  private async stepImplement(input: {
    /** Undefined: the flow has no plan step (B-052). */
    plan: string | undefined;
    findings: Finding[];
    note?: string;
    /** D-176: what the user asked to change at the PR approval. */
    changeRequest?: string;
    alreadyImplementing?: boolean;
    /** The flow step's `allow_write` (D-123): G0 write scope of the turn (D-131). */
    allowWrite?: string[];
    /** The flow step's `prompt` (B-052), added to the implement prompt. */
    stepPrompt?: string;
    /** B-053: `repro` / `fix` get their own instructions in the prompt; `implement` (default) is unchanged. */
    kind?: 'implement' | 'repro' | 'fix';
    /** Test files the flow's `repro` steps wrote, named in the `fix` prompt. */
    reproFiles?: string[];
    /** B-066: id of the flow step (for `step_guard_failed`) and its roster agent. */
    stepId?: string;
    agent?: ResolvedAgent;
  }): Promise<StepResult<RoundDiff>> {
    const ctx = this.rc;
    const { deps } = this;
    const { task } = ctx;
    const handle = ctx.handle!;
    // B-072: before the round starts (iteration and state untouched), except the very first round of a run.
    if (ctx.iteration > 0) this.checkBudget(ctx);
    ctx.iteration++;
    if (!input.alreadyImplementing) this.transition(ctx, 'IMPLEMENTING');
    const { agent } = input;
    const handoffs = this.host.takeHandoffs?.(task.id, ctx.iteration) ?? [];
    // B-066: the turn's changes are compared only when a guard of the agent needs them (read-only, its own allow_write).
    const before = agent && (agent.access === 'read' || agent.allow_write) ? await this.snapshot(ctx) : undefined;
    await this.runAgent(
      ctx,
      'implementer',
      'implement',
      withHandoffs(
        implementPrompt({
          task: task.description,
          plan: input.plan,
          iteration: ctx.iteration,
          skill: ctx.skill,
          findings: input.findings,
          note: input.note,
          ...(input.changeRequest ? { changeRequest: input.changeRequest } : {}),
          stepPrompt: input.stepPrompt,
          ...(input.kind && input.kind !== 'implement' ? { kind: input.kind } : {}),
          ...(input.reproFiles ? { reproFiles: input.reproFiles } : {}),
        }),
        handoffs,
      ),
      undefined,
      implementScope(ctx.skill, input.allowWrite, agent),
      agent,
    );
    const blocked = await this.stepGuard(ctx, input.stepId ?? input.kind ?? 'implement', input.kind === 'fix', agent, before);
    if (blocked) return blocked;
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
      return { ok: false, findings: [{ file: '', line: 0, severity: 'major', message: 'no changes were made', source: 'aidev' }], next: 'on_fail' };
    }
    return { ok: true, diff, patch: capped.text };
  }

  private snapshot(ctx: RunContext): Promise<Snapshot> {
    return this.collab(ctx, 'workspace_error', () => snapshotWorktree(ctx.handle!.cwd, { signal: ctx.stop.signal }));
  }

  /**
   * B-066: the guards of an agent step, after the turn and before anything is committed. `before` (a snapshot taken before the
   * turn) is set only for an agent that is read-only or has its own `allow_write`: a read agent must change nothing, a writing
   * one nothing outside `allow_write` (G0 already blocks Claude's own writes; this also catches shell writes and other providers).
   * `reproLocked` (a `fix` step): every file of the repro lock must still have its locked hash. A broken guard is recorded
   * (`step_guard_failed`), the turn's uncommitted changes are discarded and the step fails with one finding per file.
   */
  private async stepGuard(ctx: RunContext, step: string, reproLocked: boolean, agent: ResolvedAgent | undefined, before: Snapshot | undefined): Promise<StepFail | undefined> {
    const finding = (file: string, message: string): Finding => ({ file, line: 0, severity: 'major', message, source: 'aidev' });
    let guard: 'read_only' | 'agent_scope' | 'repro_lock' | undefined;
    let findings: Finding[] = [];
    if (agent && before) {
      const d = diffSnapshots(before, await this.snapshot(ctx));
      const changed = [...d.added, ...d.modified, ...d.removed].sort();
      const allow = agent.allow_write;
      if (agent.access === 'read' && changed.length > 0) {
        guard = 'read_only';
        findings = changed.map((f) => finding(f, `${f} was changed by agent "${agent.name}", which has read-only access (access: read); this step must not modify files.`));
      } else if (allow) {
        const outside = changed.filter((f) => !matchesAny(allow, f));
        if (outside.length > 0) {
          guard = 'agent_scope';
          findings = outside.map((f) => finding(f, `${f} is outside the paths agent "${agent.name}" may write (allow_write: ${allow.join(', ') || '(nothing)'}). Leave this file unchanged.`));
        }
      }
    }
    const lock = ctx.reproLock;
    if (!guard && reproLocked && lock) {
      const changed: string[] = [];
      for (const f of lock.files) if (((await hashFile(join(ctx.handle!.cwd, f))) ?? null) !== (lock.hashes[f] ?? null)) changed.push(f);
      if (changed.length > 0) {
        guard = 'repro_lock';
        findings = changed.map((f) => finding(f, `${f} is a reproducing test written by the repro step and is locked; the fix step must not modify, move or delete it. Leave it as it was and fix the product code instead.`));
      }
    }
    if (!guard) return undefined;
    this.record({ type: 'step_guard_failed', taskId: ctx.task.id, iteration: ctx.iteration, step, ...(agent ? { agent: agent.name } : {}), guard, findings }, 'system');
    await this.restoreWorktree(ctx, 'step_guard');
    return { ok: false, findings, next: 'on_fail' };
  }

  /**
   * `gate` step of one stage: plan → G_PLAN, g1 → G1, g2 → G2, g3 (`verdict`) → G3, g4 (`diff-size`) → G4.
   * env_error re-runs the stage (D-21, D-03; terminal when the retries run out). D-91: the worktree is restored
   * after a failed g1/g2 step and after the last g1/g2 step before the next non-gate step (`restorePoints`; `standard`: after G2 or a failed G1). Fail: the failed gates' findings (G3: the review's findings
   * when it has any, which also stay open for VERIFYING_FINDINGS; G4 clears the open review findings); a failed
   * G_PLAN ends the task (D-22), any other stage follows the step's `on_fail`. `flowInput`: flow name, step id and,
   * for a step whose gates are not the stage's default set, its gate list (B-051).
   */
  private async stepGate(
    stage: GateStage,
    input: Pick<GateStageInput, 'plan' | 'review' | 'diff'>,
    flowInput: Pick<GateStageInput, 'flow' | 'step' | 'gates'> = {},
    /** D-91 by flow (B-052, `restorePoints`): restore after this g1/g2 step even when it passes. */
    restoreAfterPass = stage === 'g2',
  ): Promise<StepResult> {
    const ctx = this.rc;
    this.transition(ctx, STAGE_STATE[stage]);
    const results = await this.runGateStage(ctx, ctx.gates!, stage, { ...input, ...flowInput });
    const failed = results.some((r) => r.status === 'fail');
    if (failed && stage === 'plan') {
      const findings = this.gateFindings(results);
      return { ok: false, findings, next: 'end', end: { state: 'FAILED', reason: 'plan_gate_failed', detail: findings.map((f) => f.message).join('; ') } };
    }
    if ((stage === 'g1' || stage === 'g2') && (failed || restoreAfterPass)) await this.restoreWorktree(ctx, stage);
    if (!failed) return { ok: true };
    if (stage === 'g3') {
      const review = input.review!;
      return { ok: false, findings: review.findings.length > 0 ? review.findings : this.gateFindings(results), next: 'on_fail', openReviewFindings: review.findings };
    }
    return { ok: false, findings: this.gateFindings(results), next: 'on_fail', ...(stage === 'g4' ? { openReviewFindings: [] } : {}) };
  }

  /**
   * `review` step: first VERIFYING_FINDINGS when the previous review left open findings (D-25, SPEC §6.2; the
   * unresolved ones fail the round and stay open, D-05), then REVIEWING: reviewer turn, unparsable JSON retried
   * once then FAILED (SPEC §4), and a "fail" verdict without findings gets a synthetic major finding (D-36).
   * Passing means "reviewed": the verdict itself is judged by the following G3 (`verdict`) gate.
   */
  private async stepReview(input: {
    plan: string | undefined;
    patch: string;
    openReviewFindings: Finding[];
    agent?: ResolvedAgent;
    stepId?: string;
    /** B-067: the step's `agents` (several reviewers) and their merge rule. */
    reviewers?: ResolvedAgent[];
    merge?: ReviewMerge;
  }): Promise<StepResult<{ review: ReviewResult }>> {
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
      if (unresolved.length > 0) return { ok: false, findings: unresolved, next: 'on_fail', openReviewFindings: unresolved };
    }

    if (ctx.state !== 'REVIEWING') this.transition(ctx, 'REVIEWING');
    if (input.reviewers) return this.multiReview(ctx, input.stepId ?? 'review', input.plan, input.patch, input.reviewers, input.merge ?? 'all-pass');
    // B-066: a read-only agent's review must leave the worktree as it was (the providers' review phase is read-only already).
    const before = input.agent?.access === 'read' ? await this.snapshot(ctx) : undefined;
    const review = await this.runReview(ctx, input.plan, input.patch, input.agent);
    const blocked = await this.stepGuard(ctx, input.stepId ?? 'review', false, input.agent, before);
    if (blocked) return blocked;
    // D-36: a "fail" verdict without findings must not slip through the threshold-based G3.
    if (review.verdict === 'fail' && review.findings.length === 0) {
      review.findings.push({ id: 'F0', file: '', line: 0, severity: 'major', message: 'reviewer verdict fail without findings', source: 'review' });
    }
    return { ok: true, review };
  }

  /**
   * B-067: REVIEWING with several reviewers. They run in parallel, each in its own fresh read-only session through its provider's
   * turn slot (D-124; the wait is not part of the turn timeout); each records its own `review` event (with `agent`), findings carry
   * `source` = the agent's name, and D-36 applies per reviewer. A stop or the budget (STOPPED) ends the task as with one reviewer;
   * any other failure of a reviewer (model, quota, unparsable JSON after its retry, timeout) is its vote `error`, which the merge
   * rule handles (`mergeReviews`). `review_merged` records the outcome; G3 judges its findings. Usage adds up under the reviewer role.
   */
  private async multiReview(ctx: RunContext, stepId: string, plan: string | undefined, patch: string, reviewers: ResolvedAgent[], merge: ReviewMerge): Promise<StepResult<{ review: ReviewResult }>> {
    const readOnly = reviewers.filter((a) => a.access === 'read');
    const before = readOnly.length > 0 ? await this.snapshot(ctx) : undefined;
    const settled = await Promise.allSettled(reviewers.map((a) => this.runReview(ctx, plan, patch, a, a.name)));
    for (const r of settled) if (r.status === 'rejected' && !(r.reason instanceof TaskEnd && r.reason.state === 'FAILED')) throw r.reason;
    this.checkStopped(ctx);
    if (before) {
      // One snapshot around the parallel turns: a change cannot be told apart by reviewer, so it is reported for the read-only ones.
      const blocked = await this.stepGuard(ctx, stepId, false, { ...readOnly[0]!, name: readOnly.map((a) => a.name).join(', ') }, before);
      if (blocked) return blocked;
    }
    let firstError: TaskEnd | undefined;
    const outcomes: ReviewerOutcome[] = reviewers.map((a, k) => {
      const r = settled[k]!;
      const providerId = ctx.agentProviders?.[`reviewer:${a.name}`]?.id;
      const base = { agent: a.name, ...(providerId ? { providerId } : {}) };
      if (r.status === 'rejected') {
        const e = r.reason as TaskEnd;
        firstError ??= e;
        return { ...base, error: `${e.reason}${e.detail ? `: ${e.detail}` : ''}` };
      }
      const review = r.value;
      // D-36, per reviewer.
      if (review.verdict === 'fail' && review.findings.length === 0) {
        review.findings.push({ id: 'F0', file: '', line: 0, severity: 'major', message: 'reviewer verdict fail without findings', source: a.name });
      }
      return { ...base, review: { verdict: review.verdict, findings: review.findings.map((f) => ({ ...f, id: `${a.name}/${f.id ?? 'F'}` })) } };
    });
    const merged = mergeReviews(merge, outcomes);
    // B-068: duplicates of different reviewers become one finding with `sources`; G3 counts after this.
    // A Decider error keeps both findings (recorded as decider_error and in the pair's decision).
    const isSame = async (a: Finding, b: Finding) => {
      try {
        return await this.deps.decider.isSameFinding({ taskDescription: ctx.task.description, a, b, signal: ctx.stop.signal });
      } catch (e) {
        this.record({ type: 'decider_error', taskId: ctx.task.id, call: 'isSameFinding', error: errorMessage(e), fallback: { same: false } }, 'system');
        throw e;
      }
    };
    const dedup = merged.error ? { findings: merged.findings, pairs: [], decisions: [] } : await dedupeFindings(merged.findings, isSame);
    this.checkStopped(ctx);
    if (dedup.pairs.length > 0) {
      this.record(
        { type: 'finding_dedup', taskId: ctx.task.id, iteration: ctx.iteration, step: stepId, pairs: dedup.pairs, decisions: dedup.decisions },
        dedup.decisions.some((d) => d.source === 'jev') ? 'jev' : 'system',
      );
    }
    merged.findings = dedup.findings;
    this.record(
      { type: 'review_merged', taskId: ctx.task.id, iteration: ctx.iteration, step: stepId, merge, verdicts: merged.verdicts, verdict: merged.verdict, findings: merged.findings, ...(merged.error ? { error: merged.error } : {}) },
      'system',
    );
    if (merged.error) throw new TaskEnd('FAILED', firstError?.reason ?? 'agent_error', merged.error);
    return { ok: true, review: { verdict: merged.verdict, findings: merged.findings } };
  }

  /** `pr` step: restore the worktree, last stop check (D-41), create the PR, PR_CREATED. Errors end FAILED `pr_error`. */
  private async stepPr(input: { plan: string | undefined }): Promise<StepResult> {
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
          body: `${task.description}\n\n${input.plan !== undefined ? `## Plan\n${input.plan}\n\n` : ''}_Generated by aidev in ${ctx.iteration} iteration(s)._`,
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
  private async runReview(
    ctx: RunContext,
    plan: string | undefined,
    patch: string,
    agent?: ResolvedAgent,
    /** B-067: `source` of the findings (several reviewers: the agent's name); unset = `review`. */
    source?: string,
  ): Promise<ReviewResult> {
    const first = await this.runAgent(
      ctx,
      'reviewer',
      'review',
      reviewPrompt({ task: ctx.task.description, plan, iteration: ctx.iteration, diff: patch, skill: ctx.skill }),
      undefined,
      undefined,
      agent,
    );
    const provider = agent ? this.agentProvider(ctx, 'reviewer', agent) : this.providerFor(ctx, 'reviewer');
    const withSource = (p: ReturnType<typeof parseReview>): ReturnType<typeof parseReview> =>
      p.ok && source ? { ok: true, review: { ...p.review, findings: p.review.findings.map((f) => ({ ...f, source })) } } : p;
    let parsed = withSource(parseReview(first.finalText));
    this.recordReview(ctx, 1, parsed, provider, agent, source !== undefined);
    if (parsed.ok) return parsed.review;

    const second = await this.runAgent(ctx, 'reviewer', 'review', reviewRetryPrompt({ iteration: ctx.iteration, error: parsed.error }), first.sessionId, undefined, agent);
    parsed = withSource(parseReview(second.finalText));
    this.recordReview(ctx, 2, parsed, provider, agent, source !== undefined);
    if (parsed.ok) return parsed.review;
    throw new TaskEnd('FAILED', 'review_parse_error', parsed.error);
  }

  private recordReview(ctx: RunContext, attempt: number, parsed: ReturnType<typeof parseReview>, provider: AgentProvider, agent?: ResolvedAgent, vote = false): void {
    this.record(
      {
        type: 'review',
        taskId: ctx.task.id,
        iteration: ctx.iteration,
        attempt,
        role: 'reviewer',
        providerId: provider.id,
        ...(agent ? { agent: agent.name } : {}),
        ...(vote ? { vote: true as const } : {}),
        ...(parsed.ok ? { review: parsed.review } : { parseError: parsed.error }),
      },
      agentActor('reviewer', provider),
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

  /**
   * B-066: the provider of a roster agent (cached by role and name for the run: an agent used on a plan/writing step and on a review
   * step is resolved once per role). Resolved by the agent's own provider id: in the step's role,
   * except that a read-only non-Claude agent on a plan/writing step is looked up among the reviewers (the read-only providers; only
   * Claude implements, Q15). Without a resolver (tests, fake mode) the step role's provider runs it.
   */
  private agentProvider(ctx: RunContext, role: AgentRole, agent: ResolvedAgent): AgentProvider {
    const key = `${role}:${agent.name}`;
    const cached = ctx.agentProviders?.[key];
    if (cached) return cached;
    let provider: AgentProvider;
    if (this.deps.resolveProvider) {
      const lookup: AgentRole = role === 'implementer' && agent.access === 'read' && agent.provider !== 'claude' ? 'reviewer' : role;
      try {
        provider = this.deps.resolveProvider(lookup, agent.provider);
      } catch (e) {
        throw new TaskEnd('FAILED', 'agent_error', `agent "${agent.name}": ${errorMessage(e)}`);
      }
    } else {
      provider = role === 'implementer' ? this.deps.implementer : this.deps.reviewer;
    }
    ctx.agentProviders = { ...ctx.agentProviders, [key]: provider };
    return provider;
  }

  /**
   * B-066: model/effort of a roster agent's turn. The agent's own `model`/`effort` win over everything (task, skill, Settings); what
   * it leaves unset comes from the step role's usual chain (task > skill, D-128; Settings in the provider) only when the agent runs
   * the provider that chain is for — a model name never crosses vendors (D-101).
   */
  private agentModel(ctx: RunContext, role: AgentRole, provider: AgentProvider, agent: ResolvedAgent): { model?: string; effort?: string } {
    let same = false;
    try {
      same = this.providerFor(ctx, role).id === provider.id;
    } catch {
      /* the role's own provider cannot be resolved: nothing to inherit */
    }
    const chain = same ? skillAwareAgent(ctx, role, provider.id) : {};
    const model = agent.model ?? chain.model;
    const effort = agent.effort ?? chain.effort;
    return { ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) };
  }

  /**
   * B-108: model/effort of one turn, as passed to the provider and recorded with its prompt (`agent_prompt.model`), so the
   * timeline shows what ran even when it came from Settings. Order: the roster agent's own value (B-066) > the task > the
   * skill (`agentModel` / `skillAwareAgent`) > for a coordinator, Settings `defaultCoordinator` > the Settings default of
   * the role. A Settings default applies only to the provider Settings names for that role (D-101), judged by the
   * provider the turn is meant for (the agent's, else task > skill > Settings), not by the object that runs it (fake mode
   * runs every turn on one fake provider). Before this the Settings default was added inside the server's provider and
   * never recorded; passing it here gives the same model.
   */
  private turnModel(ctx: RunContext, role: AgentRole, provider: AgentProvider, agent?: ResolvedAgent): { model?: string; effort?: string } {
    const own = agent ? this.agentModel(ctx, role, provider, agent) : skillAwareAgent(ctx, role, provider.id);
    const defaults = this.deps.agentDefaults?.();
    const t = ctx.task;
    const meantFor = agent ? agent.provider : (((role === 'implementer' ? t.implementerProvider : t.reviewerProvider) ?? ctx.skill?.agents?.[role]?.provider) ?? defaults?.[role]?.provider);
    // A read-only non-Claude agent on a plan/writing step runs among the reviewers (`agentProvider`): their default applies.
    const settingsRole: AgentRole = agent && role === 'implementer' && agent.access === 'read' && agent.provider !== 'claude' ? 'reviewer' : role;
    const def = defaults?.[settingsRole];
    const settings = def && def.provider === meantFor ? def : undefined;
    const coordinator = !agent && role === 'implementer' && t.kind === 'coordinator' ? this.deps.coordinatorDefault?.() : undefined;
    const model = own.model ?? coordinator?.model ?? settings?.model;
    const effort = own.effort ?? coordinator?.effort ?? settings?.effort;
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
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
    extra: Pick<GateStageInput, 'plan' | 'review' | 'diff' | 'flow' | 'step' | 'gates'>,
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
      this.record({ type: 'gate_results', taskId: ctx.task.id, stage, iteration: ctx.iteration, attempt, ...(extra.step ? { step: extra.step } : {}), results, ...waited }, 'gate');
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
  private async restoreWorktree(ctx: RunContext, stage: 'g1' | 'g2' | 'pr' | 'resume' | 'rebase' | 'step_guard'): Promise<void> {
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
    scope?: TurnScope,
    /** B-066: the flow step's roster agent: its provider, model/effort and `prompt` (added at the end of the prompt). */
    agent?: ResolvedAgent,
  ): Promise<{ finalText: string; sessionId: string }> {
    // B-072: the plan turn is never cut off (nothing is written yet); implement rounds check in stepImplement.
    if (phase === 'review') this.checkBudget(ctx);
    const provider = agent ? this.agentProvider(ctx, role, agent) : this.providerFor(ctx, role);
    if (agent) prompt = agentPrompt(prompt, phase, agent);
    // B-112 (D-183): a temporary provider error (overloaded, 5xx, a dropped connection) does not end the session: the same
    // turn runs again after a wait, a few times. The slot is given back while waiting; Stop ends the wait.
    const delays = this.config.agentRetryDelaysMs;
    for (let attempt = 0; ; attempt++) {
      let release: () => void;
      try {
        release = await this.host.acquireAgentSlot(provider.id, ctx.stop.signal);
      } catch (e) {
        if (ctx.stop.signal.aborted) throw new TaskEnd('STOPPED', 'user_stop');
        throw e;
      }
      let failed: TaskEnd;
      try {
        return await this.agentTurn(ctx, provider, role, phase, attempt === 0 ? prompt : retryPrompt(prompt, phase), sessionId, scope, agent);
      } catch (e) {
        const waitMs = delays[attempt];
        if (!(e instanceof TaskEnd) || e.reason !== 'agent_error' || waitMs === undefined || !isTransientAgentError(e.detail)) throw e;
        failed = e;
      } finally {
        release();
      }
      const waitMs = delays[attempt]!;
      this.record(
        { type: 'agent_retry', taskId: ctx.task.id, role, providerId: provider.id, phase, iteration: ctx.iteration, ...(agent ? { agent: agent.name } : {}), ...turnStepOf(ctx, phase), attempt: attempt + 1, retries: delays.length, waitMs, error: failed.detail ?? '' },
        'system',
      );
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          ctx.stop.signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, waitMs);
        ctx.stop.signal.addEventListener('abort', done, { once: true });
        if (ctx.stop.signal.aborted) done();
      });
      if (ctx.stop.signal.aborted) throw new TaskEnd('STOPPED', 'user_stop');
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
    scope: TurnScope = {},
    agent?: ResolvedAgent,
  ): Promise<{ finalText: string; sessionId: string }> {
    const actor = agentActor(role, provider);
    // B-108: every event of the turn names the roster agent too, so turns that run side by side (several reviewers) stay apart.
    // B-113: a turn of a flow step names the step (an "ask" turn belongs to no step).
    const base = { taskId: ctx.task.id, role, providerId: provider.id, phase, iteration: ctx.iteration, ...(agent ? { agent: agent.name } : {}), ...turnStepOf(ctx, phase) };
    // Model/effort of this turn (`turnModel`): task (B-005) > skill (B-031) > Settings; none → not passed, the provider
    // keeps its own default. A roster agent's own values win (B-066, `agentModel`).
    const { model, effort } = this.turnModel(ctx, role, provider, agent);
    // Each roster agent keeps its own implementer session (plan/writing steps); a reviewer agent starts fresh like the reviewer.
    const ownSession = agent ? (role === 'implementer' ? ctx.agentSessions?.[agent.name] : undefined) : role === 'implementer' ? ctx.implementerSession : undefined;
    this.record({ type: 'agent_prompt', ...base, prompt, ...(model ? { model } : {}), ...scope, ...(agent ? { agent: agent.name } : {}) }, actor);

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
        .run({
          cwd: ctx.handle!.cwd,
          prompt,
          sessionId: sessionId ?? ownSession,
          signal,
          model,
          effort,
          ...scope,
          ...(role === 'implementer' && phase === 'implement' ? this.editFeedback(ctx) : {}),
        })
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
          ctx.budgetUsed = (ctx.budgetUsed ?? 0) + budgetTokens(event);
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
    if (agent) {
      if (role === 'implementer') ctx.agentSessions = { ...ctx.agentSessions, [agent.name]: done.sessionId };
    } else if (role === 'implementer' && ctx.implementerSession !== done.sessionId) {
      ctx.implementerSession = done.sessionId;
      this.deps.tasks.update(ctx.task.id, { implementerSessionId: done.sessionId });
    }
    // B-108: who ran the last plan/writing turn, and each named agent's session, are stored: a question to the session
    // (also after it ended) goes to that agent, in its own conversation. Only flows that name agents have anything to store.
    if (role === 'implementer' && (agent || ctx.roster)) {
      if (phase === 'plan' || phase === 'implement') ctx.lastAgent = agent?.name ?? null;
      const stored = this.deps.tasks.getAgentSessions(ctx.task.id);
      this.deps.tasks.setAgentSessions(ctx.task.id, { last: ctx.lastAgent !== undefined ? ctx.lastAgent : stored.last, sessions: { ...stored.sessions, ...ctx.agentSessions } });
    }
    return { finalText: done.finalText, sessionId: done.sessionId };
  }

  /**
   * B-048: the `onEdit` callback of an implement turn when gates.yaml has `on: edit` gates (Claude runs it from a
   * `PostToolUse` hook; other providers ignore it). Records `fast_feedback` when a gate matched; never throws.
   */
  private editFeedback(ctx: RunContext): Pick<AgentRunInput, 'onEdit'> {
    const gates = ctx.gates;
    if (!gates?.runOnEdit || !gates.hasEditGates?.()) return {};
    const runOnEdit = gates.runOnEdit.bind(gates);
    const onEdit = async (file: string, signal: AbortSignal) => {
      const started = Date.now();
      const iteration = ctx.iteration;
      try {
        const results = await runOnEdit(file, signal, { iteration, description: ctx.task.description, projectId: ctx.task.projectId });
        if (results.length > 0) {
          this.record(
            {
              type: 'fast_feedback',
              taskId: ctx.task.id,
              iteration,
              file,
              results: results.map((r) => ({ gate: r.gate, status: r.status, findings: r.findings.length })),
              durationMs: Date.now() - started,
            },
            'gate',
          );
        }
        return results;
      } catch {
        return [];
      }
    };
    return { onEdit };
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
      this.asked = 0;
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

  /**
   * B-072: at an agent-turn boundary, end the task STOPPED `budget` when it has used up its token cap
   * (task → skill → settings). Work already committed stays; resume with a higher cap continues it.
   */
  private checkBudget(ctx: RunContext): void {
    const cap = effectiveBudgetCap(this.deps.tasks.get(ctx.task.id) ?? ctx.task, ctx.skill, this.host.config.defaultBudgetCap);
    if (cap === null) return;
    // B-109: budget tokens (cache reads count a tenth, output five times: `BUDGET_WEIGHTS`), not the plain total.
    const used = Math.round(ctx.priorTokens + (ctx.budgetUsed ?? 0));
    if (used >= cap) throw new TaskEnd('STOPPED', 'budget', `token budget used up: ${used} of ${cap} budget tokens`);
  }

  private checkStopped(ctx: RunContext): void {
    if (ctx.stop.signal.aborted) throw new TaskEnd('STOPPED', 'user_stop');
  }

  private transition(ctx: RunContext, to: TaskState, end?: { reason: EndReason; detail?: string }): void {
    if (!isTerminalState(to)) this.checkStopped(ctx);
    const setup = ctx.setupState;
    ctx.setupState = undefined;
    if (setup !== undefined && setup === to && ctx.state === to) {
      // The first step enters the state the setup already moved to (B-052): keep the stored iteration current only.
      this.deps.tasks.update(ctx.task.id, { iteration: ctx.iteration });
      return;
    }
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

/**
 * B-112 (D-183): is this agent error one that usually goes away by itself? Only server-side overload and outage answers
 * and dropped connections: an error about the request itself (a model that does not exist, a spent quota or usage limit, a
 * rejected key, a prompt that is too long) would fail the same way again, so it is never retried.
 */
export function isTransientAgentError(message: string | null | undefined): boolean {
  const m = message ?? '';
  if (/usage limit|quota|credit|billing|rate.?limit|\b4\d\d\b/i.test(m)) return false;
  return /\boverloaded(_error)?\b|\b(api error|status( code)?|http):? ?(500|502|503|504|529)\b|\binternal server error\b|\bbad gateway\b|\bservice unavailable\b|\bgateway time-?out\b|\bECONNRESET\b|\bETIMEDOUT\b|\bEAI_AGAIN\b|\bsocket hang up\b|\bfetch failed\b|\bconnection error\b/i.test(m);
}

/** B-112: the prompt of a turn that is run again. A writing turn may have left part of its work in the worktree. */
function retryPrompt(prompt: string, phase: AgentPhase): string {
  if (phase !== 'implement') return prompt;
  return `${prompt}\n\nNote: an earlier attempt at this step was cut off by a temporary server error. The worktree may already contain part of the work. Look at what is there first and continue from it; do not start over or undo it.`;
}

/** Plan-prompt preamble of a forked task (B-023). */
function forkNote(seq: number, sha: string): string {
  return `Note: this task was forked from #${seq} at ${sha.slice(0, 12)}. The worktree already contains the changes committed up to that point; build on them and plan only the remaining work.`;
}
