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
  results: readonly Pick<GateResult, 'gate' | 'status'>[];
}

export type ResumeBlocker = 'not_resumable_state' | 'no_worktree' | 'integrity_failed';

/**
 * Why a task cannot be resumed, or null when it can.
 *  - not_resumable_state: the task is not FAILED/STOPPED (still running, queued, or PR_CREATED);
 *  - no_worktree: no worktree was ever recorded (the caller still checks that it exists on disk);
 *  - integrity_failed: the most recent G1 run (last `g1` entry of `gateStages`, in audit order) has an
 *    `integrity` result with status `fail`. Resuming would let REVIEWING/PR follow a failed integrity check.
 */
export function resumeBlocker(
  task: { state: TaskState; worktreePath: string | null },
  gateStages: readonly RecordedGateStage[],
): ResumeBlocker | null {
  if (task.state !== 'FAILED' && task.state !== 'STOPPED') return 'not_resumable_state';
  if (!task.worktreePath) return 'no_worktree';
  const lastG1 = gateStages.filter((s) => s.stage === 'g1').at(-1);
  if (lastG1?.results.some((r) => r.gate === INTEGRITY_GATE && r.status === 'fail')) return 'integrity_failed';
  return null;
}
