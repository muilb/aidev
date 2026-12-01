import type { TaskState } from '../types.js';
import { isTerminalState } from '../types.js';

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
