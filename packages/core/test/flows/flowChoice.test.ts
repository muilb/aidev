import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeScenario, gatePass, type Skill } from '../../src/index.js';
import { createHarness, type Harness } from '../helpers.js';

/** B-054: the flow override (`tasks.flow_def`), the Decider's flow choice (`chooseFlow`) and a resume that reuses it. */

// The state machine still only has the `standard` shape (B-052): g1 → g2 → review → g3 → g4 → pr.
const STRICT = `name: strict
description: standard with a named g1 list
steps:
  - { id: plan, kind: plan }
  - { id: plan-gate, kind: gate, gates: [plan] }
  - { id: implement, kind: implement }
  - { id: checks, kind: gate, gates: [lint, integrity], on_fail: implement }
  - { id: slow, kind: gate, stage: g2, gates: [full], on_fail: implement }
  - { id: review, kind: review, on_fail: implement }
  - { id: verdict, kind: gate, gates: [verdict], on_fail: implement }
  - { id: diff-size, kind: gate, gates: [diff-size], on_fail: implement }
  - { id: approve-pr, kind: approval, point: pr }
  - { id: pr, kind: pr }
`;

const INLINE = {
  name: 'inline',
  description: 'one-off',
  steps: [
    { id: 'plan', kind: 'plan' },
    { id: 'plan-gate', kind: 'gate', gates: ['plan'] },
    { id: 'implement', kind: 'implement' },
    { id: 'checks', kind: 'gate', gates: ['lint'], on_fail: 'implement' },
    { id: 'slow', kind: 'gate', stage: 'g2', gates: ['full'], on_fail: 'implement' },
    { id: 'review', kind: 'review', on_fail: 'implement' },
    { id: 'verdict', kind: 'gate', gates: ['verdict'], on_fail: 'implement' },
    { id: 'diff-size', kind: 'gate', gates: ['diff-size'], on_fail: 'implement' },
    { id: 'approve-pr', kind: 'approval', point: 'pr' },
    { id: 'pr', kind: 'pr' },
  ],
};

const skill = (defaultFlow?: string): Skill => ({ name: 's', description: 'd', implementPrompt: '', reviewCriteria: '', extraGates: [], ...(defaultFlow ? { defaultFlow } : {}) });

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

function harness(opts: Parameters<typeof createHarness>[0] = {}): Harness {
  h = createHarness(opts);
  process.env.AIDEV_HOME = h.home;
  mkdirSync(join(h.home, 'flows'), { recursive: true });
  writeFileSync(join(h.home, 'flows', 'strict.yaml'), STRICT);
  return h;
}

const gateCalls = (x: Harness) => x.gates.calls.map((c) => ({ stage: c.stage, flow: c.input.flow, step: c.input.step, gates: c.input.gates }));
const selected = (taskId: string) => h.audit.list({ taskId }).filter((e) => e.type === 'flow_selected');

describe('flow_def (B-054)', () => {
  it('runs instead of the name; its gate list reaches the GateRunner; the Decider is not asked', async () => {
    harness({ provider: fakeScenario('pass') });
    const task = await h.run({ flow: 'strict', flowDef: JSON.stringify(INLINE) });
    expect(task).toMatchObject({ state: 'PR_CREATED', flow: 'strict' });
    const calls = gateCalls(h);
    expect(calls.every((c) => c.flow === 'inline')).toBe(true);
    expect(calls.find((c) => c.step === 'checks')).toMatchObject({ stage: 'g1', gates: ['lint'] });
    expect(h.decider.flowCalls).toHaveLength(0);
  });

  it('is validated again when the task runs: an invalid or corrupt one ends FAILED config_error', async () => {
    harness({ provider: fakeScenario('pass') });
    const bad = await h.run({ flowDef: JSON.stringify({ ...INLINE, steps: [{ id: 'pr', kind: 'pr' }] }) });
    expect(bad).toMatchObject({ state: 'FAILED', endReason: 'config_error' });
    const junk = await h.run({ flowDef: '{nope' });
    expect(junk).toMatchObject({ state: 'FAILED', endReason: 'config_error' });
    expect(junk.endDetail).toMatch(/not valid JSON/);
    // `review: none` needs the Settings switch (D-121c), read when the task runs.
    const noReview = JSON.stringify({ ...INLINE, review: 'none', steps: INLINE.steps.filter((s) => s.kind !== 'review') });
    expect((await h.run({ flowDef: noReview })).endReason).toBe('config_error');
  });

  it('a fork copies flow and flow_def', async () => {
    harness({ provider: fakeScenario('pass') });
    const src = await h.run({ flowDef: JSON.stringify(INLINE) });
    const fork = h.orchestrator.forkTask(src.id, { at: 'base' });
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(fork.id)).toMatchObject({ forkedFrom: src.id, flowDef: JSON.stringify(INLINE) });
  });
});

describe('Decider chooseFlow (B-054)', () => {
  it('no flow and no skill default: the Decider is asked, standard runs, nothing is stored or audited', async () => {
    harness({ provider: fakeScenario('pass') });
    const task = await h.run();
    expect(task).toMatchObject({ state: 'PR_CREATED', flow: null });
    expect(h.decider.flowCalls).toHaveLength(1);
    expect(h.decider.flowCalls[0]!.options.map((o) => o.name)).toEqual(expect.arrayContaining(['standard', 'strict']));
    expect(selected(task.id)).toHaveLength(0);
  });

  it('the skill defaultFlow is the fallback answer: stored in tasks.flow and audited as flow_selected', async () => {
    harness({ provider: fakeScenario('pass'), skills: [skill('strict')] });
    const task = await h.run({ skill: 's' });
    expect(task).toMatchObject({ state: 'PR_CREATED', flow: 'strict' });
    expect(h.decider.flowCalls[0]!.defaultFlow).toBe('strict');
    expect(gateCalls(h).find((c) => c.step === 'checks')).toMatchObject({ flow: 'strict' });
    expect(selected(task.id)).toHaveLength(1);
    expect(selected(task.id)[0]!.payload).toMatchObject({ flow: 'strict', choice: { flow: 'strict', source: 'fallback' } });
  });

  it('a task that names its flow keeps it: the skill default and the Decider are ignored', async () => {
    harness({ provider: fakeScenario('pass'), skills: [skill('strict')] });
    const task = await h.run({ skill: 's', flow: 'standard' });
    expect(task).toMatchObject({ state: 'PR_CREATED', flow: 'standard' });
    expect(h.decider.flowCalls).toHaveLength(0);
  });

  it('a skill defaultFlow that does not exist is only found when the task runs: FAILED config_error', async () => {
    harness({ provider: fakeScenario('pass'), skills: [skill('ghost')] });
    const task = await h.run({ skill: 's' });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'config_error' });
    expect(task.endDetail).toMatch(/unknown flow "ghost"/);
  });

  it('a Decider failure falls back to the skill default and is audited as decider_error', async () => {
    harness({
      provider: fakeScenario('pass'),
      skills: [skill('strict')],
      decider: {
        chooseFlow: () => {
          throw new Error('jev down');
        },
      },
    });
    const task = await h.run({ skill: 's' });
    expect(task).toMatchObject({ state: 'PR_CREATED', flow: 'strict' });
    expect(h.audit.list({ taskId: task.id }).find((e) => e.type === 'decider_error')?.payload).toMatchObject({ call: 'chooseFlow', error: 'jev down' });
  });

  it('a resume reuses the stored flow and does not ask the Decider again', async () => {
    const pass = JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] });
    harness({
      provider: { phases: { plan: { finalText: '1. do it' }, implement: { files: { 'src/a.ts': 'export const a = 1;\n' }, finalText: 'done' } } },
      reviewer: { phases: { review: [{ error: 'model: codex: no access' }, { finalText: pass }] } },
      skills: [skill('strict')],
      gates: { stages: { g1: [[gatePass('integrity'), gatePass('lint')]] } },
    });
    const init = h.gates.init.bind(h.gates);
    h.gates.init = async (input) => ({ ...(await init(input)), exportBaseline: () => '{"v":"start"}' });
    const failed = await h.run({ skill: 's' });
    expect(failed).toMatchObject({ state: 'FAILED', endReason: 'model_unavailable', flow: 'strict' });
    expect(h.decider.flowCalls).toHaveLength(1);
    const before = h.gates.calls.length;
    await h.orchestrator.resume(failed.id, { from: 'REVIEWING' });
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(failed.id)).toMatchObject({ state: 'PR_CREATED', flow: 'strict' });
    expect(h.decider.flowCalls).toHaveLength(1);
    expect(h.gates.calls.slice(before).length).toBeGreaterThan(0);
    expect(h.gates.calls.slice(before).every((c) => c.input.flow === 'strict')).toBe(true);
  });
});
