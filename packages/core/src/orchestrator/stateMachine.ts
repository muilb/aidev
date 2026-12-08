import type { TaskState } from '../types.js';
import { TASK_STATES, isTerminalState } from '../types.js';
import type { GateResult, GateStage } from '../gates/types.js';
import { INTEGRITY_GATE } from '../gates/integrity.js';
import type { FlowDefinition, FlowStep, GateStep } from '../flows/schema.js';
import { gateStepStage, internalGateOf, isWriteStep, onFailTarget } from '../flows/validate.js';

/**
 * Allowed transitions (B-052; widens the SPEC §4 table). A flow (D-123) decides the order of its steps and the
 * flow validator checks that order, so the state machine only guards what no flow may do:
 *  - CREATED goes to the state of a flow's first step: PLANNING (`plan`) or IMPLEMENTING (`implement`) — the
 *    validator requires one of those first;
 *  - an active state (neither CREATED nor terminal) may go to any active state, itself included (D-84: a round
 *    that changed nothing; two gate steps of one stage in a row), and to PR_CREATED;
 *  - every non-terminal state may go to STOPPED (user stop / PR rejected, D-04) or FAILED;
 *  - nothing leaves a terminal state (a resume goes through `canResume`, D-103) and nothing goes back to CREATED.
 * `standard` still walks exactly the SPEC §4 edges (snapshot `eventSequence.test.ts`).
 */
const ACTIVE_STATES: readonly TaskState[] = TASK_STATES.filter((s) => s !== 'CREATED' && !isTerminalState(s));
const FIRST_STEP_STATES: readonly TaskState[] = ['PLANNING', 'IMPLEMENTING'];

export function canTransition(from: TaskState, to: TaskState): boolean {
  if (isTerminalState(from)) return false;
  if (to === 'STOPPED' || to === 'FAILED') return true;
  if (from === 'CREATED') return FIRST_STEP_STATES.includes(to);
  return to === 'PR_CREATED' || ACTIVE_STATES.includes(to);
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

/**
 * B-082 (D-116): the iteration cap a resumed run counts against, never below the rounds it can reach. Resuming into
 * IMPLEMENTING allows one more round (`iteration + 1`); resuming into REVIEWING reviews round `iteration` again. An
 * exhausted cap is raised for that run only (not stored). Raising it to `iteration` for REVIEWING does not change when
 * the run ends (`iteration >= cap` either way), only that "max_iterations=N reached" names the last round.
 * `resumed` is the `task_resumed` of the run (its `to` and `iteration`); without one the cap is unchanged. The task
 * view uses the same rule, so "Round n / max" and the end reason never disagree.
 */
export function resumedRunMaxIterations(cap: number, resumed: { to: string; iteration: number } | null | undefined): number {
  if (resumed?.to === 'IMPLEMENTING') return Math.max(cap, resumed.iteration + 1);
  if (resumed?.to === 'REVIEWING') return Math.max(cap, resumed.iteration);
  return cap;
}

/** The part of a recorded `gate_results` event that resumability depends on. */
export interface RecordedGateStage {
  stage: GateStage;
  /** Iteration of the run; when given (with `task.iteration`), REVIEWING requires G1/G2 of the current iteration. */
  iteration?: number;
  results: readonly Pick<GateResult, 'gate' | 'status'>[];
  /** Attempt of the run (env_error re-runs, D-21); 1 starts a new gate step run. Used with a flow shape (B-052). */
  attempt?: number;
  /** B-116: id of the flow step that ran the gates (absent on runs recorded before it). */
  step?: string;
}

/**
 * What resumability needs to know about a flow other than `standard` (B-052): its gate steps running gates.yaml /
 * built-in gates (stage g1 or g2, not `plan`/`verdict`/`diff-size`) between the last writing step and the review
 * after it, in flow order. `review: false`: the flow has no review step after its last writing step.
 */
export interface ResumeFlowShape {
  gateSteps: readonly { id: string; stage: 'g1' | 'g2'; integrity: boolean }[];
  review: boolean;
  /** B-080: the flow has a `plan` step; without one, resuming into IMPLEMENTING needs no plan (D-141). */
  plan: boolean;
  /** B-116: the steps of the flow, for `resumeWriteStep`. */
  steps: readonly FlowStep[];
}

/** The resume shape of a flow (B-052). */
export function resumeFlowShape(flow: FlowDefinition): ResumeFlowShape {
  const steps = flow.steps;
  const lastWrite = steps.findLastIndex(isWriteStep);
  const reviewAt = steps.findIndex((s, i) => i > lastWrite && s.kind === 'review');
  const before = steps.slice(lastWrite + 1, reviewAt >= 0 ? reviewAt : steps.length);
  const gateSteps = before.flatMap((s) =>
    s.kind === 'gate' && !internalGateOf(s)
      ? [{ id: s.id, stage: s.stage ?? ('g1' as const), integrity: s.gates.some((g) => (typeof g === 'string' ? g : g.name) === INTEGRITY_GATE) }]
      : [],
  );
  return { gateSteps, review: reviewAt >= 0, plan: steps.some((s) => s.kind === 'plan'), steps };
}

const gateNamesOf = (s: GateStep): string[] => s.gates.map((g) => (typeof g === 'string' ? g : g.name));

/**
 * B-116 (D-187): the writing step a run resumed into IMPLEMENTING starts at: the step the earlier run would have
 * entered next. `entries` is the task's audit, oldest first; read from the end, the first of these decides:
 *  - `step_guard_failed`, or a writing turn (`agent_prompt` of phase `implement`): that step (it runs again);
 *  - a gate run (`gate_results` of g1..g4) with a failed gate: the `on_fail` step of its gate step;
 *  - a gate run that passed: the first writing step after its gate step;
 *  - any other gate run (env_error): the last writing step before its gate step.
 * The gate step of a run is its recorded `step`. A run recorded before that field existed is matched to the gate
 * steps of its stage by gate names (the step's own named gates all ran, `integrity` ran exactly when the step lists
 * it, and a step with named gates only ran nothing else); several matches count when they agree on the answer.
 * undefined = no answer (an event without a step, a target that is not a writing step, `on_fail: fail`): the run
 * starts at the last writing step of the flow as before (D-130).
 */
export function resumeWriteStep(steps: readonly FlowStep[], entries: readonly { type: string; payload: unknown }[]): string | undefined {
  const writeId = (id: string | undefined): string | undefined => (id !== undefined && steps.some((s) => s.id === id && isWriteStep(s)) ? id : undefined);
  for (let i = entries.length - 1; i >= 0; i--) {
    const { type, payload } = entries[i]!;
    const p = payload as { step?: string; phase?: string; stage?: GateStage; results?: Pick<GateResult, 'gate' | 'status'>[] };
    if (type === 'step_guard_failed') return writeId(p.step);
    if (type === 'agent_prompt') {
      if (p.phase !== 'implement') continue;
      return writeId(p.step);
    }
    if (type !== 'gate_results' || p.stage === 'plan') continue;
    const results = p.results ?? [];
    const ran = new Set(results.map((r) => r.gate));
    const fits = (s: GateStep): boolean => {
      if (gateStepStage(s) !== p.stage) return false;
      if (p.step !== undefined) return s.id === p.step;
      if (internalGateOf(s)) return true;
      const names = gateNamesOf(s);
      const own = s.gates.flatMap((g) => (typeof g === 'string' ? [] : [g.name]));
      if (!own.every((n) => ran.has(n)) || names.includes(INTEGRITY_GATE) !== ran.has(INTEGRITY_GATE)) return false;
      return own.length < names.length || [...ran].every((n) => own.includes(n));
    };
    const failed = results.some((r) => r.status === 'fail');
    const passed = results.every((r) => r.status === 'pass');
    const answers = new Set<string | undefined>();
    steps.forEach((s, at) => {
      if (s.kind !== 'gate' || !fits(s)) return;
      if (failed) answers.add(writeId(onFailTarget(s)));
      else if (passed) answers.add(steps.slice(at + 1).find(isWriteStep)?.id);
      else answers.add(steps.slice(0, at).findLast(isWriteStep)?.id);
    });
    return answers.size === 1 ? [...answers][0] : undefined;
  }
  return undefined;
}

/**
 * `resumeBlocker` for a flow other than `standard` (B-052). The recorded g1/g2 runs are grouped into gate step
 * runs (a new run starts at `attempt` 1; the last attempt counts).
 *  - integrity_failed: the last run that has an `integrity` result failed it. Not into IMPLEMENTING when a gate
 *    step after the last writing step runs `integrity` (B-116, D-187): the resumed run goes on as the loop would have
 *    (the writing step gets the findings) and nothing reaches the review before that gate passes;
 *  REVIEWING only:
 *  - no_review_step: the flow has no review step after its last implement step;
 *  - integrity_unverified: none of the flow's gate steps before the review runs `integrity` (nothing verified that
 *    tests and `.aidev/**` are intact, so only IMPLEMENTING may follow, as for `standard` without a G1), or the
 *    last run with an `integrity` result did not pass it;
 *  - gates_not_passed: the runs of the task's current iteration are not, in order, one passed run per gate step
 *    of the flow before the review (a step missing, failed, or of another stage);
 *  - verifying_findings: as for `standard`.
 */
function flowResumeBlocker(
  task: { iteration?: number; lastActiveState?: TaskState },
  gateStages: readonly RecordedGateStage[],
  to: ResumeState | undefined,
  flow: ResumeFlowShape,
): ResumeBlocker | null {
  const integrityOf = (s: RecordedGateStage) => s.results.find((r) => r.gate === INTEGRITY_GATE)?.status;
  const lastIntegrity = gateStages.findLast((s) => integrityOf(s) !== undefined);
  if (lastIntegrity && integrityOf(lastIntegrity) === 'fail' && (to !== 'IMPLEMENTING' || !flow.gateSteps.some((g) => g.integrity))) return 'integrity_failed';
  if (to !== 'REVIEWING') return null;
  if (!flow.review) return 'no_review_step';
  if (!flow.gateSteps.some((g) => g.integrity) || !lastIntegrity || integrityOf(lastIntegrity) !== 'pass') return 'integrity_unverified';
  const runs: RecordedGateStage[] = [];
  for (const s of gateStages) {
    if (s.stage !== 'g1' && s.stage !== 'g2') continue;
    if (s.iteration !== undefined && task.iteration !== undefined && s.iteration !== task.iteration) continue;
    if (s.attempt === undefined || s.attempt <= 1 || runs.length === 0) runs.push(s);
    else runs[runs.length - 1] = s;
  }
  const ok =
    runs.length >= flow.gateSteps.length &&
    flow.gateSteps.every((g, i) => runs[i]!.stage === g.stage && runs[i]!.results.every((r) => r.status === 'pass'));
  if (!ok) return 'gates_not_passed';
  if (task.lastActiveState === 'VERIFYING_FINDINGS') return 'verifying_findings';
  return null;
}

export type ResumeBlocker =
  | 'not_resumable_state'
  | 'no_worktree'
  | 'no_baseline'
  | 'integrity_failed'
  | 'integrity_unverified'
  | 'gates_not_passed'
  | 'verifying_findings'
  /** REVIEWING only, flows other than `standard` (B-052): the flow has no review step to resume at. */
  | 'no_review_step'
  /** Set by Orchestrator.resume (needs the worktree): HEAD is not the last gated commit. REVIEWING only. */
  | 'head_changed'
  /** Set by Orchestrator.resume: the task branch has no changes vs baseRef. REVIEWING only. */
  | 'empty_diff'
  /**
   * B-059, set by Orchestrator.resumeCheck / resume: a harness rebase was interrupted (`base_sync_pending` without an
   * outcome). REVIEWING: always (IMPLEMENTING finishes the sync first); IMPLEMENTING: only when the branch and
   * base_ref match neither "before" nor "after" the rebase.
   */
  | 'base_sync_incomplete'
  | 'no_plan';

/**
 * Why a task cannot be resumed (into `to`, or into any resume state when `to` is omitted), or null when it can.
 *  - not_resumable_state: the task is not FAILED/STOPPED (still running, queued, or PR_CREATED);
 *  - no_worktree: no worktree was ever recorded (the caller still checks that it exists on disk);
 *  - no_baseline: `gateBaseline` is null — the task-start gate baselines were never stored (D-103). Only
 *    checked when the field is given (the orchestrator always passes `TaskStore.getGateBaseline()`);
 *  - integrity_failed: the most recent G1 run (last `g1` entry of `gateStages`, in audit order) has an
 *    `integrity` result with status `fail`. Resuming would let REVIEWING/PR follow a failed integrity check.
 *    Not into IMPLEMENTING (B-116, D-187; was a blocker there too, D-116): the implementer gets the findings of
 *    that run and G1 checks `integrity` again against the same baseline before anything is reviewed, exactly as
 *    the loop does after a failed round. A session that only ran out of budget or rounds can go on.
 *  - no_plan (B-080): into IMPLEMENTING only, when `plan` is given and empty and the task ended in CREATED/PLANNING: no plan was ever
 *    produced, so there is nothing to implement; start a new session instead;
 *  REVIEWING only (B-019) — the review continues on the last commit without re-running G1/G2:
 *  - integrity_unverified: the most recent G1 has no `integrity` result with status `pass` (env_error,
 *    or no G1 at all); only IMPLEMENTING may follow (D-103);
 *  - gates_not_passed: the most recent G1, or the last G2 after it, did not pass entirely; there is no
 *    such G2; or they belong to an earlier iteration than the task's current one;
 *  - verifying_findings: the task ended in VERIFYING_FINDINGS (`lastActiveState`); resuming at the
 *    reviewer would skip checking the open review findings, so only IMPLEMENTING may follow.
 * The rules above assume `standard` (G1 with integrity, then G2). With `flow` (B-052: any other flow, see
 * `resumeFlowShape`) the gate rules follow the flow's gate steps instead — see `flowResumeBlocker`. `flow` may be a
 * function: it is called only after the cheap checks above, and only when the flow decides the answer (into
 * REVIEWING, or when a recorded run has a failed `integrity` result); it returns undefined for `standard`.
 */
export function resumeBlocker(
  task: { state: TaskState; worktreePath: string | null; gateBaseline?: string | null; plan?: string | null; iteration?: number; lastActiveState?: TaskState },
  gateStages: readonly RecordedGateStage[],
  to?: ResumeState,
  flowArg?: ResumeFlowShape | (() => ResumeFlowShape | undefined),
): ResumeBlocker | null {
  if (task.state !== 'FAILED' && task.state !== 'STOPPED') return 'not_resumable_state';
  if (!task.worktreePath) return 'no_worktree';
  if (task.gateBaseline === null) return 'no_baseline';
  // B-080: no plan was ever written. A flow without a `plan` step may still fail in PLANNING (setup runs there when the
  // flow is picked late), so only the standard flow (no shape) or a flow with a plan step is blocked.
  const planMissing = to === 'IMPLEMENTING' && task.plan !== undefined && !task.plan?.trim() && (task.lastActiveState === 'PLANNING' || task.lastActiveState === 'CREATED');
  const needsFlow = planMissing || to === 'REVIEWING' || gateStages.some((s) => s.results.some((r) => r.gate === INTEGRITY_GATE && r.status === 'fail'));
  const flow = typeof flowArg === 'function' ? (needsFlow ? flowArg() : undefined) : flowArg;
  if (planMissing && (!flow || flow.plan)) return 'no_plan';
  if (flow) return flowResumeBlocker(task, gateStages, to, flow);
  const g1Index = gateStages.findLastIndex((s) => s.stage === 'g1');
  const lastG1 = g1Index >= 0 ? gateStages[g1Index] : undefined;
  if (to !== 'IMPLEMENTING' && lastG1?.results.some((r) => r.gate === INTEGRITY_GATE && r.status === 'fail')) return 'integrity_failed';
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
