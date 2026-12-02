import type { TaskState } from '../types.js';
import { isTerminalState } from '../types.js';
import type { GateResult, GateStage } from '../gates/types.js';
import { INTEGRITY_GATE } from '../gates/integrity.js';

/**
 * Allowed transitions (SPEC §4). Additionally every non-terminal state may go to
 * STOPPED (user stop / PR rejected, D-04) or FAILED.
 */
const TRANSITIONS: Record<TaskState, readonly TaskState[]> = {
  CREATED: ['PLANNING'],
  PLANNING: ['G_PLAN'],
  G_PLAN: ['AWAITING_PLAN_APPROVAL', 'IMPLEMENTING'],
  AWAITING_PLAN_APPROVAL: ['PLANNING', 'IMPLEMENTING'],
  // IMPLEMENTING → IMPLEMENTING: the round changed nothing at all (D-84).
  IMPLEMENTING: ['G1', 'IMPLEMENTING'],
  G1: ['IMPLEMENTING', 'G2'],
  G2: ['IMPLEMENTING', 'VERIFYING_FINDINGS', 'REVIEWING'],
  VERIFYING_FINDINGS: ['IMPLEMENTING', 'REVIEWING'],
  REVIEWING: ['G3'],
  G3: ['IMPLEMENTING', 'G4'],
  G4: ['IMPLEMENTING', 'AWAITING_PR_APPROVAL', 'PR_CREATED'],
  AWAITING_PR_APPROVAL: ['PR_CREATED'],
  PR_CREATED: [],
  STOPPED: [],
  FAILED: [],
};

export function canTransition(from: TaskState, to: TaskState): boolean {
  if (isTerminalState(from)) return false;
  if (to === 'STOPPED' || to === 'FAILED') return true;
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: TaskState, to: TaskState): void {
  if (!canTransition(from, to)) throw new Error(`invalid task transition ${from} → ${to}`);
}

// ------------------------------------------------------------------ resume (B-018)

/** States a FAILED/STOPPED task can be resumed into. */
export const RESUME_STATES = ['IMPLEMENTING', 'REVIEWING'] as const satisfies readonly TaskState[];
export type ResumeState = (typeof RESUME_STATES)[number];

/**
 * Resume transitions, kept separate from canTransition (which still forbids leaving a terminal state):
 * FAILED | STOPPED → IMPLEMENTING | REVIEWING. PR_CREATED is never resumed.
 */
export function canResume(from: TaskState, to: TaskState): boolean {
  return (from === 'FAILED' || from === 'STOPPED') && (RESUME_STATES as readonly TaskState[]).includes(to);
}

/** The part of a recorded `gate_results` event that resumability depends on. */
export interface RecordedGateStage {
  stage: GateStage;
  /** Iteration of the run; when given (with `task.iteration`), REVIEWING requires G1/G2 of the current iteration. */
  iteration?: number;
  results: readonly Pick<GateResult, 'gate' | 'status'>[];
}

export type ResumeBlocker =
  | 'not_resumable_state'
  | 'no_worktree'
  | 'no_baseline'
  | 'integrity_failed'
  | 'integrity_unverified'
  | 'gates_not_passed'
  | 'verifying_findings'
  /** Set by Orchestrator.resume (needs the worktree): HEAD is not the last gated commit. REVIEWING only. */
  | 'head_changed'
  /** Set by Orchestrator.resume: the task branch has no changes vs baseRef. REVIEWING only. */
  | 'empty_diff';

/**
 * Why a task cannot be resumed (into `to`, or into any resume state when `to` is omitted), or null when it can.
 *  - not_resumable_state: the task is not FAILED/STOPPED (still running, queued, or PR_CREATED);
 *  - no_worktree: no worktree was ever recorded (the caller still checks that it exists on disk);
 *  - no_baseline: `gateBaseline` is null — the task-start gate baselines were never stored (D-103). Only
 *    checked when the field is given (the orchestrator always passes `TaskStore.getGateBaseline()`);
 *  - integrity_failed: the most recent G1 run (last `g1` entry of `gateStages`, in audit order) has an
 *    `integrity` result with status `fail`. Resuming would let REVIEWING/PR follow a failed integrity check.
 *  REVIEWING only (B-019) — the review continues on the last commit without re-running G1/G2:
 *  - integrity_unverified: the most recent G1 has no `integrity` result with status `pass` (env_error,
 *    or no G1 at all); only IMPLEMENTING may follow (D-103);
 *  - gates_not_passed: the most recent G1, or the last G2 after it, did not pass entirely; there is no
 *    such G2; or they belong to an earlier iteration than the task's current one;
 *  - verifying_findings: the task ended in VERIFYING_FINDINGS (`lastActiveState`); resuming at the
 *    reviewer would skip checking the open review findings, so only IMPLEMENTING may follow.
 */
export function resumeBlocker(
  task: { state: TaskState; worktreePath: string | null; gateBaseline?: string | null; iteration?: number; lastActiveState?: TaskState },
  gateStages: readonly RecordedGateStage[],
  to?: ResumeState,
): ResumeBlocker | null {
  if (task.state !== 'FAILED' && task.state !== 'STOPPED') return 'not_resumable_state';
  if (!task.worktreePath) return 'no_worktree';
  if (task.gateBaseline === null) return 'no_baseline';
  const g1Index = gateStages.findLastIndex((s) => s.stage === 'g1');
  const lastG1 = g1Index >= 0 ? gateStages[g1Index] : undefined;
  if (lastG1?.results.some((r) => r.gate === INTEGRITY_GATE && r.status === 'fail')) return 'integrity_failed';
  if (to !== 'REVIEWING') return null;
  if (!lastG1?.results.some((r) => r.gate === INTEGRITY_GATE && r.status === 'pass')) return 'integrity_unverified';
  const lastG2 = gateStages.slice(g1Index + 1).findLast((s) => s.stage === 'g2');
  const passedNow = (s: RecordedGateStage | undefined): boolean =>
    !!s &&
    s.results.every((r) => r.status === 'pass') &&
    (s.iteration === undefined || task.iteration === undefined || s.iteration === task.iteration);
  if (!passedNow(lastG1) || !passedNow(lastG2)) return 'gates_not_passed';
  if (task.lastActiveState === 'VERIFYING_FINDINGS') return 'verifying_findings';
  return null;
}
