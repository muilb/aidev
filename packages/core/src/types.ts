/**
 * Shared domain types used across core modules.
 *
 * Collaborator interfaces live next to their (future) implementations:
 *  - providers/types.ts  AgentProvider, AgentEvent (SPEC §3)
 *  - gates/types.ts      GateRunner, GateResult (SPEC §5)
 *  - workspace/types.ts  Workspace (SPEC §9, D-08)
 *  - decider/types.ts    Decider (SPEC §6)
 *  - skills/types.ts     Skill, SkillRegistry (SPEC §7)
 */

export type Severity = 'critical' | 'major' | 'minor';

/**
 * A single problem reported by a gate or by the reviewer.
 * Gate findings follow the SPEC §5 contract `{file,line,severity,message}`;
 * review findings additionally carry an `id` (SPEC §4 review schema).
 * `file` may be '' and `line` 0 when unknown.
 */
export interface Finding {
  id?: string;
  file: string;
  line: number;
  severity: Severity;
  message: string;
  /** Where the finding came from, e.g. a gate name or 'review'. Filled by the orchestrator. */
  source?: string;
  /**
   * B-068: every reviewer that reported this finding (a review step with several agents, after duplicates were merged);
   * `source` is the first of them.
   */
  sources?: string[];
  /**
   * Stuck detection (D-09) normally strips digits from the message. When true, digits are kept —
   * used for findings synthesised from an unstructured gate summary such as "5 tests failed".
   */
  keepDigits?: boolean;
}

/** Parsed GPT review (SPEC §4 review JSON schema). */
export interface ReviewResult {
  verdict: 'pass' | 'fail';
  findings: Finding[];
}

/** Task states (SPEC §4). Terminal: PR_CREATED, STOPPED, FAILED. */
export const TASK_STATES = [
  'CREATED',
  'PLANNING',
  'G_PLAN',
  'AWAITING_PLAN_APPROVAL',
  'IMPLEMENTING',
  'G1',
  'G2',
  'VERIFYING_FINDINGS',
  'REVIEWING',
  'G3',
  'G4',
  'AWAITING_PR_APPROVAL',
  'PR_CREATED',
  'STOPPED',
  'FAILED',
] as const;
export type TaskState = (typeof TASK_STATES)[number];

export const TERMINAL_STATES: ReadonlySet<TaskState> = new Set<TaskState>(['PR_CREATED', 'STOPPED', 'FAILED']);

export function isTerminalState(state: TaskState): boolean {
  return TERMINAL_STATES.has(state);
}

/** Machine-readable reason stored on a task that ended in FAILED or STOPPED. */
export const END_REASONS = [
  'max_iterations',
  'stuck',
  'agent_error',
  /** The agent's model does not exist or the account has no access to it (error prefix `model:`). */
  'model_unavailable',
  'agent_timeout',
  'review_parse_error',
  'gate_env_error',
  'plan_gate_failed',
  /** A flow gate/review step with `on_fail: fail` failed (B-051); never reached by the `standard` flow. */
  'step_failed',
  'interrupted',
  /** Invalid `.aidev/gates.yaml` or skill (D-87). */
  'config_error',
  /** git worktree/commit/restore failure, HEAD drift, baseRef no longer an ancestor (D-87, D-88). */
  'workspace_error',
  /** push / PR creation failure (D-87). */
  'pr_error',
  /** Truly unexpected errors only. */
  'internal_error',
  'user_stop',
  'pr_rejected',
  /** The token budget (`budgetCap`) is used up; checked between agent turns, resumable with a higher cap (B-072). */
  'budget',
  /** B-064: a coordinator task used its last turn (`coordinatorMaxTurns`); its proposals stay for the user to decide. */
  'coordinator_done',
] as const;
export type EndReason = (typeof END_REASONS)[number];

/** Audit actors (SPEC §9). */
export type Actor = 'claude' | 'codex' | 'copilot' | 'jev' | 'gate' | 'user' | 'system';

/** Injectable clock so tests are deterministic. */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };
