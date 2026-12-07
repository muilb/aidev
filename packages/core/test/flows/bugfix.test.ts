import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  builtinFlowsDir,
  fakeScenario,
  findingSetKey,
  gateFail,
  gatePass,
  parseFlow,
  parseFlowYaml,
  runFlow,
  type DiffResult,
  type FlowDefinition,
  type FlowHost,
  type GateStageInput,
  type StepEnd,
  type StepResult,
} from '../../src/index.js';
import { turnFiles } from '../../src/flows/interpreter.js';
import { implementPrompt } from '../../src/orchestrator/prompts.js';
import { createHarness, type Harness } from '../helpers.js';

/** B-053: the built-in `bugfix` flow (`repro` and `fix` steps), its validation, and the interpreter/runner plumbing for it. */

let h: Harness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
});

const bugfix = async (): Promise<FlowDefinition> => {
  const file = join(builtinFlowsDir(), 'bugfix.yaml');
  const r = parseFlowYaml(await readFile(file, 'utf8'), file);
  expect(r.issues).toEqual([]);
  return r.flow!;
};

describe('bugfix.yaml (B-053)', () => {
  it('is valid and has the repro → must-fail → fix → checks → review → verdict → diff-size → approve-pr → pr shape', async () => {
    const f = await bugfix();
    expect(f.steps.map((s) => `${s.id}:${s.kind}`)).toEqual([
      'repro:repro',
      'must-fail:gate',
      'fix:fix',
      'checks:gate',
      'checks-full:gate',
      'review:review',
      'verdict:gate',
      'diff-size:gate',
      'approve-pr:approval',
      'pr:pr',
    ]);
    const must = f.steps[1]!;
    expect(must).toMatchObject({ on_fail: 'repro' });
    expect(f.steps[1]).toMatchObject({ gates: [{ name: 'repro-scope', use: 'builtin/scope' }, { name: 'must-fail', use: 'builtin/expect-fail', with: { run: 'node --test {{changed_tests}}' } }] });
    expect(f.steps[3]).toMatchObject({ on_fail: 'fix', gates: [{ name: 'repro-passes', use: 'builtin/expect-pass' }, 'quick', 'integrity'] });
    expect(f.steps[0]).toMatchObject({ kind: 'repro', allow_write: expect.arrayContaining(['**/test/**', '**/*.test.*']) });
  });

  it('repro and fix are writing steps: on_fail may loop back to them, a loop without one is still refused', () => {
    const base = (steps: object[]) => parseFlow({ name: 'x', description: 'x', steps }, 'x.yaml').issues.map((i) => i.path);
    const tail = [
      { id: 'review', kind: 'review' },
      { id: 'verdict', kind: 'gate', gates: ['verdict'] },
      { id: 'approve-pr', kind: 'approval', point: 'pr' },
      { id: 'pr', kind: 'pr' },
    ];
    expect(base([{ id: 'repro', kind: 'repro' }, { id: 'g', kind: 'gate', gates: ['quick'], on_fail: 'repro' }, { id: 'fix', kind: 'fix' }, { id: 'g2', kind: 'gate', gates: ['quick'], on_fail: 'fix' }, ...tail])).toEqual([]);
    // fix first: allowed shape-wise (the first step must be a plan or a writing step).
    expect(base([{ id: 'fix', kind: 'fix' }, { id: 'g', kind: 'gate', gates: ['quick'], on_fail: 'fix' }, ...tail])).toEqual([]);
    expect(base([{ id: 'repro', kind: 'repro' }, { id: 'g', kind: 'gate', gates: ['quick'], on_fail: 'repro' }, { id: 'g2', kind: 'gate', gates: ['quick'], on_fail: 'g' }, ...tail])).toEqual(['steps.2.on_fail']);
    // A plan after a repro step is refused like after implement.
    expect(base([{ id: 'repro', kind: 'repro' }, { id: 'plan', kind: 'plan' }, ...tail])).toContain('steps.1.kind');
    // Unknown kinds list the new ones.
    const r = parseFlow({ name: 'x', description: 'x', steps: [{ id: 'a', kind: 'nope' }] }, 'x.yaml');
    expect(r.issues[0]!.message).toContain('repro, fix');
  });

  it('repro/fix accept agent, prompt and allow_write like implement', () => {
    const r = parseFlow(
      { name: 'x', description: 'x', steps: [{ id: 'repro', kind: 'repro', agent: 'tester', prompt: 'Use vitest.', allow_write: ['test/**'] }, { id: 'fix', kind: 'fix', agent: 'builder' }] },
      'x.yaml',
    );
    expect(r.issues.filter((i) => !/step|pr/.test(i.message))).toEqual([]);
    expect(r.issues.map((i) => i.path)).not.toContain('steps.0.prompt');
  });
});

describe('turnFiles (B-053)', () => {
  const d = (stats: Record<string, [number, number]>): DiffResult => ({
    files: Object.keys(stats),
    patch: '',
    linesChanged: 0,
    fileStats: Object.entries(stats).map(([path, [added, removed]]) => ({ path, added, removed })),
  });
  it('is every file of the first turn; later only new files and files whose counts changed', () => {
    expect(turnFiles(undefined, d({ 'a.test.js': [3, 0] }))).toEqual(['a.test.js']);
    expect(turnFiles(d({ 'a.test.js': [3, 0] }), d({ 'a.test.js': [3, 0], 'b.test.js': [2, 0], 'src/x.js': [1, 1] }))).toEqual(['b.test.js', 'src/x.js']);
    expect(turnFiles(d({ 'a.test.js': [3, 0] }), d({ 'a.test.js': [5, 1] }))).toEqual(['a.test.js']);
  });
  it('without fileStats every file counts (never misses one)', () => {
    const plain = (files: string[]): DiffResult => ({ files, patch: '', linesChanged: 0 });
    expect(turnFiles(plain(['a']), plain(['a', 'b']))).toEqual(['a', 'b']);
  });
});

describe('prompts (B-053)', () => {
  const base = { task: 'Crash on empty list', plan: undefined, iteration: 1, findings: [] };
  it('implement is unchanged; repro asks for a failing test only; fix names the repro files', () => {
    expect(implementPrompt(base)).toContain('Implement the task in the working directory.');
    const repro = implementPrompt({ ...base, kind: 'repro' });
    expect(repro).toContain('## Reproduce the bug');
    expect(repro).toContain('do not change product code');
    expect(repro).not.toContain('Implement the task in the working directory.');
    const fix = implementPrompt({ ...base, kind: 'fix', reproFiles: ['test/a.test.js', 'test/b.test.js'] });
    expect(fix).toContain('## Fix the bug');
    expect(fix).toContain('test/a.test.js, test/b.test.js');
    expect(fix).toContain('Do not modify, move, skip, weaken or delete the reproducing test');
    const again = implementPrompt({ ...base, iteration: 2, kind: 'repro', findings: [{ file: '', line: 0, severity: 'major', message: 'the test passed' }] });
    expect(again).toContain('## Fix these findings (round 2)');
    expect(again).toContain('## Reproduce the bug');
  });
});

// -------------------------------------------------------------------------------------------- interpreter

class Ended extends Error {
  constructor(readonly end: StepEnd) {
    super(`${end.state} ${end.reason}`);
  }
}
const failing = (message: string): StepResult => ({ ok: false, findings: [{ file: '', line: 0, severity: 'major', message }], next: 'on_fail' });

/** A host that records calls; `files` = the cumulative diff after each write step (by call number). */
function host(script: Record<string, StepResult[]>, diffs: string[][]) {
  const calls: string[] = [];
  const inputs: Record<string, unknown>[] = [];
  let iteration = 0;
  const h: FlowHost = {
    iteration: () => iteration,
    findingSetKey,
    end: (end) => {
      throw new Ended(end);
    },
    plan: async () => ({ ok: true, plan: '' }),
    approval: async () => ({ ok: true }),
    implement: async (step, input) => {
      iteration++;
      calls.push(`${step.id}#${iteration}`);
      inputs.push({ step: step.id, ...input });
      const r = script[step.id]?.shift() ?? { ok: true as const };
      if (!r.ok) return r;
      const files = diffs[iteration - 1] ?? [];
      return { ok: true, diff: { files, patch: 'p', linesChanged: 1 }, patch: 'p' };
    },
    roundDiff: async () => ({ ok: true, diff: { files: [], patch: '', linesChanged: 0 }, patch: '' }),
    gate: async (step, input) => {
      calls.push(step.id);
      inputs.push({ step: step.id, ...input });
      return script[step.id]?.shift() ?? { ok: true };
    },
    review: async (step) => {
      calls.push(step.id);
      return { ok: true, review: { verdict: 'pass', findings: [] } };
    },
    pr: async (step) => {
      calls.push(step.id);
      return { ok: true };
    },
  };
  return { h, calls, inputs };
}
const run = async (flow: FlowDefinition, script: Record<string, StepResult[]>, diffs: string[][], maxIterations = 6) => {
  const x = host(script, diffs);
  let end: StepEnd | undefined;
  try {
    await runFlow(x.h, { flow, maxIterations });
  } catch (e) {
    if (!(e instanceof Ended)) throw e;
    end = e.end;
  }
  return { ...x, end };
};

describe('runFlow — bugfix (B-053)', () => {
  it('B-116: a run resumed at `repro` counts the files of its turn against the diff it was given, not the whole diff', async () => {
    const f = await bugfix();
    const stats = (files: string[]) => ({ files, patch: 'p', linesChanged: 1, fileStats: files.map((path) => ({ path, added: 1, removed: 0 })) });
    const x = host({}, []);
    x.h.implement = async (step) => {
      x.calls.push(step.id);
      return { ok: true, diff: stats(['src/old.js', 'test/a.test.js', 'src/fix.js'].slice(0, x.calls.filter((c) => c === 'repro' || c === 'fix').length + 1)), patch: 'p' };
    };
    await runFlow(x.h, { flow: f, maxIterations: 6, resume: { at: 'IMPLEMENTING', stepId: 'repro', diff: stats(['src/old.js']), findings: [], openReviewFindings: [] } });
    expect(x.calls.slice(0, 3)).toEqual(['repro', 'must-fail', 'fix']);
    expect(x.inputs.find((i) => i.step === 'must-fail')).toMatchObject({ reproFiles: ['test/a.test.js'] });
    // without the diff every file the branch already had would count as a repro file
    const z = host({}, []);
    z.h.implement = async (step) => {
      z.calls.push(step.id);
      return { ok: true, diff: stats(['src/old.js', 'test/a.test.js']), patch: 'p' };
    };
    await runFlow(z.h, { flow: f, maxIterations: 6, resume: { at: 'IMPLEMENTING', stepId: 'repro', findings: [], openReviewFindings: [] } });
    expect(z.inputs.find((i) => i.step === 'must-fail')).toMatchObject({ reproFiles: ['src/old.js', 'test/a.test.js'] });
  });

  it('a reproduction that does not fail goes back to repro (a new round), then fix, checks, review, pr; repro files reach the gates and the fix', async () => {
    const f = await bugfix();
    const r = await run(f, { 'must-fail': [failing('the test passed, but it must fail')] }, [['test/a.test.js'], ['test/a.test.js', 'test/b.test.js'], ['test/a.test.js', 'test/b.test.js', 'src/x.js']]);
    expect(r.end).toBeUndefined();
    expect(r.calls).toEqual(['repro#1', 'must-fail', 'repro#2', 'must-fail', 'fix#3', 'checks', 'checks-full', 'review', 'verdict', 'diff-size', 'pr']);
    // The failed must-fail's findings reach the second repro round; fix is told which tests to leave alone.
    expect(r.inputs.find((i) => i.step === 'repro' && (i.findings as unknown[]).length > 0)!.findings).toEqual([expect.objectContaining({ message: 'the test passed, but it must fail' })]);
    expect(r.inputs.filter((i) => i.step === 'must-fail').map((i) => i.reproFiles)).toEqual([['test/a.test.js'], ['test/a.test.js', 'test/b.test.js']]);
    expect(r.inputs.find((i) => i.step === 'fix')).toMatchObject({ reproFiles: ['test/a.test.js', 'test/b.test.js'] });
    // checks / checks-full still see the repro files, not the fix's src/x.js.
    expect(r.inputs.find((i) => i.step === 'checks')).toMatchObject({ reproFiles: ['test/a.test.js', 'test/b.test.js'] });
    expect(r.inputs.find((i) => i.step === 'repro' && (i.findings as unknown[]).length === 0)).not.toHaveProperty('reproFiles');
  });

  it('a failed check goes back to fix (not repro) and counts as a round', async () => {
    const r = await run(await bugfix(), { checks: [failing('test still red')] }, [['test/a.test.js'], ['test/a.test.js', 'src/x.js'], ['test/a.test.js', 'src/x.js']]);
    expect(r.calls.slice(0, 7)).toEqual(['repro#1', 'must-fail', 'fix#2', 'checks', 'fix#3', 'checks', 'checks-full']);
    expect(r.end).toBeUndefined();
  });

  it('max_iterations counts rounds of both writing steps for the whole task', async () => {
    const r = await run(await bugfix(), { 'must-fail': [failing('alpha'), failing('beta'), failing('gamma')] }, [], 3);
    // Three failed reproductions with different findings (not stuck): the third round reaches the cap.
    expect(r.calls).toEqual(['repro#1', 'must-fail', 'repro#2', 'must-fail', 'repro#3', 'must-fail']);
    expect(r.end).toMatchObject({ state: 'FAILED', reason: 'max_iterations' });
    const s = await run(await bugfix(), { 'must-fail': [], checks: [failing('alpha'), failing('beta'), failing('gamma')] }, [], 3);
    expect(s.calls).toEqual(['repro#1', 'must-fail', 'fix#2', 'checks', 'fix#3', 'checks']);
    expect(s.end).toMatchObject({ state: 'FAILED', reason: 'max_iterations' });
  });

  it('stuck compares failures that went back to the same step; a repro failure then a fix failure with equal findings is not stuck', async () => {
    const same = await run(await bugfix(), { 'must-fail': [failing('x'), failing('x')] }, []);
    expect(same.end).toMatchObject({ reason: 'stuck' });
    const mixed = await run(await bugfix(), { 'must-fail': [failing('x')], checks: [failing('x')] }, []);
    expect(mixed.end).toBeUndefined();
    expect(mixed.calls.filter((c) => c.startsWith('repro') || c.startsWith('fix'))).toEqual(['repro#1', 'repro#2', 'fix#3', 'fix#4']);
  });
});

// -------------------------------------------------------------------------------------------- orchestrator

describe('bugfix through the orchestrator (B-053, fake gates)', () => {
  const g1 = (input: GateStageInput, n: number, mustFailOk: boolean[]) =>
    input.step === 'must-fail'
      ? [mustFailOk[Math.min(n, mustFailOk.length - 1)] ? gatePass('must-fail') : gateFail('must-fail', 'the test passed, but it must fail')]
      : [gatePass('integrity')];

  it('repro, must-fail, fix, checks, review, PR; the gates get the repro files; states and rounds', async () => {
    let mf = 0;
    h = createHarness({
      provider: fakeScenario('bugfix'),
      gates: { stages: { g1: (input, n) => g1(input, input.step === 'must-fail' ? mf++ : n, [true]) } },
    });
    const task = await h.run({ flow: 'bugfix', description: 'greeting file is missing' });
    expect(task).toMatchObject({ state: 'PR_CREATED', flow: 'bugfix', iteration: 2, plan: null });
    expect(h.states(task.id)).toEqual(['CREATED', 'IMPLEMENTING', 'G1', 'IMPLEMENTING', 'G1', 'G2', 'REVIEWING', 'G3', 'G4', 'PR_CREATED']);
    expect(h.gates.calls.map((c) => `${c.stage}:${c.input.step}`)).toEqual(['g1:must-fail', 'g1:checks', 'g2:checks-full', 'g3:verdict', 'g4:diff-size']);
    expect(h.gates.calls[0]!.input).toMatchObject({ reproFiles: ['test/greeting.test.cjs'], gates: [{ name: 'repro-scope' }, { name: 'must-fail' }] });
    expect(h.gates.calls[1]!.input).toMatchObject({ reproFiles: ['test/greeting.test.cjs'] });
    const prompts = h.audit.list({ taskId: task.id }).filter((e) => e.type === 'agent_prompt' && (e.payload as { phase: string }).phase === 'implement').map((e) => e.payload as { prompt: string; writeScopes?: string[][] });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]!.prompt).toContain('## Reproduce the bug');
    expect(prompts[0]!.writeScopes![0]).toContain('**/test/**');
    expect(prompts[1]!.prompt).toContain('## Fix the bug');
    expect(prompts[1]!.prompt).toContain('test/greeting.test.cjs');
    expect(prompts[1]!.writeScopes).toBeUndefined();
    expect(h.workspace.pullRequests[0]!.body).not.toContain('## Plan');
  });

  it('the first reproduction passes: must-fail sends the task back to repro and the round counter rises', async () => {
    let mf = 0;
    h = createHarness({
      provider: fakeScenario('bugfix-retry'),
      gates: { stages: { g1: (input) => g1(input, input.step === 'must-fail' ? mf++ : 0, [false, true]) } },
    });
    const task = await h.run({ flow: 'bugfix' });
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 3 });
    expect(h.states(task.id)).toEqual(['CREATED', 'IMPLEMENTING', 'G1', 'IMPLEMENTING', 'G1', 'IMPLEMENTING', 'G1', 'G2', 'REVIEWING', 'G3', 'G4', 'PR_CREATED']);
    const implement = h.audit.list({ taskId: task.id }).filter((e) => e.type === 'agent_prompt' && (e.payload as { phase: string }).phase === 'implement').map((e) => (e.payload as { prompt: string }).prompt);
    expect(implement.map((p) => (p.includes('## Reproduce the bug') ? 'repro' : 'fix'))).toEqual(['repro', 'repro', 'fix']);
    expect(implement[1]).toContain('the test passed, but it must fail'); // the failing gate's finding reaches the next repro
  });

  it('a reproduction that never fails ends the task (stuck on repro), never reaching fix, review or a PR', async () => {
    h = createHarness({ provider: fakeScenario('bugfix-retry'), gates: { stages: { g1: [[gateFail('must-fail', 'the test passed, but it must fail')]] } } });
    const task = await h.run({ flow: 'bugfix' });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'stuck', iteration: 2 });
    expect(h.states(task.id)).not.toContain('REVIEWING');
    expect(h.workspace.pullRequests).toHaveLength(0);
  });

  it('max_iterations of the flow counts repro and fix rounds together', async () => {
    let n = 0;
    h = createHarness({
      provider: fakeScenario('bugfix'),
      // must-fail passes; checks fail with a new finding each time.
      gates: { stages: { g1: (input) => (input.step === 'must-fail' ? [gatePass('must-fail')] : [gateFail('repro-passes', `red ${['alpha', 'beta', 'gamma', 'delta'][n++]}`)]) } },
    });
    const task = await h.run({ flow: 'bugfix', maxIterations: 3 });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 3 });
  });
});
