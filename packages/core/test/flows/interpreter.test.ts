import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  builtinFlowsDir,
  findingSetKey,
  parseFlow,
  parseFlowYaml,
  runFlow,
  stepGateList,
  type Finding,
  type FlowDefinition,
  type FlowHost,
  type FlowResume,
  type GateStep,
  type StepEnd,
  type StepResult,
} from '../../src/index.js';

/** B-051: the interpreter alone, against a scripted host (no TaskRunner, no state machine). */

class Ended extends Error {
  constructor(readonly end: StepEnd) {
    super(`${end.state} ${end.reason}`);
  }
}

const finding = (message: string, file = 'a.ts'): Finding => ({ file, line: 1, severity: 'major', message });
const fail = (...messages: string[]): StepResult => ({ ok: false, findings: messages.map((m) => finding(m)), next: 'on_fail' });

/** Scripted results per step id, consumed one per call; a step without (remaining) script passes. */
function fakeHost(script: Record<string, StepResult[]> = {}) {
  const calls: string[] = [];
  const inputs: { step: string; input: Record<string, unknown> }[] = [];
  let iteration = 0;
  const next = (id: string): StepResult => script[id]?.shift() ?? { ok: true };
  const log = (id: string, input: object, note = '') => {
    calls.push(note ? `${id}${note}` : id);
    inputs.push({ step: id, input: input as Record<string, unknown> });
  };
  const host: FlowHost = {
    iteration: () => iteration,
    findingSetKey,
    end: (end) => {
      throw new Ended(end);
    },
    plan: async (step, input) => {
      log(step.id, input);
      const r = next(step.id);
      return r.ok ? { ok: true, plan: `plan${input.feedback ? ` (${input.feedback})` : ''}` } : r;
    },
    approval: async (step) => {
      log(step.id, {});
      return next(step.id);
    },
    implement: async (step, input) => {
      iteration++;
      log(step.id, input, `#${iteration}`);
      const r = next(step.id);
      return r.ok ? { ok: true, diff: { files: ['a.ts'], patch: `patch${iteration}`, linesChanged: 1 }, patch: `patch${iteration}` } : r;
    },
    roundDiff: async (reviewOnly) => {
      log('roundDiff', { reviewOnly });
      return { ok: true, diff: { files: ['a.ts'], patch: 'committed', linesChanged: 1 }, patch: 'committed' };
    },
    gate: async (step, input) => {
      log(step.id, input);
      return next(step.id);
    },
    review: async (step, input) => {
      log(step.id, input);
      const r = next(step.id);
      return r.ok ? { ok: true, review: { verdict: 'pass', findings: [] } } : r;
    },
    pr: async (step, input) => {
      log(step.id, input);
      return next(step.id);
    },
  };
  const inputOf = (step: string, nth = 0) => inputs.filter((i) => i.step === step)[nth]!.input;
  return { host, calls, inputOf, iteration: () => iteration };
}

function flowOf(raw: object): FlowDefinition {
  const r = parseFlow(raw, 'test.yaml');
  expect(r.issues).toEqual([]);
  return r.flow!;
}

async function run(flow: FlowDefinition, script: Record<string, StepResult[]> = {}, opts: { maxIterations?: number; resume?: FlowResume; plan?: string } = {}) {
  const h = fakeHost(script);
  let end: StepEnd | undefined;
  try {
    await runFlow(h.host, { flow, maxIterations: opts.maxIterations ?? 5, ...(opts.resume ? { resume: opts.resume } : {}), ...(opts.plan !== undefined ? { plan: opts.plan } : {}) });
  } catch (e) {
    if (!(e instanceof Ended)) throw e;
    end = e.end;
  }
  return { ...h, end };
}

const standard = async () => {
  const file = join(builtinFlowsDir(), 'standard.yaml');
  return parseFlowYaml(await readFile(file, 'utf8'), file).flow!;
};

/** Two writing steps, each with its own gate: a → check-a (back to a) → b → check-b (back to b) → review → verdict → pr. */
const TWO_WRITERS = () =>
  flowOf({
    name: 'two',
    description: 'two writing steps',
    steps: [
      { id: 'a', kind: 'implement' },
      { id: 'check-a', kind: 'gate', gates: ['lint'], on_fail: 'a' },
      { id: 'b', kind: 'implement' },
      { id: 'check-b', kind: 'gate', stage: 'g2', gates: ['full'], on_fail: 'b' },
      { id: 'review', kind: 'review', on_fail: 'b' },
      { id: 'verdict', kind: 'gate', gates: ['verdict'], on_fail: 'a' },
      { id: 'approve-pr', kind: 'approval', point: 'pr' },
      { id: 'pr', kind: 'pr' },
    ],
  });

describe('runFlow — standard.yaml', () => {
  it('pass: every step once, in file order', async () => {
    const r = await run(await standard());
    expect(r.end).toBeUndefined();
    expect(r.calls).toEqual(['plan', 'plan-gate', 'approve-plan', 'implement#1', 'g1', 'g2', 'review', 'verdict', 'diff-size', 'approve-pr', 'pr']);
    // The stage's default gate set: no list is handed to the GateRunner, so it runs by stage as before.
    for (const id of ['plan-gate', 'g1', 'g2', 'verdict', 'diff-size']) expect(r.inputOf(id)).not.toHaveProperty('gates');
    expect(r.inputOf('g1')).toMatchObject({ stage: 'g1', plan: 'plan', diff: { patch: 'patch1' } });
    expect(r.inputOf('g1')).not.toHaveProperty('review');
    expect(r.inputOf('verdict')).toMatchObject({ stage: 'g3', review: { verdict: 'pass' } });
    expect(r.inputOf('review')).toMatchObject({ plan: 'plan', patch: 'patch1', openReviewFindings: [] });
  });

  it('a failing step goes back to implement with its findings; the next round starts at implement, not at the plan', async () => {
    const r = await run(await standard(), { g2: [fail('tests red')] });
    expect(r.calls).toEqual(['plan', 'plan-gate', 'approve-plan', 'implement#1', 'g1', 'g2', 'implement#2', 'g1', 'g2', 'review', 'verdict', 'diff-size', 'approve-pr', 'pr']);
    expect(r.inputOf('implement', 0)).toMatchObject({ findings: [], alreadyEntered: false });
    expect(r.inputOf('implement', 1)).toMatchObject({ findings: [{ message: 'tests red' }] });
  });

  it('a rejected plan re-plans with the comment and is not a round (D-24)', async () => {
    const r = await run(await standard(), { 'approve-plan': [{ ok: false, findings: [], next: 'plan', feedback: 'smaller' }] });
    expect(r.calls.slice(0, 7)).toEqual(['plan', 'plan-gate', 'approve-plan', 'plan', 'plan-gate', 'approve-plan', 'implement#1']);
    expect(r.inputOf('plan', 1)).toEqual({ feedback: 'smaller' });
    expect(r.inputOf('implement')).toMatchObject({ plan: 'plan (smaller)' });
    expect(r.iteration()).toBe(1);
  });

  it('a step that asks to end ends the task with that end (G_PLAN, a rejected PR)', async () => {
    const end: StepEnd = { state: 'FAILED', reason: 'plan_gate_failed', detail: 'plan is empty' };
    const r = await run(await standard(), { 'plan-gate': [{ ok: false, findings: [], next: 'end', end }] });
    expect(r.end).toEqual(end);
    expect(r.calls).toEqual(['plan', 'plan-gate']);
  });

  it('stuck: the same findings in two failed rounds in a row, whichever step reports them (D-09); checked before the cap (D-24)', async () => {
    const r = await run(await standard(), { g1: [fail('bug')], verdict: [fail('BUG')] }, { maxIterations: 2 });
    expect(r.end).toEqual({ state: 'FAILED', reason: 'stuck', detail: 'same findings in iterations 1 and 2' });
    const other = await run(await standard(), { g1: [fail('one'), fail('two'), fail('one')] }, { maxIterations: 9 });
    expect(other.end).toBeUndefined(); // one, two, one: never twice in a row
    expect(other.iteration()).toBe(4);
  });

  it('max_iterations counts every round of the task', async () => {
    const r = await run(await standard(), { g1: [fail('one')], g2: [fail('two')], 'diff-size': [fail('three')] }, { maxIterations: 3 });
    expect(r.end).toEqual({ state: 'FAILED', reason: 'max_iterations', detail: 'max_iterations=3 reached' });
    expect(r.calls.filter((c) => c.startsWith('implement'))).toEqual(['implement#1', 'implement#2', 'implement#3']);
  });

  it('a writing step that changed nothing fails the round and is entered again (D-84)', async () => {
    const r = await run(await standard(), { implement: [fail('no changes were made')] });
    expect(r.calls.slice(3, 6)).toEqual(['implement#1', 'implement#2', 'g1']);
    expect(r.inputOf('implement', 1)).toMatchObject({ findings: [{ message: 'no changes were made' }] });
  });

  it('open review findings follow the failing step: set by it, cleared by []; unchanged when it says nothing (D-25)', async () => {
    const open = [finding('bug')];
    const r = await run(await standard(), {
      verdict: [{ ok: false, findings: open, next: 'on_fail', openReviewFindings: open }],
      g1: [{ ok: true }, fail('lint')],
      'diff-size': [{ ok: false, findings: [finding('too big')], next: 'on_fail', openReviewFindings: [] }],
    });
    // round 1 fails at verdict → open; round 2 fails at g1 (says nothing) → still open in round 3; G4 clears → round 4.
    expect([0, 1, 2].map((n) => r.inputOf('review', n).openReviewFindings)).toEqual([[], open, []]);
    expect(r.end).toBeUndefined();
  });

  it('resume into REVIEWING: the committed diff, starting at the review step; a later failure implements as usual, with the note', async () => {
    const r = await run(await standard(), { verdict: [fail('bug')] }, { plan: 'stored plan', resume: { at: 'REVIEWING', note: 'try X' } });
    expect(r.calls).toEqual(['roundDiff', 'review', 'verdict', 'implement#1', 'g1', 'g2', 'review', 'verdict', 'diff-size', 'approve-pr', 'pr']);
    expect(r.inputOf('roundDiff')).toEqual({ reviewOnly: true });
    expect(r.inputOf('review', 0)).toMatchObject({ plan: 'stored plan', patch: 'committed' });
    expect(r.inputOf('implement')).toMatchObject({ note: 'try X', alreadyEntered: false, findings: [{ message: 'bug' }] });
  });

  it('resume into IMPLEMENTING: old findings + note for the first round only, and stuck detection starts fresh (D-116)', async () => {
    const old = [finding('bug')];
    const resume: FlowResume = { at: 'IMPLEMENTING', findings: old, openReviewFindings: old, note: 'try X' };
    const r = await run(await standard(), { g1: [fail('bug'), fail('bug')] }, { plan: 'stored plan', resume });
    expect(r.calls).toEqual(['implement#1', 'g1', 'implement#2', 'g1']);
    expect(r.inputOf('implement', 0)).toEqual({ plan: 'stored plan', findings: old, note: 'try X', alreadyEntered: true });
    expect(r.inputOf('implement', 1)).toEqual({ plan: 'stored plan', findings: [finding('bug')], alreadyEntered: false });
    // The first failure after the resume is not compared with the round before the resume; the second one is stuck.
    expect(r.end).toMatchObject({ reason: 'stuck' });
  });
});

describe('runFlow — custom flows', () => {
  it('a flow without a plan starts at its first step with an empty plan', async () => {
    const flow = flowOf({
      name: 'mini',
      description: 'no plan',
      steps: [
        { id: 'implement', kind: 'implement' },
        { id: 'checks', kind: 'gate', gates: ['lint', { name: 'scope', use: 'builtin/scope', with: { allow_write: ['docs/**'] } }], on_fail: 'implement' },
        { id: 'review', kind: 'review', on_fail: 'implement' },
        { id: 'verdict', kind: 'gate', gates: ['verdict'], on_fail: 'implement' },
        { id: 'approve-pr', kind: 'approval', point: 'pr' },
        { id: 'pr', kind: 'pr' },
      ],
    });
    const r = await run(flow);
    expect(r.calls).toEqual(['implement#1', 'checks', 'review', 'verdict', 'approve-pr', 'pr']);
    expect(r.inputOf('implement')).toMatchObject({ plan: '' });
    // Not the stage's default set → the step's own list goes to the GateRunner.
    expect(r.inputOf('checks')).toMatchObject({ stage: 'g1', gates: flow.steps[1]!.kind === 'gate' ? (flow.steps[1] as GateStep).gates : [] });
    expect(r.inputOf('pr')).toEqual({ plan: '' });
  });

  it('on_fail to a step in the middle: only the steps from there on run again', async () => {
    const r = await run(TWO_WRITERS(), { 'check-b': [fail('red')] });
    expect(r.calls).toEqual(['a#1', 'check-a', 'b#2', 'check-b', 'b#3', 'check-b', 'review', 'verdict', 'approve-pr', 'pr']);
    expect(r.inputOf('b', 0)).toMatchObject({ findings: [] });
    expect(r.inputOf('b', 1)).toMatchObject({ findings: [{ message: 'red' }] });
  });

  it('findings go to the next writing step entered and are not handed on to a later one', async () => {
    const r = await run(TWO_WRITERS(), { 'check-a': [fail('lint')], verdict: [fail('bug')] });
    expect(r.calls).toEqual(['a#1', 'check-a', 'a#2', 'check-a', 'b#3', 'check-b', 'review', 'verdict', 'a#4', 'check-a', 'b#5', 'check-b', 'review', 'verdict', 'approve-pr', 'pr']);
    expect(r.inputOf('a', 1)).toMatchObject({ findings: [{ message: 'lint' }] });
    expect(r.inputOf('b', 0)).toMatchObject({ findings: [] }); // `a` consumed them
    expect(r.inputOf('a', 2)).toMatchObject({ findings: [{ message: 'bug' }] });
    // A new round forgets the previous round's review: gates before the next review step do not see it.
    expect(r.inputOf('check-b', 1)).not.toHaveProperty('review');
  });

  it('stuck is per loop-back step: the same findings from steps that go back to different steps are not stuck (D-121a)', async () => {
    const r = await run(TWO_WRITERS(), { 'check-a': [fail('same')], 'check-b': [fail('same'), fail('same')] });
    // check-a fails "same" (→ a), then check-b fails "same" (→ b): different loops. check-b again: stuck.
    expect(r.calls).toEqual(['a#1', 'check-a', 'a#2', 'check-a', 'b#3', 'check-b', 'b#4', 'check-b']);
    expect(r.end).toEqual({ state: 'FAILED', reason: 'stuck', detail: 'same findings in iterations 3 and 4' });
  });

  it('stuck needs two failed rounds in a row: a different failure in between resets it', async () => {
    const r = await run(TWO_WRITERS(), { 'check-b': [fail('same'), fail('other'), fail('same')] }, { maxIterations: 9 });
    expect(r.end).toBeUndefined();
    expect(r.iteration()).toBe(5);
  });

  it('max_iterations is for the whole task, across writing steps', async () => {
    const r = await run(TWO_WRITERS(), { 'check-a': [fail('one')], 'check-b': [fail('two')] }, { maxIterations: 3 });
    // a#1 fails, a#2, b#3 fails at check-b: 3 rounds used.
    expect(r.calls).toEqual(['a#1', 'check-a', 'a#2', 'check-a', 'b#3', 'check-b']);
    expect(r.end).toEqual({ state: 'FAILED', reason: 'max_iterations', detail: 'max_iterations=3 reached' });
  });

  it('on_fail: fail (also the default) ends the task FAILED step_failed, without a stuck / cap check', async () => {
    const flow = flowOf({
      name: 'strict',
      description: 'gate ends the task',
      steps: [
        { id: 'implement', kind: 'implement' },
        { id: 'checks', kind: 'gate', gates: ['quick'] },
        { id: 'review', kind: 'review', on_fail: 'implement' },
        { id: 'verdict', kind: 'gate', gates: ['verdict'], on_fail: 'implement' },
        { id: 'approve-pr', kind: 'approval', point: 'pr' },
        { id: 'pr', kind: 'pr' },
      ],
    });
    const r = await run(flow, { checks: [fail('lint error', 'x')] }, { maxIterations: 1 });
    expect(r.end).toEqual({ state: 'FAILED', reason: 'step_failed', detail: 'step "checks" failed: lint error; x' });
    expect(r.calls).toEqual(['implement#1', 'checks']);
  });

  it('resume: IMPLEMENTING enters the last writing step (or the one named); REVIEWING the first review after it', async () => {
    const two = TWO_WRITERS();
    const impl: FlowResume = { at: 'IMPLEMENTING', findings: [], openReviewFindings: [] };
    expect((await run(two, {}, { resume: impl })).calls).toEqual(['b#1', 'check-b', 'review', 'verdict', 'approve-pr', 'pr']);
    expect((await run(two, {}, { resume: { ...impl, stepId: 'a' } })).calls.slice(0, 3)).toEqual(['a#1', 'check-a', 'b#2']);
    expect((await run(two, {}, { resume: { at: 'REVIEWING' } })).calls).toEqual(['roundDiff', 'review', 'verdict', 'approve-pr', 'pr']);
    expect((await run(two, {}, { resume: { ...impl, stepId: 'review' } })).end).toMatchObject({ reason: 'internal_error' });
  });
});

describe('stepGateList', () => {
  const step = (gates: GateStep['gates'], stage?: 'g1' | 'g2'): GateStep => ({ id: 's', kind: 'gate', gates, ...(stage ? { stage } : {}) });
  it('is undefined (run by stage) for the stage default set in any order and for internal gates', () => {
    expect(stepGateList(step(['quick', 'integrity']))).toBeUndefined();
    expect(stepGateList(step(['integrity', 'quick'], 'g1'))).toBeUndefined();
    expect(stepGateList(step(['full'], 'g2'))).toBeUndefined();
    for (const g of ['plan', 'verdict', 'diff-size']) expect(stepGateList(step([g]))).toBeUndefined();
  });
  it('is the step’s list otherwise', () => {
    expect(stepGateList(step(['quick']))).toEqual(['quick']);
    expect(stepGateList(step(['full']))).toEqual(['full']); // g1 stage
    expect(stepGateList(step(['quick', 'integrity'], 'g2'))).toEqual(['quick', 'integrity']);
    expect(stepGateList(step(['quick', 'integrity', 'lint']))).toEqual(['quick', 'integrity', 'lint']);
    const inline = { name: 'scope', use: 'builtin/scope', with: { allow_write: ['docs/**'] } };
    expect(stepGateList(step(['integrity', inline]))).toEqual(['integrity', inline]);
  });
});
