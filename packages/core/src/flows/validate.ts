/**
 * Cross-step rules of a flow (B-049, D-121). Every rule reports a field-level issue; nothing throws.
 */
import { parse as parseYaml } from 'yaml';
import type { GateStage } from '../gates/types.js';
import {
  DEFAULT_REVIEW_MERGE,
  INTERNAL_GATES,
  ON_FAIL_FAIL,
  WRITE_STEP_KINDS,
  parseFlowShape,
  type FlowDefinition,
  type FlowIssue,
  type FlowStep,
  type GateStep,
  type InternalGateName,
  type ReviewMerge,
  type ReviewStep,
} from './schema.js';

export interface ValidateFlowOptions {
  /** Settings switch (D-121c, default off): only then is `review: none` accepted. */
  allowFlowsWithoutReview?: boolean;
}

export function isWriteStep(step: FlowStep): boolean {
  return WRITE_STEP_KINDS.includes(step.kind);
}

const gateName = (g: GateStep['gates'][number]) => (typeof g === 'string' ? g : g.name);

/** The internal gate a gate step runs (`plan`, `verdict`, `diff-size`), if any. */
export function internalGateOf(step: FlowStep): InternalGateName | undefined {
  if (step.kind !== 'gate') return undefined;
  const name = step.gates.map(gateName).find((n) => Object.hasOwn(INTERNAL_GATES, n));
  return name as InternalGateName | undefined;
}

/** Orchestrator stage of a gate step: the internal gate's fixed stage, else `stage` (default g1). */
export function gateStepStage(step: GateStep): GateStage {
  const internal = internalGateOf(step);
  return internal ? INTERNAL_GATES[internal] : (step.stage ?? 'g1');
}

/** Where a failing gate/review step goes: a step id, or `fail` (also when unset). */
export function onFailTarget(step: FlowStep): string {
  return (step.kind === 'gate' || step.kind === 'review' ? step.on_fail : undefined) ?? ON_FAIL_FAIL;
}

/** B-067: the merge rule of a review step with `agents` (default `all-pass`). */
export function reviewMerge(step: ReviewStep): ReviewMerge {
  return step.merge ?? DEFAULT_REVIEW_MERGE;
}

/** Semantic issues of a shape-valid flow. Empty = valid. */
export function validateFlow(flow: FlowDefinition, file: string, opts: ValidateFlowOptions = {}): FlowIssue[] {
  const issues: FlowIssue[] = [];
  const add = (path: string, message: string) => issues.push({ file, path, message });
  const steps = flow.steps;
  const at = (i: number, field?: string) => (field ? `steps.${i}.${field}` : `steps.${i}`);

  // B-052: the task leaves CREATED into the state of its first step, which must be a plan or implement step (CREATED
  // → PLANNING | IMPLEMENTING). An approval or pr step first is already reported by the rules below.
  const first = steps[0];
  if (first && (first.kind === 'gate' || first.kind === 'review')) add(at(0, 'kind'), 'the first step must be a plan or implement step');

  // B-067: a review step names one agent (`agent`) or several (`agents`), each once; `merge` only combines `agents`.
  steps.forEach((s, i) => {
    if (s.kind !== 'review') return;
    if (s.agents !== undefined && s.agent !== undefined) add(at(i, 'agents'), 'a review step takes either agent or agents, not both');
    s.agents?.forEach((a, j) => {
      if (s.agents!.indexOf(a) !== j) add(at(i, `agents.${j}`), `agent "${a}" is listed twice`);
    });
    if (s.merge !== undefined && s.agents === undefined) add(at(i, 'merge'), 'merge combines the verdicts of agents: set agents (several reviewers)');
  });

  // Unique ids.
  const firstIndex = new Map<string, number>();
  steps.forEach((s, i) => {
    const prev = firstIndex.get(s.id);
    if (prev === undefined) firstIndex.set(s.id, i);
    else add(at(i, 'id'), `duplicate step id "${s.id}" (already used by steps.${prev})`);
  });

  const writeIdx = steps.flatMap((s, i) => (isWriteStep(s) ? [i] : []));
  const lastWriteBefore = (i: number) => {
    let r = -1;
    for (const w of writeIdx) if (w < i) r = w;
    return r;
  };

  // on_fail: an earlier step, and the loop back must pass through a writing agent step.
  steps.forEach((s, i) => {
    if (s.kind !== 'gate' && s.kind !== 'review') return;
    const target = s.on_fail;
    if (target === undefined || target === ON_FAIL_FAIL) return;
    const t = firstIndex.get(target);
    if (t === undefined) return add(at(i, 'on_fail'), `on_fail points to unknown step "${target}" (use a step id or "${ON_FAIL_FAIL}")`);
    if (t >= i) return add(at(i, 'on_fail'), `on_fail must point back to an earlier step; "${target}" is not before "${s.id}"`);
    if (!writeIdx.some((w) => w >= t && w < i)) {
      add(at(i, 'on_fail'), `the loop from "${s.id}" back to "${target}" has no implement step, so it would repeat without changing anything`);
    }
  });

  // Plan: at most one, before every write step, followed directly by the `plan` gate (G_PLAN).
  const planIdx = steps.flatMap((s, i) => (s.kind === 'plan' ? [i] : []));
  planIdx.slice(1).forEach((i) => add(at(i, 'kind'), 'a flow may have only one plan step'));
  const plan = planIdx[0];
  if (plan !== undefined) {
    if (writeIdx.some((w) => w < plan)) add(at(plan, 'kind'), 'the plan step must come before every implement step');
    const next = steps[plan + 1];
    if (!next || internalGateOf(next) !== 'plan') add(at(plan), 'the plan step must be followed directly by a gate step running the "plan" gate (G_PLAN)');
  }

  // Gate steps: internal gates stand alone, take no stage, and sit where the orchestrator expects them.
  steps.forEach((s, i) => {
    if (s.kind !== 'gate') return;
    const internal = internalGateOf(s);
    if (!internal) return;
    if (s.gates.length > 1) add(at(i, 'gates'), `the "${internal}" gate must be the only gate of its step`);
    if (s.stage !== undefined) add(at(i, 'stage'), `stage cannot be set on a "${internal}" gate step (it runs at ${INTERNAL_GATES[internal]})`);
    if (internal === 'plan') {
      if (steps[i - 1]?.kind !== 'plan') add(at(i, 'gates'), 'the "plan" gate must come directly after the plan step');
      // D-22: a failed G_PLAN ends the task; the plan is never redone automatically.
      if (s.on_fail !== undefined && s.on_fail !== ON_FAIL_FAIL) add(at(i, 'on_fail'), `the "plan" gate cannot loop: on_fail must be "${ON_FAIL_FAIL}" (D-22)`);
    }
    if (internal === 'verdict') {
      const from = lastWriteBefore(i);
      if (!steps.some((r, j) => r.kind === 'review' && j > from && j < i)) {
        add(at(i, 'gates'), 'the "verdict" gate (G3) needs a review step after the last implement step and before it');
      }
    }
  });

  // D-121c: a review has effect only through the verdict gate (G3) after it, before the next writing step / pr.
  steps.forEach((s, i) => {
    if (s.kind !== 'review') return;
    let end = steps.findIndex((r, j) => j > i && (isWriteStep(r) || r.kind === 'pr'));
    if (end < 0) end = steps.length;
    if (!steps.some((r, j) => j > i && j < end && internalGateOf(r) === 'verdict')) {
      add(at(i, 'kind'), 'a review step must be followed by a gate step running the "verdict" gate (G3) before the next implement step or the pr step');
    }
  });

  // Approvals: one per point; plan approval right after the plan (and its G_PLAN), pr approval right before pr.
  const seenPoint = new Set<string>();
  steps.forEach((s, i) => {
    if (s.kind !== 'approval') return;
    if (seenPoint.has(s.point)) add(at(i, 'point'), `only one approval step may use point "${s.point}"`);
    seenPoint.add(s.point);
    if (s.point === 'plan') {
      const prev = steps[i - 1];
      const prevPrev = steps[i - 2];
      const ok = prev?.kind === 'plan' || (prev && internalGateOf(prev) === 'plan' && prevPrev?.kind === 'plan');
      if (!ok) add(at(i, 'point'), 'an approval with point "plan" must come directly after the plan step (and its "plan" gate)');
    } else if (steps[i + 1]?.kind !== 'pr') {
      add(at(i, 'point'), 'an approval with point "pr" must come directly before the pr step');
    }
  });

  // review: none (D-121c).
  const reviewIdx = steps.flatMap((s, i) => (s.kind === 'review' ? [i] : []));
  if (flow.review === 'none') {
    if (!opts.allowFlowsWithoutReview) add('review', 'flows without a model review are disabled (Settings: allowFlowsWithoutReview; deviates from SPEC §1)');
    if (reviewIdx.length > 0) add('review', '"review: none" conflicts with the review step(s) of this flow');
  }

  // PR: exactly one, last, after the final implement step has been gated and reviewed.
  const prIdx = steps.flatMap((s, i) => (s.kind === 'pr' ? [i] : []));
  if (prIdx.length === 0) add('steps', 'a flow must end with a pr step (no other final state yet, D-121b)');
  prIdx.slice(1).forEach((i) => add(at(i, 'kind'), 'a flow may have only one pr step'));
  const pr = prIdx[0];
  if (pr !== undefined) {
    if (pr !== steps.length - 1) add(at(pr, 'kind'), 'the pr step must be the last step');
    const before = steps[pr - 1];
    if (!(before?.kind === 'approval' && before.point === 'pr')) add(at(pr, 'kind'), 'the pr step must come directly after an approval step with point "pr" (so the task\'s PR approval takes effect)');
    const from = lastWriteBefore(pr);
    if (from < 0) add(at(pr, 'kind'), 'the pr step needs an implement step before it');
    else {
      const between = steps.slice(from + 1, pr);
      if (!between.some((s) => s.kind === 'gate' && internalGateOf(s) !== 'plan')) {
        add(at(pr, 'kind'), 'the pr step must come after at least one gate step following the last implement step');
      }
      if (flow.review !== 'none' && !between.some((s) => s.kind === 'review')) {
        add(at(pr, 'kind'), 'the pr step must come after a review step following the last implement step (or declare "review: none", D-121c)');
      }
    }
  }
  return issues;
}

/** Shape + semantic check of a parsed value (YAML file or API `flowOverride`). */
export function parseFlow(raw: unknown, file: string, opts: ValidateFlowOptions = {}): { flow?: FlowDefinition; issues: FlowIssue[] } {
  const shape = parseFlowShape(raw, file);
  if (!shape.flow) return shape;
  const issues = validateFlow(shape.flow, file, opts);
  return issues.length > 0 ? { issues } : { flow: shape.flow, issues };
}

/** Parse one flow YAML text. */
export function parseFlowYaml(text: string, file: string, opts: ValidateFlowOptions = {}): { flow?: FlowDefinition; issues: FlowIssue[] } {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    return { issues: [{ file, path: '', message: `YAML syntax error: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}` }] };
  }
  return parseFlow(raw, file, opts);
}
