import type { AgentEvent } from '../providers/types.js';
import type { AgentPhase } from '../providers/phase.js';
import type { GateResult, GateStage } from '../gates/types.js';
import type { FindingResolution, FindingSameness, FlowChoice, SkillChoice } from '../decider/types.js';
import type { DedupPair } from './findings.js';
import type { DiffResult, PullRequestResult } from '../workspace/types.js';
import type { EndReason, Finding, ReviewResult, TaskState } from '../types.js';
import type { ResumeState } from './stateMachine.js';
import type { ReviewMerge } from '../flows/schema.js';
import type { ReviewVote } from './review.js';

export type AgentRole = 'implementer' | 'reviewer';

/** Agent choice given with a resume (B-019); a field left out keeps the task's value. */
export interface ResumeAgentOverride {
  provider?: string;
  model?: string | null;
  effort?: string | null;
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
}

/**
 * Everything the orchestrator reports. Each event is also written to the audit log
 * with `type` as the audit type; the emitted copy carries `auditId` and `ts`
 * (usable as the SSE event id).
 */
/** Per-task agent choice as stored on the task (null = not chosen). */
export interface AgentChoice {
  provider: string | null;
  model: string | null;
  effort: string | null;
}

export type OrchestratorEventBody =
  | {
      type: 'task_created';
      taskId: string;
      description: string;
      skill: string | null;
      approvePlan: boolean;
      approvePR: boolean;
      maxIterations: number | null;
      /** Token cap given at creation (B-072); absent when none. */
      budgetCap?: number;
      /** Only present when the task chose an agent setting (B-007). */
      implementer?: AgentChoice;
      reviewer?: AgentChoice;
    }
  | { type: 'task_state'; taskId: string; from: TaskState; to: TaskState; iteration: number; reason?: EndReason; detail?: string }
  /**
   * A FAILED/STOPPED task was resumed by the user (B-019, D-103); recorded right before the
   * `task_state` from → to. `iteration` continues from the stored value (D-24); `reviewer` is the
   * override given with the resume, if any; `previousEnd` is the end the task had before.
   */
  | {
      type: 'task_resumed';
      taskId: string;
      from: TaskState;
      to: ResumeState;
      by: 'user';
      iteration: number;
      previousEnd: { reason: EndReason | null; detail: string | null };
      reviewer?: ResumeAgentOverride;
      /** User guidance for the first implement round after the resume, redacted (B-020). */
      note?: string;
      /** New iteration cap given with the resume (B-020). */
      maxIterations?: number;
      /** New token cap given with the resume (B-072). */
      budgetCap?: number;
    }
  /** A task was created by forking another (B-023): `from` = source task id, `sha` = the commit its worktree starts from. */
  | { type: 'task_forked'; taskId: string; from: string; fromSeq: number | null; sha: string }
  /**
   * B-115: the user ran an ended session again from the start. `task_rerun` is recorded on the old session (`by` = the new
   * one), `task_rerun_of` on the new one (`of` = the old one; `moved` = sessions that waited for the old one and now wait for
   * the new one).
   */
  | { type: 'task_rerun'; taskId: string; by: string; bySeq: number }
  | { type: 'task_rerun_of'; taskId: string; of: string; ofSeq: number; moved: { taskId: string; seq: number }[] }
  | { type: 'workspace_created'; taskId: string; branch: string; cwd: string; baseRef: string; baseBranch?: string }
  | { type: 'skill_selected'; taskId: string; skill: string | null; auto: boolean; choice?: SkillChoice }
  /** B-054: the Decider chose the flow (only recorded when it was really asked, or chose something other than `standard`). */
  | { type: 'flow_selected'; taskId: string; flow: string; choice: FlowChoice }
  /** `agent` (B-066): the roster agent of the flow step, only when the step names one. `step` (B-113): id of the flow step that runs the turn. */
  | { type: 'agent_prompt'; taskId: string; role: AgentRole; providerId: string; phase: AgentPhase; iteration: number; step?: string; prompt: string; model?: string; writeScopes?: string[][]; bash?: false; agent?: string }
  | { type: 'agent_event'; taskId: string; role: AgentRole; providerId: string; phase: AgentPhase; iteration: number; step?: string; event: AgentEvent; /** B-108: as on `agent_prompt` */ agent?: string }
  /** A tool call denied by G0; also present as the `agent_event` it came from (D-69). */
  | { type: 'tool_blocked'; taskId: string; role: AgentRole; providerId: string; phase: AgentPhase; iteration: number; name: string; blocked: unknown }
  /** `waitedMs` (B-027): time this attempt queued for the project's gate lock; only present when it had to queue. */
  /** `step` (B-116): id of the flow step that ran the gates. */
  | { type: 'gate_results'; taskId: string; stage: GateStage; iteration: number; attempt: number; step?: string; results: GateResult[]; waitedMs?: number }
  /**
   * B-048: the `on: edit` gates run after the implementer wrote `file` (Claude only). Recorded only when at least
   * one gate matched the file. `status` `timeout` = skipped after its time limit. Not a round, never blocks.
   */
  | { type: 'fast_feedback'; taskId: string; iteration: number; file: string; results: { gate: string; status: string; findings: number }[]; durationMs: number }
  | { type: 'commit'; taskId: string; iteration: number; sha: string | null }
  /**
   * B-066: a writing step broke a guard of its agent and failed; the turn's uncommitted changes were discarded. `read_only`: an
   * `access: read` agent changed files; `agent_scope`: files outside the agent's `allow_write`; `repro_lock`: a `fix` step changed a
   * file the `repro` step wrote (hash differs from `repro_files_locked`). Only recorded when a guard fails.
   */
  | { type: 'step_guard_failed'; taskId: string; iteration: number; step: string; agent?: string; guard: 'read_only' | 'agent_scope' | 'repro_lock'; findings: Finding[] }
  /** B-066: hashes of the files the `repro` steps wrote (null = the file is absent), after each passing `repro` step; a resume reads the last one. */
  | { type: 'repro_files_locked'; taskId: string; iteration: number; files: string[]; hashes: Record<string, string | null> }
  /** Uncommitted files (gate artifacts) discarded after a gate stage or before the PR (D-85). Only recorded when non-empty. */
  | { type: 'workspace_restored'; taskId: string; iteration: number; stage: 'g1' | 'g2' | 'pr' | 'resume' | 'rebase' | 'step_guard'; discarded: string[] }
  /** `diff.patch` is capped (OrchestratorConfig.maxPatchChars); `truncated` says whether it was cut. */
  | { type: 'diff'; taskId: string; iteration: number; diff: DiffResult; truncated: boolean }
  /** The Decider threw; the orchestrator used the fallback answer instead (D-38). */
  /** B-112 (D-183): an agent turn ended with a temporary provider error and is run again after `waitMs` (`attempt` of `retries`). */
  | { type: 'agent_retry'; taskId: string; role: AgentRole; providerId: string; phase: AgentPhase; iteration: number; step?: string; agent?: string; attempt: number; retries: number; waitMs: number; error: string }
  | { type: 'decider_error'; taskId: string; call: 'chooseSkill' | 'chooseFlow' | 'isFindingResolved' | 'isSameFinding'; error: string; fallback: unknown }
  | { type: 'finding_check'; taskId: string; iteration: number; finding: Finding; resolution: FindingResolution }
  | { type: 'review'; taskId: string; iteration: number; attempt: number; role?: 'reviewer'; providerId?: string; agent?: string; /** B-067: one reviewer's vote of a `review_merged` step. */ vote?: true; review?: ReviewResult; parseError?: string }
  /**
   * B-067: the combined result of a review step with several reviewers (`agents`): each reviewer's verdict (`error` = the reviewer
   * failed after its retry; `error` says why), the merged verdict and findings (what G3 counts). `error` at the top: the step failed
   * because of reviewer errors under its merge rule (the task then ends FAILED).
   */
  /** B-068: near-duplicate findings of several reviewers asked to `Decider.isSameFinding` (only when at least one pair was asked). */
  | { type: 'finding_dedup'; taskId: string; iteration: number; step: string; pairs: DedupPair[]; decisions: (FindingSameness & { error?: string })[] }
  | {
      type: 'review_merged';
      taskId: string;
      iteration: number;
      step: string;
      merge: ReviewMerge;
      verdicts: ReviewVote[];
      verdict: 'pass' | 'fail';
      findings: Finding[];
      error?: string;
    }
  /**
   * B-057: after this task's commit, its changed files (`diff.files`, cumulative vs base) share `files` with
   * another running / approval-waiting task of the same project. `taskIds` = both tasks (sorted);
   * `crossEventId` = the `cross_events` row (kind `overlap`). Only recorded when there is an overlap.
   */
  | { type: 'overlap_detected'; taskId: string; taskIds: string[]; files: string[]; crossEventId: number }
  /**
   * B-058: the dependencies of `taskId` changed (actor `user`): `added` or `removed`, `deps` = the full list
   * afterwards; `crossEventId` when it came from a cross-event decision.
   */
  | { type: 'deps_changed'; taskId: string; added?: TaskDepRef; removed?: TaskDepRef; deps: TaskDepRef[]; crossEventId?: number }
  /** B-058: a running task is held at a step boundary until every task in `waitingOn` is PR_CREATED. Only recorded when it happens. */
  | { type: 'task_paused'; taskId: string; waitingOn: WaitingOn[] }
  /** B-058: the hold ended (dependencies met or removed); the next step starts now. */
  | { type: 'task_unpaused'; taskId: string }
  /** B-058: a `stack` task's worktree starts from `sha`, the last commit of `on`'s branch; PR base = `on`'s base branch (Q13b). */
  | { type: 'task_stacked'; taskId: string; on: string; onSeq: number | null; sha: string; baseBranch?: string }
  /** B-058: the user decided an open cross-session event (recorded on each task it involves). */
  | { type: 'cross_event_decided'; taskId: string; crossEventId: number; kind: string; action: CrossEventAction; taskIds: string[]; first?: string }
  /**
   * B-060: a review finding of task `from` (session #`fromSeq`) is in a file that this task also changed; proposed to the
   * user as a `handoff` cross event (`crossEventId`), nothing is sent to this task until it is approved.
   */
  | { type: 'handoff_proposed'; taskId: string; from: string; fromSeq: number | null; crossEventId: number; files: string[]; findingCount: number }
  /** B-060: an approved handoff was put into this task's implement prompt (once; `findingCount` findings from session #`fromSeq`). */
  | { type: 'handoff_applied'; taskId: string; from: string; fromSeq: number | null; crossEventId: number; findingCount: number; iteration?: number }
  /**
   * B-063: the user decided a coordinator proposal (actor `user`; recorded on the coordinator task and on every task
   * it created or changed). `fail` = the stored payload was invalid / could not be applied; `reason` then says why.
   */
  | { type: 'proposal_decided'; taskId: string; proposalId: number; kind: string; action: 'approve' | 'reject' | 'fail'; coordinatorTaskId: string; createdTaskIds?: string[]; reason?: string; revise?: true }
  /**
   * B-064: a coordinator turn (`turn` = its 1-based number, also `tasks.iteration`) stored these proposals (status `open`, for the user
   * to approve or reject); `rationales[i]` belongs to `ids[i]` (null = none given). Only recorded when at least one was stored.
   */
  /**
   * B-086 (D-162): the user signed off the epic of this coordinator (actor `user`): `openRejected` = ids of the proposals still
   * open, rejected with "epic signed off"; `children` = its child sessions at that moment (they keep running). The coordinator
   * then ends STOPPED `coordinator_done` ("signed off by user").
   */
  | { type: 'epic_signed_off'; taskId: string; children: string[]; openRejected: number[] }
  | { type: 'proposals_created'; taskId: string; turn: number; ids: number[]; rationales: (string | null)[] }
  /** B-064: the reply of a coordinator turn (attempt 1, or the retry 2) was not valid `{proposals: [...]}`; `issues` say why. */
  | { type: 'coordinator_output_invalid'; taskId: string; turn: number; attempt: number; issues: string[] }
  /**
   * B-064: a coordinator turn ended without proposals: `invalid_output` (still invalid after the retry) or `read_only` (files changed
   * during the turn; discarded). The coordinator goes back to waiting; the turn still counts toward `coordinatorMaxTurns`.
   */
  | { type: 'coordinator_turn_failed'; taskId: string; turn: number; reason: 'invalid_output' | 'read_only'; detail: string }
  /**
   * B-059: the user asked to sync the task onto its advanced base (`POST /api/tasks/:id/sync-base`); applied at the next
   * eligible step boundary. `to` is the tip the harness just fetched (or, stacked on A, A's last audited commit).
   * `confirmedFiles`: test files / `.aidev/**` changed in `from..to` that the user confirmed (`{confirm: true}`).
   */
  | { type: 'base_sync_requested'; taskId: string; from: string; to: string; branch: string; confirmedFiles?: string[] }
  /**
   * B-059: recorded right before the harness rebase. Until a `base_rebased`, `base_rebase_conflict` or
   * `base_rebase_failed` follows, the sync is open: a resume finishes it (or is blocked `base_sync_incomplete`).
   */
  | { type: 'base_sync_pending'; taskId: string; from: string; to: string; branch: string; iteration: number; confirmedFiles?: string[] }
  /**
   * B-059: the harness rebased the task branch from base `from` onto `to` (new HEAD `head`); `tasks.base_ref` and the
   * gate baseline (captured on `to`) were replaced. `iteration` = the current round (not incremented). `recovered`: the
   * rebase happened in an earlier run that ended before this was stored; the resume finished it.
   */
  | { type: 'base_rebased'; taskId: string; from: string; to: string; head: string; branch: string; iteration: number; confirmedFiles?: string[]; recovered?: true }
  /** B-059: the rebase onto `to` conflicted in `files`; it was aborted (worktree unchanged) and the round failed with them as findings. */
  | { type: 'base_rebase_conflict'; taskId: string; from: string; to: string; files: string[]; branch: string; iteration: number }
  /**
   * B-059: the sync onto `to` was not applied, nothing changed: git refused the rebase without conflicts (`error` = its
   * message; the round failed with it as finding), the base was no longer ahead, or a resume found the earlier run
   * ended before the rebase (`recovered`).
   */
  | { type: 'base_rebase_failed'; taskId: string; from: string; to: string; branch: string; iteration: number; error: string; recovered?: true }
  /**
   * B-106 (D-177): the user changed which approvals a task asks for, after it was created. `previous` = the values before.
   * `epicTaskId`: changed for the sessions of that epic in one action (absent = this task only). On a coordinator the values
   * are the default of the sessions it will create.
   */
  | { type: 'approvals_changed'; taskId: string; approvePlan: boolean; approvePR: boolean; previous: { approvePlan: boolean; approvePR: boolean }; epicTaskId?: string }
  | { type: 'awaiting_approval'; taskId: string; kind: 'plan' | 'pr' }
  | { type: 'approval'; taskId: string; kind: 'plan' | 'pr'; approved: boolean; comment?: string; /** D-176: not a rejection: the change goes back to the agent with `comment`. */ changes?: true }
  /** B-102: a question of the user at an approval, and the agent's answer (or why there is none). */
  | { type: 'agent_question'; taskId: string; kind: AskPoint; askId: number; question: string; proposalId?: number }
  | { type: 'agent_answer'; taskId: string; kind: AskPoint; askId: number; answer: string; providerId: string; proposalId?: number }
  | { type: 'agent_answer_failed'; taskId: string; kind: AskPoint; askId: number; proposalId?: number; reason: 'agent_error' | 'read_only' | 'stopped'; detail: string }
  | { type: 'pr_created'; taskId: string; pr: PullRequestResult }
  | { type: 'task_finished'; taskId: string; state: TaskState; reason?: EndReason; detail?: string; iterations: number; usage: Record<AgentRole, UsageTotals> };

/** One dependency of a task (B-058): it waits for `dependsOn` to be PR_CREATED. */
export interface TaskDepRef {
  dependsOn: string;
  kind: 'after' | 'stack';
}

/** An unmet dependency (B-058): why a task is still queued or paused. */
export interface WaitingOn {
  taskId: string;
  seq: number;
  state: TaskState;
  kind: 'after' | 'stack';
}

/** How the user handles a cross-session event (B-058). */
/** `approve` / `reject` are for `handoff` events (B-060); the others for `overlap`. */
export type CrossEventAction = 'sequence' | 'stack' | 'ignore' | 'approve' | 'reject';

export type OrchestratorEvent = OrchestratorEventBody & { auditId: number; ts: string };

export type OrchestratorListener = (event: OrchestratorEvent) => void;

/** Scheduler occupancy (B-026): running tasks, the `maxParallel` limit, tasks waiting in the queue. */
export interface SlotsView {
  /** Runs holding a slot; a coordinator only while one of its turns runs (B-091, D-164). */
  running: number;
  max: number;
  /** Tasks waiting in the queue, plus coordinators waiting for a slot for their next turn. */
  queued: number;
  /** B-091: coordinators between two turns (waiting for their sessions or your decisions): they hold no slot. */
  waiting: number;
}

/**
 * Emitted to Orchestrator.subscribeSlots listeners when SlotsView changes (B-026). Not a task event:
 * never written to the audit log and not sent to `subscribe` listeners.
 */
export interface SlotsChangedEvent extends SlotsView {
  type: 'slots_changed';
}

export type SlotsListener = (event: SlotsChangedEvent) => void;

/**
 * B-102: where a question is asked: at a plan / PR approval, after the session ended FAILED / STOPPED (`ended`), or about an
 * open proposal of a coordinator (`proposal`; the events then carry `proposalId` and `taskId` is the coordinator).
 */
export type AskPoint = 'plan' | 'pr' | 'ended' | 'proposal';
