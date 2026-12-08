/**
 * Flow interpreter (B-051, D-121, D-123): runs the steps of a flow in order by calling the step functions
 * of its host (the TaskRunner) through `FlowHost`, and keeps what lives across steps: the plan, the round's
 * diff and review, the findings for the next writing step, the open review findings (D-25), stuck detection
 * (D-09), the iteration cap (D-24) and where a resumed run starts (D-114, D-116).
 *
 * What a step *does* (states, audit events, env_error retries, restore, VERIFYING_FINDINGS, parse retry…)
 * is the host's business and tied to the step kind (D-121d); the interpreter only decides which step runs
 * next. It never imports the orchestrator (D-120): everything it needs comes in through `FlowHost`.
 */
import type { GateRef, GateStage } from '../gates/types.js';
import type { EndReason, Finding, ReviewResult } from '../types.js';
import type { DiffResult } from '../workspace/types.js';
import type { ApprovalStep, FlowDefinition, FlowStep, GateStep, PlanStep, PrStep, ReviewStep, WriteStep } from './schema.js';
import { ON_FAIL_FAIL } from './schema.js';
import { gateStepStage, internalGateOf, isWriteStep, onFailTarget } from './validate.js';

/** How a task ends when a step asks for it. */
export interface StepEnd {
  state: 'FAILED' | 'STOPPED';
  reason: EndReason;
  detail?: string;
}

/**
 * A failed step. `next` says what the failure means, never which step runs:
 *  - `on_fail`: an ordinary failure with findings. A gate/review step follows its `on_fail` (a step id, or
 *    `fail` = the task ends FAILED `step_failed`); a writing step that changed nothing (D-84) is entered again.
 *    Either way the round failed: stuck (D-09) and the iteration cap (D-24) are checked first.
 *  - `plan`: re-run the plan step with `feedback` (a rejected plan); not a round (D-24).
 *  - `changes` (B-102, D-176): the user sent the finished change back at the PR approval with `feedback`: the last writing
 *    step before this one runs again with it, then the steps after it as usual. Not a failed round: no stuck check, and the
 *    round the user asked for always runs (the cap is raised by one when it is used up).
 *  - `end`: the task ends with `end`.
 */
export interface StepFail {
  ok: false;
  findings: Finding[];
  next: 'on_fail' | 'plan' | 'changes' | 'end';
  end?: StepEnd;
  feedback?: string;
  /** Review findings left open for the next VERIFYING_FINDINGS (D-25); undefined = unchanged. */
  openReviewFindings?: Finding[];
}

/** Result of a step function: pass (with the step's output) or a typed failure. */
export type StepResult<T extends object = object> = ({ ok: true } & T) | StepFail;

/** The round's committed diff: the full result for gates, the capped patch for prompts and the Decider. */
export interface RoundDiff {
  diff: DiffResult;
  patch: string;
}

/**
 * The step functions the interpreter calls, one per step kind, plus the three things it cannot do itself.
 * Implemented by the TaskRunner. A step may also end the task on its own by throwing (agent errors, stop,
 * env_error retries used up…); the interpreter lets that through.
 */
export interface FlowHost {
  /** Rounds started so far (one per entry into a writing step, D-121a). */
  iteration(): number;
  /** Order-independent identity of a finding set (D-09). */
  findingSetKey(findings: readonly Finding[]): string;
  /** End the task; does not return. */
  end(end: StepEnd): never;

  /** Planner turn; the following `plan` gate step is an ordinary gate step. */
  plan(step: PlanStep, input: { feedback?: string }): Promise<StepResult<{ plan: string }>>;
  approval(step: ApprovalStep): Promise<StepResult>;
  /**
   * One round of a writing step (`implement`, `repro`, `fix`): implementer turn, commit, the round's diff. `alreadyEntered`:
   * a resume already moved the task into the step's state. `reproFiles`: the test files the flow's `repro` steps wrote so far
   * (B-053), for the prompt of a `fix` step; absent when there is none.
   */
  implement(step: WriteStep, input: { plan: string; findings: Finding[]; note?: string; /** D-176: what the user asked to change at the PR approval. */ changeRequest?: string; alreadyEntered: boolean; reproFiles?: string[] }): Promise<StepResult<RoundDiff>>;
  /** The committed diff without an implementer turn (resume into REVIEWING, `reviewOnly`). */
  roundDiff(reviewOnly: boolean): Promise<StepResult<RoundDiff>>;
  /** `gates` is set only when the step's list is not the stage's default set (see `stepGateList`). */
  gate(
    step: GateStep,
    input: { stage: GateStage; gates?: readonly GateRef[]; plan: string; diff?: DiffResult; review?: ReviewResult; reproFiles?: string[] },
  ): Promise<StepResult>;
  review(step: ReviewStep, input: { plan: string; patch: string; openReviewFindings: Finding[] }): Promise<StepResult<{ review: ReviewResult }>>;
  pr(step: PrStep, input: { plan: string }): Promise<StepResult>;
  /**
   * B-066: called after each passing `repro` step with every repro file so far; the host hashes them so a later `fix` step
   * cannot change them, and records the lock so a resume gets it back. Optional (no lock).
   */
  lockReproFiles?(files: string[]): Promise<void>;
}

/** Where a resumed run starts (D-114, D-116). */
export type FlowResume =
  /** At the first review step after the last writing step, on the committed diff as it is. */
  | { at: 'REVIEWING'; note?: string }
  /**
   * At a writing step (`stepId`, default the last one) whose state the task is already in, with the findings
   * of the last failed round. Stuck detection starts fresh: the first round after a resume is never compared
   * with the one before it.
   */
  | {
      at: 'IMPLEMENTING';
      stepId?: string;
      /** B-116: the committed diff at the resume, given when the step is a `repro` step: the files of its turn are counted against it. */
      diff?: DiffResult;
      findings: Finding[];
      openReviewFindings: Finding[];
      note?: string;
    };

export interface FlowRunInput {
  flow: FlowDefinition;
  /** Rounds allowed for the whole task (D-121a); already resolved by the host (task → flow → gates.yaml → settings). */
  maxIterations: number;
  /** The stored plan of a resumed run; a fresh run gets it from its plan step ('' when the flow has none). */
  plan?: string;
  resume?: FlowResume;
  /** B-066: the repro files of an earlier run (from the audit), so a resumed `fix` and the expect gates still get them. */
  reproFiles?: string[];
}

/** Default gate set of a stage, as the GateRunner runs it without a list (g1 also runs the skill's extraGates). */
const STAGE_DEFAULT_GATES: Partial<Record<GateStage, readonly string[]>> = { g1: ['integrity', 'quick'], g2: ['full'] };

/**
 * The gate list a gate step hands to the GateRunner, or undefined when the runner's stage behaviour applies:
 * an internal gate (`plan`, `verdict`, `diff-size`), or a list that is exactly the stage's default set in any
 * order (g1: `quick` + `integrity`; g2: `full`). `standard` only has such steps, so it runs by stage as before.
 */
export function stepGateList(step: GateStep): readonly GateRef[] | undefined {
  if (internalGateOf(step)) return undefined;
  const dflt = STAGE_DEFAULT_GATES[gateStepStage(step)];
  const names = step.gates.map((g) => (typeof g === 'string' ? g : undefined));
  if (dflt && names.length === dflt.length && dflt.every((n) => names.includes(n))) return undefined;
  return step.gates;
}

/**
 * Files a writing turn changed, from the cumulative round diff before and after it (B-053): paths that are new, or whose
 * added/removed counts differ. Without `fileStats` a path in both diffs counts as changed (over-inclusive, never missing one).
 */
export function turnFiles(before: DiffResult | undefined, after: DiffResult): string[] {
  const old = new Map((before?.fileStats ?? []).map((f) => [f.path, `${f.added}/${f.removed}`]));
  const stats = new Map((after.fileStats ?? []).map((f) => [f.path, `${f.added}/${f.removed}`]));
  const had = new Set(before?.files ?? []);
  return after.files.filter((f) => !had.has(f) || !old.has(f) || !stats.has(f) || old.get(f) !== stats.get(f));
}

/** Planner feedback when a failing step goes back to the plan step (B-052). */
function replanFeedback(stepId: string, findings: readonly Finding[]): string {
  const lines = findings.map((f) => `- ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''}: ` : ''}${f.message}`);
  return [`Step "${stepId}" failed after implementing the previous plan. Revise the plan so these findings are addressed:`, ...lines].join('\n');
}

/** Index of the step a resumed run starts at, or a message why the flow has none. */
function resumeIndex(steps: readonly FlowStep[], resume: FlowResume): number | string {
  const lastWrite = steps.findLastIndex(isWriteStep);
  if (resume.at === 'REVIEWING') {
    const i = steps.findIndex((s, idx) => s.kind === 'review' && idx > lastWrite);
    return i >= 0 ? i : 'the flow has no review step after its last implement step';
  }
  if (resume.stepId !== undefined) {
    const i = steps.findIndex((s) => s.id === resume.stepId && isWriteStep(s));
    return i >= 0 ? i : `the flow has no implement step "${resume.stepId}"`;
  }
  return lastWrite >= 0 ? lastWrite : 'the flow has no implement step';
}

/**
 * Run `flow` to its end (the last step passed) or until the host ends the task. Resolves when the flow is done;
 * every other outcome leaves through `host.end` or an error thrown by a step.
 */
export async function runFlow(host: FlowHost, input: FlowRunInput): Promise<void> {
  const { flow, maxIterations, resume } = input;
  const steps = flow.steps;
  const indexOf = (id: string) => steps.findIndex((s) => s.id === id);
  const internal = (detail: string): never => host.end({ state: 'FAILED', reason: 'internal_error', detail: `flow "${flow.name}": ${detail}` });

  let plan = input.plan ?? '';
  let feedback: string | undefined; // for the next plan step (a rejected plan)
  let round: RoundDiff | undefined; // diff of the current round
  let review: ReviewResult | undefined; // review of the current round
  let findings: Finding[] = []; // for the next writing step
  let openReviewFindings: Finding[] = [];
  // D-09 / D-121a: the previous failed round, keyed by the step its failure went back to. Two failed rounds in
  // a row that go back to the same step with the same finding set are stuck. In `standard` every failure goes
  // back to `implement`, which is the former "two failed rounds in a row" rule.
  let lastFail: { target: string; key: string } | undefined;
  // B-053: the files the `repro` steps wrote (their round's diff minus what the diff already had before the turn), kept for
  // `{{changed_tests}}` of the expect gates and the `fix` prompt. A resume gets them back from the host (B-066; the host reads
  // its `repro_files_locked` audit event); without them the gates fall back to the test files of the whole diff.
  let reproFiles: string[] = [...(input.reproFiles ?? [])];
  let note = resume?.note; // first writing step after a resume only (D-116)
  let changeRequest: string | undefined; // next writing step only (D-176)
  let cap = maxIterations;
  let alreadyEntered = false;
  let resumeDiff: DiffResult | undefined; // B-116: what the diff already had when the run was resumed
  let pc = 0;

  if (resume) {
    const at = resumeIndex(steps, resume);
    if (typeof at === 'string') return internal(`cannot resume into ${resume.at}: ${at}`);
    pc = at;
    if (resume.at === 'REVIEWING') {
      const diff = await host.roundDiff(true);
      if (!diff.ok) return host.end(diff.end ?? { state: 'FAILED', reason: 'workspace_error', detail: 'cannot resume into REVIEWING: the task branch has no changes' });
      round = diff;
    } else {
      alreadyEntered = true;
      resumeDiff = resume.diff;
      findings = resume.findings;
      openReviewFindings = resume.openReviewFindings;
    }
  }

  while (pc < steps.length) {
    const step = steps[pc]!;
    let result: StepResult;
    switch (step.kind) {
      case 'plan': {
        const r = await host.plan(step, { ...(feedback !== undefined ? { feedback } : {}) });
        feedback = undefined; // consumed (B-052): a later re-plan (on_fail back to the plan) does not see an old rejection
        if (r.ok) plan = r.plan;
        result = r;
        break;
      }
      case 'approval':
        result = await host.approval(step);
        break;
      case 'implement':
      case 'repro':
      case 'fix': {
        const guidance = note;
        note = undefined;
        const asked = changeRequest;
        changeRequest = undefined;
        const before = round?.diff ?? resumeDiff;
        const r = await host.implement(step, {
          plan,
          findings,
          ...(guidance !== undefined ? { note: guidance } : {}),
          ...(asked !== undefined ? { changeRequest: asked } : {}),
          alreadyEntered,
          ...(reproFiles.length > 0 ? { reproFiles } : {}),
        });
        alreadyEntered = false;
        findings = []; // consumed: a later writing step only gets findings of a failure after this one
        review = undefined;
        if (r.ok) {
          round = r;
          if (step.kind === 'repro') {
            reproFiles = [...new Set([...reproFiles, ...turnFiles(before, r.diff)])].sort();
            await host.lockReproFiles?.(reproFiles);
          }
        }
        result = r;
        break;
      }
      case 'gate': {
        const gates = stepGateList(step);
        result = await host.gate(step, {
          stage: gateStepStage(step),
          ...(gates ? { gates } : {}),
          plan,
          ...(round ? { diff: round.diff } : {}),
          ...(review ? { review } : {}),
          ...(reproFiles.length > 0 ? { reproFiles } : {}),
        });
        break;
      }
      case 'review': {
        if (!round) return internal(`review step "${step.id}" has no diff to review`);
        const r = await host.review(step, { plan, patch: round.patch, openReviewFindings });
        if (r.ok) review = r.review;
        result = r;
        break;
      }
      case 'pr':
        result = await host.pr(step, { plan });
        break;
    }
    if (result.ok) {
      pc++;
      continue;
    }

    if (result.next === 'end') return host.end(result.end ?? { state: 'FAILED', reason: 'internal_error', detail: `step "${step.id}" failed without an end` });
    if (result.next === 'plan') {
      const planAt = steps.findIndex((s) => s.kind === 'plan');
      if (planAt < 0) return internal(`step "${step.id}" asked to re-plan but the flow has no plan step`);
      feedback = result.feedback;
      pc = planAt;
      continue;
    }

    if (result.next === 'changes') {
      const back = steps.findLastIndex((s, i) => i < pc && isWriteStep(s));
      if (back < 0) return internal(`step "${step.id}" asked for changes but the flow has no implement step before it`);
      changeRequest = result.feedback;
      findings = [];
      openReviewFindings = [];
      lastFail = undefined; // the user's request starts fresh: it is never "the same findings again"
      if (host.iteration() >= cap) cap = host.iteration() + 1;
      pc = back;
      continue;
    }

    // An ordinary failure: the round failed. A writing step is entered again; other steps follow on_fail.
    if (result.openReviewFindings) openReviewFindings = result.openReviewFindings;
    const target = isWriteStep(step) ? step.id : onFailTarget(step);
    if (target === ON_FAIL_FAIL) {
      const detail = result.findings.map((f) => f.message).join('; ');
      return host.end({ state: 'FAILED', reason: 'step_failed', detail: `step "${step.id}" failed${detail ? `: ${detail}` : ''}` });
    }
    const back = indexOf(target);
    if (back < 0 || back > pc) return internal(`on_fail of step "${step.id}" points to "${target}", which is not an earlier step`);
    // D-24: stuck first, then the cap.
    const key = host.findingSetKey(result.findings);
    const iteration = host.iteration();
    if (lastFail && lastFail.target === target && lastFail.key === key) {
      return host.end({ state: 'FAILED', reason: 'stuck', detail: `same findings in iterations ${iteration - 1} and ${iteration}` });
    }
    if (iteration >= cap) return host.end({ state: 'FAILED', reason: 'max_iterations', detail: `max_iterations=${maxIterations} reached` });
    lastFail = { target, key };
    findings = result.findings;
    // on_fail back to the plan step (B-052): the planner sees what failed; the findings still reach the next implement.
    if (steps[back]!.kind === 'plan') feedback = replanFeedback(step.id, result.findings);
    pc = back;
  }
}
