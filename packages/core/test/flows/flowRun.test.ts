import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeScenario, gateFail, gatePass, type FakeTurn } from '../../src/index.js';
import { createHarness, type Harness } from '../helpers.js';

/** B-051: the TaskRunner runs the task's flow (`tasks.flow`, NULL = standard) through the interpreter. */

/** `standard` with a g1 step that names its own gates, a g2 step that ends the task, and a flow-level cap. */
const STRICT = `name: strict
description: standard, but g1 runs a named list and a failed g2 ends the task
max_iterations: 2
steps:
  - { id: plan, kind: plan }
  - { id: plan-gate, kind: gate, gates: [plan] }
  - { id: approve-plan, kind: approval, point: plan }
  - { id: implement, kind: implement }
  - id: checks
    kind: gate
    gates: [lint, integrity, { name: scope, use: builtin/scope, with: { allow_write: ["src/**"] } }]
    on_fail: implement
  - { id: slow, kind: gate, stage: g2, gates: [full] }
  - { id: review, kind: review, on_fail: implement }
  - { id: verdict, kind: gate, gates: [verdict], on_fail: implement }
  - { id: diff-size, kind: gate, gates: [diff-size], on_fail: implement }
  - { id: approve-pr, kind: approval, point: pr }
  - { id: pr, kind: pr }
`;

const PLAN: FakeTurn = { finalText: '1. do it' };
const impl = (n: number): FakeTurn => ({ files: { 'src/a.ts': `export const a = ${n};\n` }, finalText: 'done' });

let h: Harness;
let savedHome: string | undefined;
beforeEach(() => {
  savedHome = process.env.AIDEV_HOME;
});
afterEach(() => {
  h?.close();
  if (savedHome === undefined) delete process.env.AIDEV_HOME;
  else process.env.AIDEV_HOME = savedHome;
});

/** Harness whose `<aidev home>/flows` holds `strict.yaml` (the loader's global source). */
function harness(opts: Parameters<typeof createHarness>[0] = {}): Harness {
  h = createHarness(opts);
  process.env.AIDEV_HOME = h.home;
  mkdirSync(join(h.home, 'flows'), { recursive: true });
  writeFileSync(join(h.home, 'flows', 'strict.yaml'), STRICT);
  return h;
}

const gateCalls = (x: Harness) => x.gates.calls.map((c) => ({ stage: c.stage, flow: c.input.flow, step: c.input.step, gates: c.input.gates }));

describe('TaskRunner runs the task flow (B-051)', () => {
  it('no flow = standard: every gate runs by stage (no gate list), with the flow name and step id', async () => {
    harness({ provider: fakeScenario('pass') });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'PR_CREATED', flow: null, iteration: 1 });
    expect(gateCalls(h)).toEqual([
      { stage: 'plan', flow: 'standard', step: 'plan-gate', gates: undefined },
      { stage: 'g1', flow: 'standard', step: 'g1', gates: undefined },
      { stage: 'g2', flow: 'standard', step: 'g2', gates: undefined },
      { stage: 'g3', flow: 'standard', step: 'verdict', gates: undefined },
      { stage: 'g4', flow: 'standard', step: 'diff-size', gates: undefined },
    ]);
  });

  it('an unknown flow ends FAILED config_error before any agent turn', async () => {
    harness({ provider: fakeScenario('pass') });
    const task = await h.run({ flow: 'nope' });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'config_error', flow: 'nope' });
    expect(task.endDetail).toMatch(/unknown flow "nope"/);
    expect(h.audit.list({ taskId: task.id }).some((e) => e.type === 'agent_prompt')).toBe(false);
  });

  it('a broken flow file ends FAILED config_error with the field-level issue', async () => {
    harness({ provider: fakeScenario('pass') });
    writeFileSync(join(h.home, 'flows', 'broken.yaml'), 'name: broken\ndescription: x\nsteps:\n  - { id: pr, kind: pr }\n');
    const task = await h.run({ flow: 'broken' });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'config_error' });
    expect(task.endDetail).toMatch(/implement step/);
  });

  it('a custom flow: the step’s own gate list reaches the GateRunner; same states as standard', async () => {
    harness({ provider: fakeScenario('pass') });
    const task = await h.run({ flow: 'strict' });
    expect(task).toMatchObject({ state: 'PR_CREATED', flow: 'strict' });
    expect(gateCalls(h).slice(1, 3)).toEqual([
      { stage: 'g1', flow: 'strict', step: 'checks', gates: ['lint', 'integrity', { name: 'scope', use: 'builtin/scope', with: { allow_write: ['src/**'] } }] },
      { stage: 'g2', flow: 'strict', step: 'slow', gates: undefined }, // [full] at g2 = the stage default
    ]);
    expect(h.states(task.id)).toEqual(['CREATED', 'PLANNING', 'G_PLAN', 'IMPLEMENTING', 'G1', 'G2', 'REVIEWING', 'G3', 'G4', 'PR_CREATED']);
  });

  it('on_fail: fail (default) ends the task FAILED step_failed; the worktree is still restored after g2 (D-91)', async () => {
    harness({ provider: fakeScenario('pass'), gates: { stages: { g2: [[gateFail('e2e', 'boom')]] } } });
    const task = await h.run({ flow: 'strict' });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'step_failed', iteration: 1 });
    expect(task.endDetail).toBe('step "slow" failed: boom');
    expect(h.states(task.id).slice(-2)).toEqual(['G2', 'FAILED']);
  });

  it('the flow’s max_iterations applies when the task sets none, and the task’s wins', async () => {
    const g1 = (_: unknown, n: number) => [gatePass('integrity'), gateFail('lint', `problem ${'abcdefgh'[n]}`)];
    harness({ provider: { phases: { plan: PLAN, implement: [impl(1), impl(2), impl(3)] } }, gates: { stages: { g1 }, loop: { maxIterations: 7 } } });
    const byFlow = await h.run({ flow: 'strict' });
    expect(byFlow).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 2, endDetail: 'max_iterations=2 reached' });
    h.close();
    harness({ provider: { phases: { plan: PLAN, implement: [impl(1), impl(2), impl(3)] } }, gates: { stages: { g1 } } });
    const byTask = await h.run({ flow: 'strict', maxIterations: 3 });
    expect(byTask).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 3 });
  });

  it('a fork keeps the flow of its source', async () => {
    harness({ provider: fakeScenario('pass') });
    const src = await h.run({ flow: 'strict' });
    const fork = h.orchestrator.forkTask(src.id);
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(fork.id)).toMatchObject({ flow: 'strict', forkedFrom: src.id });
  });
});
