import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FlowsConfigError,
  canTransition,
  fakeScenario,
  findingSetKey,
  gateFail,
  gatePass,
  loadFlowAt,
  loadFlowAtSync,
  parseFlow,
  reviewJson,
  runFlow,
  type FakeTurn,
  type FlowHost,
  type OrchestratorEvent,
} from '../../src/index.js';
import { createHarness, type Harness } from '../helpers.js';

/** B-052: the built-in `quick` and `docs` flows, and flow shapes beyond `standard` (state machine, resume, restore). */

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

/** Harness whose `<aidev home>/flows` holds `flows` (the loader's global source). */
function harness(opts: Parameters<typeof createHarness>[0] = {}, flows: Record<string, string> = {}): Harness {
  h = createHarness(opts);
  process.env.AIDEV_HOME = h.home;
  mkdirSync(join(h.home, 'flows'), { recursive: true });
  for (const [name, text] of Object.entries(flows)) writeFileSync(join(h.home, 'flows', `${name}.yaml`), text);
  return h;
}

/** Gate sessions export a baseline (resumable, D-103). */
function withBaseline(x: Harness): Harness {
  const init = x.gates.init.bind(x.gates);
  x.gates.init = async (input) => ({ ...(await init(input)), exportBaseline: () => '{"v":"start"}' });
  return x;
}

const prompts = (x: Harness, taskId: string, phase: string) =>
  x.audit
    .list({ taskId })
    .filter((e) => e.type === 'agent_prompt' && (e.payload as { phase: string }).phase === phase)
    .map((e) => e.payload as { prompt: string; writeScopes?: string[][] });
const gateSteps = (x: Harness) => x.gates.calls.map((c) => `${c.stage}:${c.input.step}`);
const states = (x: Harness, taskId: string) => x.states(taskId);

const G1_OK = [[gatePass('integrity'), gatePass('lint')]];
const IMPL = (n: number, file = 'src/a.ts'): FakeTurn => ({ files: { [file]: `export const a = ${n};\n` }, finalText: 'done' });

describe('flow quick (B-052)', () => {
  it('goes CREATED → IMPLEMENTING (no PLANNING, no plan turn), G1 only, still reviewed, PR_CREATED', async () => {
    harness({ provider: fakeScenario('pass') });
    const task = await h.run({ flow: 'quick' });
    expect(task).toMatchObject({ state: 'PR_CREATED', flow: 'quick', iteration: 1, plan: null });
    expect(states(h, task.id)).toEqual(['CREATED', 'IMPLEMENTING', 'G1', 'REVIEWING', 'G3', 'G4', 'PR_CREATED']);
    const moves = h.audit.list({ taskId: task.id }).filter((e) => e.type === 'task_state').map((e) => (e.payload as { to: string }).to);
    expect(moves).not.toContain('PLANNING');
    expect(moves).toContain('REVIEWING');
    expect(gateSteps(h)).toEqual(['g1:g1', 'g3:verdict', 'g4:diff-size']);
    expect(h.gates.calls[0]!.input.gates).toBeUndefined(); // [quick, integrity] = the g1 default set
    // No plan anywhere: no plan turn, no plan section in the implement/review prompts or the PR body.
    expect(prompts(h, task.id, 'plan')).toEqual([]);
    const impl = prompts(h, task.id, 'implement')[0]!.prompt;
    expect(impl).not.toContain('## Plan');
    expect(impl).toContain('Implement the task in the working directory.');
    expect(prompts(h, task.id, 'review')[0]!.prompt).not.toContain('## Plan');
    expect(h.workspace.pullRequests[0]!.body).not.toContain('## Plan');
  });

  it('review findings: G1 → VERIFYING_FINDINGS → REVIEWING in the second round', async () => {
    harness({ provider: fakeScenario('fix-then-pass') });
    const task = await h.run({ flow: 'quick' });
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
    expect(states(h, task.id)).toEqual([
      'CREATED', 'IMPLEMENTING', 'G1', 'REVIEWING', 'G3', 'IMPLEMENTING', 'G1', 'VERIFYING_FINDINGS', 'REVIEWING', 'G3', 'G4', 'PR_CREATED',
    ]);
  });

  it('D-91 by flow: the worktree is restored after G1 even when it passes (last gate step before review)', async () => {
    harness({ provider: fakeScenario('pass') });
    const at: string[] = [];
    const restore = h.workspace.restore.bind(h.workspace);
    h.workspace.restore = async (handle, opts) => {
      at.push(h.tasks.get(handle.taskId)!.state);
      return restore(handle, opts);
    };
    await h.run({ flow: 'quick' });
    expect(at).toEqual(['G1', 'G4']); // after G1, then before the PR (still in G4)
  });

  it('resume into REVIEWING is judged by the flow’s gate steps (no G2 needed)', async () => {
    const UNAVAILABLE = 'model: codex: no access to model `x`';
    withBaseline(harness({ provider: { phases: { implement: IMPL(1), review: [{ error: UNAVAILABLE }, { finalText: reviewJson('pass') }] } }, gates: { stages: { g1: G1_OK } } }));
    const task = await h.run({ flow: 'quick' });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'model_unavailable' });
    expect(h.orchestrator.resumeCheck(task.id, 'REVIEWING')).toBeNull();
    await h.orchestrator.resume(task.id, { from: 'REVIEWING' });
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(task.id)).toMatchObject({ state: 'PR_CREATED', iteration: 1 });
  });
});

describe('flow docs (B-052)', () => {
  it('the implement turn gets the step’s allow_write as G0 scope and its prompt; g1 runs integrity + scope + md-links', async () => {
    harness({ provider: { phases: { implement: IMPL(1, 'docs/guide.md'), review: { finalText: reviewJson('pass') } } } });
    const task = await h.run({ flow: 'docs' });
    expect(task).toMatchObject({ state: 'PR_CREATED', flow: 'docs' });
    expect(states(h, task.id)).toEqual(['CREATED', 'IMPLEMENTING', 'G1', 'REVIEWING', 'G3', 'G4', 'PR_CREATED']);
    const impl = prompts(h, task.id, 'implement')[0]!;
    expect(impl.writeScopes).toEqual([['docs/**', '**/README.md', 'CHANGELOG.md']]);
    expect(impl.prompt).toContain('## Step instructions\nThis is a documentation-only task.');
    expect(impl.prompt).not.toContain('## Plan');
    expect(h.gates.calls[0]!.input).toMatchObject({
      step: 'g1',
      gates: ['integrity', { name: 'scope', use: 'builtin/scope', with: { allow_write: ['docs/**', '**/README.md', 'CHANGELOG.md'] } }, { name: 'md-links', use: 'builtin/md-links' }],
    });
  });

  it('a failed scope gate goes back to implement with its findings', async () => {
    const scope = gateFail('scope', [{ file: 'src/a.ts', message: 'src/a.ts is outside the paths this step may write' }]);
    harness({
      provider: { phases: { implement: [IMPL(1), IMPL(2, 'docs/a.md')], review: { finalText: reviewJson('pass') } } },
      gates: { stages: { g1: [[gatePass('integrity'), scope, gatePass('md-links')], [gatePass('integrity'), gatePass('scope'), gatePass('md-links')]] } },
    });
    const task = await h.run({ flow: 'docs' });
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
    expect(prompts(h, task.id, 'implement')[1]!.prompt).toContain('src/a.ts is outside the paths this step may write');
  });
});

describe('flow shapes beyond standard (B-052)', () => {
  const TWIN = `name: twin
description: no plan, no g2, two gate steps of one stage
steps:
  - { id: implement, kind: implement, prompt: "Keep it small." }
  - { id: lint, kind: gate, gates: [lint], on_fail: implement }
  - { id: guard, kind: gate, gates: [integrity], on_fail: implement }
  - { id: review, kind: review, on_fail: implement }
  - { id: verdict, kind: gate, gates: [verdict], on_fail: implement }
  - { id: approve-pr, kind: approval, point: pr }
  - { id: pr, kind: pr }
`;
  const REPLAN = `name: replan
description: a failed g1 goes back to the plan
steps:
  - { id: plan, kind: plan }
  - { id: plan-gate, kind: gate, gates: [plan] }
  - { id: implement, kind: implement }
  - { id: g1, kind: gate, gates: [quick, integrity], on_fail: plan }
  - { id: review, kind: review, on_fail: implement }
  - { id: verdict, kind: gate, gates: [verdict], on_fail: implement }
  - { id: approve-pr, kind: approval, point: pr }
  - { id: pr, kind: pr }
`;

  it('no g2, two g1 steps in a row (G1 → G1), G1 → REVIEWING, G3 → PR_CREATED; restore only after the last one', async () => {
    harness({ provider: fakeScenario('pass') }, { twin: TWIN });
    const at: string[] = [];
    const restore = h.workspace.restore.bind(h.workspace);
    h.workspace.restore = async (handle, opts) => {
      at.push(`${h.tasks.get(handle.taskId)!.state}`);
      return restore(handle, opts);
    };
    const task = await h.run({ flow: 'twin' });
    expect(task.state).toBe('PR_CREATED');
    expect(states(h, task.id)).toEqual(['CREATED', 'IMPLEMENTING', 'G1', 'G1', 'REVIEWING', 'G3', 'PR_CREATED']);
    expect(gateSteps(h)).toEqual(['g1:lint', 'g1:guard', 'g3:verdict']);
    expect(at).toEqual(['G1', 'G3']); // after `guard` only (not after `lint`), then before the PR
    expect(prompts(h, task.id, 'implement')[0]!.prompt).toContain('## Step instructions\nKeep it small.');
  });

  it('a failed g1 step after the first one restores, and the next round starts over', async () => {
    harness({ provider: { phases: { implement: [IMPL(1), IMPL(2)], review: { finalText: reviewJson('pass') } } }, gates: { stages: { g1: [[gatePass('lint')], [gateFail('integrity', 'test deleted')], [gatePass('lint')], [gatePass('integrity')]] } } }, { twin: TWIN });
    const at: string[] = [];
    const restore = h.workspace.restore.bind(h.workspace);
    h.workspace.restore = async (handle, opts) => {
      at.push(h.tasks.get(handle.taskId)!.state);
      return restore(handle, opts);
    };
    const task = await h.run({ flow: 'twin' });
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
    expect(at).toEqual(['G1', 'G1', 'G3']);
  });

  it('on_fail back to the plan: PLANNING again with the findings as feedback; the next implement still gets them', async () => {
    harness(
      { provider: { phases: { plan: [{ finalText: '1. first' }, { finalText: '1. second' }], implement: [IMPL(1), IMPL(2)], review: { finalText: reviewJson('pass') } } }, gates: { stages: { g1: [[gateFail('lint', 'bad style')], [gatePass('lint')]] } } },
      { replan: REPLAN },
    );
    const task = await h.run({ flow: 'replan' });
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 2, plan: '1. second' });
    expect(states(h, task.id)).toEqual(['CREATED', 'PLANNING', 'G_PLAN', 'IMPLEMENTING', 'G1', 'PLANNING', 'G_PLAN', 'IMPLEMENTING', 'G1', 'REVIEWING', 'G3', 'PR_CREATED']);
    const plans = prompts(h, task.id, 'plan');
    expect(plans[0]!.prompt).not.toContain('Reviewer feedback');
    expect(plans[1]!.prompt).toContain('Step "g1" failed after implementing the previous plan');
    expect(plans[1]!.prompt).toContain('bad style');
    expect(prompts(h, task.id, 'implement')[1]!.prompt).toContain('bad style');
  });

  it('previous_results keep both g1 steps of a round (keyed by step id)', async () => {
    // The fake gate runner has no history; the real one is checked in gates.test.ts. Here: each step id reaches it.
    harness({ provider: fakeScenario('pass') }, { twin: TWIN });
    await h.run({ flow: 'twin' });
    expect(h.gates.calls.filter((c) => c.stage === 'g1').map((c) => c.input.step)).toEqual(['lint', 'guard']);
  });

  it('state machine: CREATED only into a first step; active states move freely; terminal states never', () => {
    expect(canTransition('CREATED', 'IMPLEMENTING')).toBe(true);
    expect(canTransition('CREATED', 'G1')).toBe(false);
    expect(canTransition('G1', 'G1')).toBe(true);
    expect(canTransition('G1', 'REVIEWING')).toBe(true);
    expect(canTransition('G1', 'PLANNING')).toBe(true);
    expect(canTransition('G1', 'PR_CREATED')).toBe(true); // review: none (D-121c)
    expect(canTransition('REVIEWING', 'IMPLEMENTING')).toBe(true);
    expect(canTransition('G3', 'CREATED')).toBe(false);
    expect(canTransition('PR_CREATED', 'IMPLEMENTING')).toBe(false);
  });
});

describe('resume reads the flow from the base commit (B-052)', () => {
  const MINE = `name: mine
description: project flow
steps:
  - { id: implement, kind: implement }
  - { id: g1, kind: gate, gates: [quick, integrity], on_fail: implement }
  - { id: review, kind: review, on_fail: implement }
  - { id: verdict, kind: gate, gates: [verdict], on_fail: implement }
  - { id: approve-pr, kind: approval, point: pr }
  - { id: pr, kind: pr }
`;
  // What the agent commits into .aidev/flows during the task: an extra g2 step and a renamed g1 step.
  const HACKED = MINE.replace('- { id: g1,', '- { id: hacked, kind: gate, stage: g2, gates: [full], on_fail: implement }\n  - { id: g1,');

  it('the agent’s commit to .aidev/flows changes neither resumeCheck nor the resumed run', async () => {
    const UNAVAILABLE = 'model: codex: no access to model `x`';
    withBaseline(
      harness({
        provider: {
          phases: {
            implement: [{ files: { 'src/a.ts': 'a\n', '.aidev/flows/mine.yaml': HACKED }, finalText: 'done' }, IMPL(2)],
            review: [{ error: UNAVAILABLE }, { finalText: reviewJson('pass') }],
          },
        },
        gates: { stages: { g1: G1_OK } },
        workspace: { baseFiles: { '.aidev/flows/mine.yaml': MINE } },
      }),
    );
    const task = await h.run({ flow: 'mine' });
    expect(task).toMatchObject({ state: 'FAILED', endReason: 'model_unavailable' });
    expect(gateSteps(h)).toEqual(['g1:g1']);
    // Judged by the base flow (no g2 step); the hacked one would say gates_not_passed.
    expect(h.orchestrator.resumeCheck(task.id, 'REVIEWING')).toBeNull();
    await h.orchestrator.resume(task.id, { from: 'IMPLEMENTING' });
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(task.id)).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
    expect(gateSteps(h)).toEqual(['g1:g1', 'g1:g1', 'g3:verdict']); // never the agent's `hacked` step
    const resumed = h.events.find((e): e is Extract<OrchestratorEvent, { type: 'task_resumed' }> => e.type === 'task_resumed');
    expect(resumed?.to).toBe('IMPLEMENTING');
  });
});

describe('interpreter: plan feedback is consumed (B-052)', () => {
  it('a rejected plan’s feedback reaches the next plan turn only; a later on_fail re-plan gets the findings instead', async () => {
    const flow = parseFlow(
      {
        name: 'fb',
        description: 'x',
        steps: [
          { id: 'plan', kind: 'plan' },
          { id: 'plan-gate', kind: 'gate', gates: ['plan'] },
          { id: 'approve', kind: 'approval', point: 'plan' },
          { id: 'implement', kind: 'implement' },
          { id: 'g1', kind: 'gate', gates: ['quick'], on_fail: 'plan' },
          { id: 'review', kind: 'review', on_fail: 'implement' },
          { id: 'verdict', kind: 'gate', gates: ['verdict'], on_fail: 'implement' },
          { id: 'approve-pr', kind: 'approval', point: 'pr' },
          { id: 'pr', kind: 'pr' },
        ],
      },
      'fb',
    ).flow!;
    const planInputs: { feedback?: string }[] = [];
    let approvals = 0;
    let gates = 0;
    let iteration = 0;
    const diff = { files: ['a'], patch: 'x', linesChanged: 1 };
    const host: FlowHost = {
      iteration: () => iteration,
      findingSetKey,
      end: (end) => {
        throw new Error(`${end.state} ${end.reason}`);
      },
      plan: async (_s, input) => {
        planInputs.push(input);
        return { ok: true, plan: 'p' };
      },
      approval: async () => (approvals++ === 0 ? { ok: false, findings: [], next: 'plan', feedback: 'too vague' } : { ok: true }),
      implement: async () => {
        iteration++;
        return { ok: true, diff, patch: 'x' };
      },
      roundDiff: async () => ({ ok: true, diff, patch: 'x' }),
      gate: async (step) =>
        step.id === 'g1' && gates++ === 0 ? { ok: false, findings: [{ file: 'a.ts', line: 2, severity: 'major', message: 'lint error' }], next: 'on_fail' } : { ok: true },
      review: async () => ({ ok: true, review: { verdict: 'pass', findings: [] } }),
      pr: async () => ({ ok: true }),
    };
    await runFlow(host, { flow, maxIterations: 5 });
    expect(planInputs).toHaveLength(3);
    expect(planInputs[0]).toEqual({});
    expect(planInputs[1]).toEqual({ feedback: 'too vague' });
    expect(planInputs[2]!.feedback).toContain('a.ts:2: lint error');
    expect(planInputs[2]!.feedback).not.toContain('too vague');
  });
});

describe('loadFlowAt / loadFlowAtSync (B-052)', () => {
  const flowText = (description: string) =>
    `name: mine\ndescription: ${description}\nsteps:\n  - { id: implement, kind: implement }\n  - { id: g1, kind: gate, gates: [quick], on_fail: implement }\n  - { id: review, kind: review }\n  - { id: verdict, kind: gate, gates: [verdict] }\n  - { id: approve-pr, kind: approval, point: pr }\n  - { id: pr, kind: pr }\n`;

  it('the project file comes from the reader; without it, global then built-in', async () => {
    harness({}, { mine: flowText('global') });
    const read = (file: string) => (file === 'mine.yaml' ? flowText('project') : null);
    expect((await loadFlowAt('mine', { readProjectFile: read })).description).toBe('project');
    expect(loadFlowAtSync('mine', { readProjectFile: read }).description).toBe('project');
    expect(loadFlowAtSync('mine', { readProjectFile: () => null }).description).toBe('global');
    expect((await loadFlowAt('mine', { readProjectFile: async () => null })).source).toBe('global');
    expect(loadFlowAtSync('quick', { readProjectFile: () => null }).source).toBe('builtin');
    expect(() => loadFlowAtSync('nope', { readProjectFile: () => null })).toThrow(/unknown flow "nope"/);
    expect(() => loadFlowAtSync('mine', { readProjectFile: () => flowText('x').replace('name: mine', 'name: other') })).toThrow(FlowsConfigError);
  });
});
