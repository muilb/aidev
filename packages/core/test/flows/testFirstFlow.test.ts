/**
 * B-108 (D-179): which model runs each step of a custom flow. The flow under test is the documented example
 * `docs/examples/test-first-flow` (every step kind, four named agents), run from its first step to its PR.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { STEP_KINDS, fakeScenario, gateEnvError, gateFail, gatePass, resumeWriteStep, flowAgentIssues, flowAgentNames, loadFlow, loadRoster, parseAgentsYaml, parseFlowYaml, reviewJson, withSessionAgents, type AgentConfig, type FakeTurn, type FlowDefinition, type ResolvedAgent } from '../../src/index.js';
import { createHarness, type Harness } from '../helpers.js';

const EXAMPLE = fileURLToPath(new URL('../../../../docs/examples/test-first-flow/', import.meta.url));
const FLOW_YAML = readFileSync(join(EXAMPLE, 'flows', 'test-first.yaml'), 'utf8');
const AGENTS_YAML = readFileSync(join(EXAMPLE, 'agents.yaml'), 'utf8');
const flow = (): FlowDefinition => parseFlowYaml(FLOW_YAML, 'test-first.yaml').flow!;

/** What Settings would give: the session's two agents, with a model each. */
const SETTINGS: Record<string, AgentConfig> = {
  implementer: { provider: 'claude', access: 'write', model: 'm-settings-impl' },
  reviewer: { provider: 'claude', access: 'read', model: 'm-settings-rev' },
};

let h: Harness | undefined;
let savedHome: string | undefined;
beforeEach(() => {
  savedHome = process.env.AIDEV_HOME;
});
afterEach(() => {
  h?.close();
  h = undefined;
  if (savedHome === undefined) delete process.env.AIDEV_HOME;
  else process.env.AIDEV_HOME = savedHome;
});

/** Harness with the example's agents.yaml as the roster's global file and `SETTINGS` as the Settings defaults. */
function harness(opts: Parameters<typeof createHarness>[0] = {}, agentsYaml: string | null = AGENTS_YAML, deps: NonNullable<Parameters<typeof createHarness>[0]>['deps'] = { agentDefaults: () => SETTINGS }): Harness {
  h = createHarness({ provider: fakeScenario('bugfix'), ...opts, deps });
  process.env.AIDEV_HOME = h.home;
  if (agentsYaml !== null) writeFileSync(join(h.home, 'agents.yaml'), agentsYaml);
  return h;
}

interface Turn {
  phase: string;
  agent?: string;
  model?: string;
  role: string;
}
const prompts = (x: Harness, taskId: string): Turn[] =>
  x.audit.list({ taskId }).filter((e) => e.type === 'agent_prompt').map((e) => e.payload as Turn).map((p) => ({ phase: p.phase, role: p.role, ...(p.agent ? { agent: p.agent } : {}), ...(p.model ? { model: p.model } : {}) }));

/** Runs `at` once when the task first waits for `kind`; resolves with what it returned. */
function atApproval<T>(x: Harness, kind: 'plan' | 'pr', at: (taskId: string) => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    let seen = false;
    x.orchestrator.subscribe((e) => {
      if (e.type !== 'awaiting_approval' || e.kind !== kind || seen) return;
      seen = true;
      setTimeout(() => at(e.taskId).then(resolve, reject), 1);
    });
  });
}

describe('the example flow `test-first` (B-108)', () => {
  it('is valid, uses every step kind, and names agents the example roster has', async () => {
    const parsed = parseFlowYaml(FLOW_YAML, 'test-first.yaml');
    expect(parsed.issues).toEqual([]);
    expect(new Set(parsed.flow!.steps.map((s) => s.kind))).toEqual(new Set(STEP_KINDS));
    expect(flowAgentNames(parsed.flow!)).toEqual(['planner', 'tester', 'builder', 'reviewer', 'security']);
    const agents = parseAgentsYaml(AGENTS_YAML, 'agents.yaml');
    expect(agents.issues).toEqual([]);
    const x = harness();
    const roster = await loadRoster({ defaults: SETTINGS });
    expect(flowAgentIssues(parsed.flow!, roster, 'test-first')).toEqual([]);
    expect(x.home).toBeTruthy();
  });

  it('runs to its PR; every turn runs the model of its step, and the model is recorded with the prompt', async () => {
    const x = harness();
    const task = await x.run({ flowDef: JSON.stringify(flow()), description: 'greeting missing' });
    expect(task).toMatchObject({ state: 'PR_CREATED', iteration: 3 });
    expect(prompts(x, task.id)).toEqual([
      // plan: the read-only planner, its own model
      { phase: 'plan', role: 'implementer', agent: 'planner', model: 'claude-opus-5-5' },
      // repro: the tester, its own model
      { phase: 'implement', role: 'implementer', agent: 'tester', model: 'claude-haiku-5-5' },
      // fix: the builder names no model, so the session's implementer chain applies: here Settings
      { phase: 'implement', role: 'implementer', agent: 'builder', model: 'm-settings-impl' },
      // implement without an agent: the session's implementer; the Settings model is recorded too
      { phase: 'implement', role: 'implementer', model: 'm-settings-impl' },
      // review: `reviewer` = the session's reviewer (Settings here), `security` its own model
      { phase: 'review', role: 'reviewer', agent: 'reviewer', model: 'm-settings-rev' },
      { phase: 'review', role: 'reviewer', agent: 'security', model: 'claude-opus-5-5' },
    ]);
    // what the provider was given is what was recorded
    expect(x.implementer.calls.map((c) => c.model)).toEqual(['claude-opus-5-5', 'claude-haiku-5-5', 'm-settings-impl', 'm-settings-impl', 'm-settings-rev', 'claude-opus-5-5']);
    // each agent has its own conversation: nobody continues another one's
    expect(x.implementer.calls.map((c) => c.sessionId)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
    // the planner is read-only, the tester may write tests only, the docs step only docs
    const scopes = x.audit.list({ taskId: task.id }).filter((e) => e.type === 'agent_prompt').map((e) => (e.payload as { writeScopes?: string[][] }).writeScopes);
    expect(scopes[1]).toEqual(expect.arrayContaining([expect.arrayContaining(['**/*.test.*'])]));
    expect(scopes[3]).toEqual(expect.arrayContaining([['README.md', 'docs/**']]));
    // who did the last plan/writing turn (the docs step: the session's implementer) and every named agent's conversation are stored
    expect(x.tasks.getAgentSessions(task.id)).toEqual({ last: null, sessions: { planner: expect.any(String), tester: expect.any(String), builder: expect.any(String) } });
  });

  it('the session’s own choice beats Settings on every step that follows the session (builder, docs, `reviewer`), not on agents with their own model', async () => {
    const x = harness();
    const task = await x.run({ flowDef: JSON.stringify(flow()), description: 'greeting missing', implementerModel: 'm-task-impl', reviewerModel: 'm-task-rev' });
    expect(task.state).toBe('PR_CREATED');
    expect(prompts(x, task.id).map((p) => `${p.agent ?? '-'}:${p.model}`)).toEqual(['planner:claude-opus-5-5', 'tester:claude-haiku-5-5', 'builder:m-task-impl', '-:m-task-impl', 'reviewer:m-task-rev', 'security:claude-opus-5-5']);
  });

  it('a question goes to the agent that did the last plan/writing turn: its conversation, its model', async () => {
    const x = harness();
    // at the plan approval: the planner answers, continuing its own conversation
    const asked = atApproval(x, 'plan', async (id) => {
      const r = await x.orchestrator.ask(id, 'Why test first?');
      const call = x.implementer.calls.at(-1)!;
      const planCall = x.implementer.calls.find((c) => c.phase === 'plan')!;
      x.orchestrator.approvePlan(id);
      return { r, call, planSession: x.tasks.getAgentSessions(id).sessions.planner, planCall };
    });
    // at the PR approval: the last writing turn was the docs step, which the session's implementer ran
    const askedPr = atApproval(x, 'pr', async (id) => {
      await x.orchestrator.ask(id, 'What changed in the docs?');
      const call = x.implementer.calls.at(-1)!;
      const docsSession = x.tasks.get(id)!.implementerSessionId;
      x.orchestrator.approvePR(id);
      return { call, docsSession };
    });
    const task = await x.run({ flowDef: JSON.stringify(flow()), description: 'greeting missing', approvePlan: true, approvePR: true });
    const a = await asked;
    expect(a.call).toMatchObject({ phase: 'ask', model: 'claude-opus-5-5', sessionId: a.planSession });
    expect(a.planSession).toBeTruthy();
    const b = await askedPr;
    expect(b.call).toMatchObject({ phase: 'ask', model: 'm-settings-impl' });
    expect(b.call.sessionId).toBeTruthy();
    expect(task.state).toBe('PR_CREATED');
    const asks = prompts(x, task.id).filter((p) => p.phase === 'ask');
    expect(asks).toEqual([
      { phase: 'ask', role: 'implementer', agent: 'planner', model: 'claude-opus-5-5' },
      { phase: 'ask', role: 'implementer', model: 'm-settings-impl' },
    ]);
    const answers = x.audit.list({ taskId: task.id }).filter((e) => e.type === 'agent_answer').map((e) => (e.payload as { agent?: string }).agent);
    expect(answers).toEqual(['planner', undefined]);
  });
});

describe('who answers when a named agent wrote the code (B-108)', () => {
  const PASS: FakeTurn = { finalText: reviewJson('pass') };
  const WRITE: FakeTurn = { files: { 'src/hello.txt': 'hello\n' }, finalText: 'done' };
  const AGENTS = 'agents:\n  fast: { provider: claude, access: write, model: m-agent }\n';
  const quickWithFast = async (): Promise<FlowDefinition> => {
    const q = await loadFlow('quick');
    return { name: q.name, description: q.description, steps: q.steps.map((s) => (s.kind === 'implement' ? { ...s, agent: 'fast' } : s)) } as FlowDefinition;
  };

  it('at the PR approval the agent of the implement step answers (before B-108: a new conversation of the default implementer, on the session’s model)', async () => {
    const x = harness({ provider: { phases: { implement: WRITE, review: PASS } } }, AGENTS);
    const asked = atApproval(x, 'pr', async (id) => {
      await x.orchestrator.ask(id, 'What did you change?');
      const call = x.implementer.calls.at(-1)!;
      x.orchestrator.approvePR(id);
      return { call, session: x.tasks.getAgentSessions(id) };
    });
    const task = await x.run({ flowDef: JSON.stringify(await quickWithFast()), approvePR: true, implementerModel: 'm-task' });
    const a = await asked;
    expect(task.state).toBe('PR_CREATED');
    const implement = x.implementer.calls.find((c) => c.phase === 'implement')!;
    expect(implement.model).toBe('m-agent');
    expect(a.session.last).toBe('fast');
    expect(a.call).toMatchObject({ phase: 'ask', model: 'm-agent', sessionId: a.session.sessions.fast });
    // read-only as every question
    expect(a.call).toMatchObject({ writeScopes: [[]], bash: false });
  });

  it('after the session ended too: the stored agent and its stored conversation; an agent that left the roster → the default implementer', async () => {
    const x = harness({ provider: { phases: { implement: WRITE, review: PASS } } }, AGENTS);
    const stopped = atApproval(x, 'pr', async (id) => {
      x.orchestrator.stop(id);
    });
    const task = await x.run({ flowDef: JSON.stringify(await quickWithFast()), approvePR: true });
    await stopped;
    expect(task.state).toBe('STOPPED');
    const stored = x.tasks.getAgentSessions(task.id);
    expect(stored.last).toBe('fast');
    await x.orchestrator.ask(task.id, 'Why did it stop?');
    expect(x.implementer.calls.at(-1)).toMatchObject({ phase: 'ask', model: 'm-agent', sessionId: stored.sessions.fast });
    expect(prompts(x, task.id).at(-1)).toEqual({ phase: 'ask', role: 'implementer', agent: 'fast', model: 'm-agent' });
    // the roster file no longer has the agent: the session's own implementer answers (Settings model)
    writeFileSync(join(x.home, 'agents.yaml'), 'agents: {}\n');
    await x.orchestrator.ask(task.id, 'And now?');
    expect(prompts(x, task.id).at(-1)).toEqual({ phase: 'ask', role: 'implementer', model: 'm-settings-impl' });
    expect(x.tasks.get(task.id)!.state).toBe('STOPPED');
  });
});

describe('`implementer` / `reviewer` named in a flow stand for the session’s own agents (B-108)', () => {
  const roster = (extra: ResolvedAgent[] = []): ResolvedAgent[] => [
    { name: 'implementer', provider: 'claude', access: 'write', model: 'm-settings-impl', effort: 'high', source: 'default' },
    { name: 'reviewer', provider: 'codex', access: 'read', model: 'gpt-settings', source: 'default' },
    { name: 'builder', provider: 'claude', access: 'write', source: 'default' },
    ...extra,
  ];
  const pick = (r: ResolvedAgent[], name: string) => {
    const { source: _s, access: _a, name: _n, ...rest } = r.find((a) => a.name === name)!;
    return rest;
  };

  it('nothing chosen: the Settings values stay', () => {
    const r = withSessionAgents(roster(), {});
    expect(pick(r, 'implementer')).toEqual({ provider: 'claude', model: 'm-settings-impl', effort: 'high' });
    expect(pick(r, 'reviewer')).toEqual({ provider: 'codex', model: 'gpt-settings' });
  });
  it('the session’s model and effort win; a field it leaves unset keeps the Settings value', () => {
    const r = withSessionAgents(roster(), { implementer: { model: 'm-task' }, reviewer: { effort: 'low' } });
    expect(pick(r, 'implementer')).toEqual({ provider: 'claude', model: 'm-task', effort: 'high' });
    expect(pick(r, 'reviewer')).toEqual({ provider: 'codex', model: 'gpt-settings', effort: 'low' });
  });
  it('another provider for the session’s reviewer: the Settings model does not follow it (never across vendors)', () => {
    const r = withSessionAgents(roster(), { reviewer: { provider: 'claude' } });
    expect(pick(r, 'reviewer')).toEqual({ provider: 'claude' });
    expect(pick(withSessionAgents(roster(), { reviewer: { provider: 'claude', model: 'claude-opus-5-5' } }), 'reviewer')).toEqual({ provider: 'claude', model: 'claude-opus-5-5' });
    // an unknown provider id is ignored
    expect(pick(withSessionAgents(roster(), { reviewer: { provider: 'nope' } }), 'reviewer')).toEqual({ provider: 'codex', model: 'gpt-settings' });
  });
  it('only the two Settings entries: a roster file that redefines `reviewer`, and every other agent, are left alone', () => {
    const file: ResolvedAgent = { name: 'reviewer', provider: 'claude', access: 'read', model: 'm-file', source: 'project' };
    const r = withSessionAgents([...roster().filter((a) => a.name !== 'reviewer'), file], { reviewer: { model: 'm-task' }, implementer: { model: 'm-task' } });
    expect(r.find((a) => a.name === 'reviewer')).toEqual(file);
    expect(pick(r, 'builder')).toEqual({ provider: 'claude' });
  });

  it('in a run: `agent: reviewer` on the review step uses the session’s reviewer model, not the Settings one', async () => {
    const PASS: FakeTurn = { finalText: reviewJson('pass') };
    const WRITE: FakeTurn = { files: { 'src/hello.txt': 'hello\n' }, finalText: 'done' };
    const x = harness({ provider: { phases: { implement: WRITE, review: PASS } } }, null);
    const q = await loadFlow('quick');
    const named = { name: q.name, description: q.description, steps: q.steps.map((s) => (s.kind === 'implement' ? { ...s, agent: 'implementer' } : s.kind === 'review' ? { ...s, agent: 'reviewer' } : s)) } as FlowDefinition;
    const a = await x.run({ flowDef: JSON.stringify(named), implementerModel: 'm-task-impl', reviewerModel: 'm-task-rev' });
    expect(a.state).toBe('PR_CREATED');
    expect(prompts(x, a.id).map((p) => `${p.agent}:${p.model}`)).toEqual(['implementer:m-task-impl', 'reviewer:m-task-rev']);
    const b = await x.run({ flowDef: JSON.stringify(named) });
    expect(prompts(x, b.id).map((p) => `${p.agent}:${p.model}`)).toEqual(['implementer:m-settings-impl', 'reviewer:m-settings-rev']);
  });
});

describe('the Settings model of a turn is passed and recorded (B-108)', () => {
  it('standard flow: plan and implement on the Settings implementer model, the review on the reviewer’s; a session model wins', async () => {
    const x = harness({ provider: fakeScenario('pass') }, null);
    const a = await x.run();
    expect(a.state).toBe('PR_CREATED');
    expect(prompts(x, a.id)).toEqual([
      { phase: 'plan', role: 'implementer', model: 'm-settings-impl' },
      { phase: 'implement', role: 'implementer', model: 'm-settings-impl' },
      { phase: 'review', role: 'reviewer', model: 'm-settings-rev' },
    ]);
    const b = await x.run({ implementerModel: 'm-task' });
    expect(prompts(x, b.id).map((p) => p.model)).toEqual(['m-task', 'm-task', 'm-settings-rev']);
  });
  it('a session that picks another reviewer provider than Settings names gets no Settings model (never across vendors)', async () => {
    const x = harness({ provider: fakeScenario('pass') }, null);
    const a = await x.run({ reviewerProvider: 'codex' });
    expect(prompts(x, a.id).map((p) => p.model)).toEqual(['m-settings-impl', 'm-settings-impl', undefined]);
  });
  it('without Settings defaults nothing is added (the provider keeps its own default)', async () => {
    const x = harness({ provider: fakeScenario('pass') }, null, {});
    const a = await x.run();
    expect(prompts(x, a.id).map((p) => p.model)).toEqual([undefined, undefined, undefined]);
  });
});

describe('the coordinator has its own Settings model (B-108)', () => {
  const coordinatorPrompts = (x: Harness, id: string) => prompts(x, id).filter((p) => p.phase === 'coordinate');
  async function until(cond: () => boolean, ms = 5_000): Promise<void> {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  const run = async (deps: NonNullable<Parameters<typeof createHarness>[0]>['deps'], extra: { implementerModel?: string } = {}) => {
    const x = harness({ provider: fakeScenario('pass'), config: { maxParallel: 3, maxPerProject: 3, coordinatorDebounceMs: 0, coordinatorMaxTurns: 1 } }, null, deps);
    const c = x.orchestrator.createTask({ projectId: x.project.id, description: 'an epic', kind: 'coordinator', ...extra });
    await until(() => coordinatorPrompts(x, c.id).length > 0);
    x.orchestrator.stop(c.id);
    await x.orchestrator.whenIdle();
    return coordinatorPrompts(x, c.id)[0]!.model;
  };
  it('its own default wins over the implementer default; the epic’s own model wins over both; none → the implementer’s', async () => {
    expect(await run({ agentDefaults: () => SETTINGS, coordinatorDefault: () => ({ model: 'm-coordinator' }) })).toBe('m-coordinator');
    h!.close();
    expect(await run({ agentDefaults: () => SETTINGS, coordinatorDefault: () => ({ model: 'm-coordinator' }) }, { implementerModel: 'm-epic' })).toBe('m-epic');
    h!.close();
    expect(await run({ agentDefaults: () => SETTINGS, coordinatorDefault: () => ({}) })).toBe('m-settings-impl');
    h!.close();
    expect(await run({ agentDefaults: () => SETTINGS })).toBe('m-settings-impl');
  });
  it('an ordinary session never takes the coordinator’s model', async () => {
    const x = harness({ provider: fakeScenario('pass') }, null, { agentDefaults: () => SETTINGS, coordinatorDefault: () => ({ model: 'm-coordinator' }) });
    const a = await x.run();
    expect(prompts(x, a.id).map((p) => p.model)).toEqual(['m-settings-impl', 'm-settings-impl', 'm-settings-rev']);
  });
});

describe('B-116 (D-187): resume from implement in a flow with several writing steps', () => {
  const steps = flow().steps;
  const ev = (type: string, payload: object) => ({ type, payload });
  const gates = (stage: string, results: { gate: string; status: string }[], step?: string) => ev('gate_results', { stage, results, ...(step ? { step } : {}) });
  const ok = (gate: string) => ({ gate, status: 'pass' });
  const bad = (gate: string) => ({ gate, status: 'fail' });

  it('resumeWriteStep: the step the earlier run would have entered next', () => {
    // a failed gate step: its on_fail step
    expect(resumeWriteStep(steps, [gates('g1', [ok('lint'), bad('integrity')], 'checks')])).toBe('build');
    expect(resumeWriteStep(steps, [gates('g1', [ok('test-scope'), bad('must-fail')], 'must-fail')])).toBe('test');
    expect(resumeWriteStep(steps, [gates('g3', [bad('verdict')], 'verdict')])).toBe('build');
    // a passed gate step: the first writing step after it; none after the last one
    expect(resumeWriteStep(steps, [gates('g1', [ok('test-scope'), ok('must-fail')], 'must-fail')])).toBe('build');
    expect(resumeWriteStep(steps, [gates('g1', [ok('test-passes')], 'test-passes')])).toBe('docs');
    expect(resumeWriteStep(steps, [gates('g2', [ok('unit')], 'checks-full')])).toBeUndefined();
    // env_error: the gate runs again after the writing step before it
    expect(resumeWriteStep(steps, [gates('g1', [{ gate: 'lint', status: 'env_error' }], 'checks')])).toBe('docs');
    // a writing turn that never reached a gate, a broken step guard: that step again
    expect(resumeWriteStep(steps, [gates('g1', [bad('integrity')], 'checks'), ev('agent_prompt', { phase: 'implement', step: 'build' })])).toBe('build');
    expect(resumeWriteStep(steps, [ev('agent_prompt', { phase: 'implement', step: 'test' }), ev('agent_prompt', { phase: 'ask' })])).toBe('test');
    expect(resumeWriteStep(steps, [ev('step_guard_failed', { step: 'docs' })])).toBe('docs');
    // the plan gate and a review turn decide nothing; nothing recorded = no answer
    expect(resumeWriteStep(steps, [gates('g1', [bad('integrity')], 'checks'), gates('plan', [ok('plan')], 'plan-gate'), ev('agent_prompt', { phase: 'review', step: 'review' })])).toBe('build');
    expect(resumeWriteStep(steps, [])).toBeUndefined();
  });

  it('resumeWriteStep: a run recorded without its step is matched by stage and gate names', () => {
    // `checks` is the only g1 step that runs `integrity` and has no named gates of its own
    expect(resumeWriteStep(steps, [gates('g1', [ok('lint'), ok('typecheck'), bad('integrity')])])).toBe('build');
    expect(resumeWriteStep(steps, [gates('g1', [ok('test-scope'), bad('must-fail')])])).toBe('test');
    expect(resumeWriteStep(steps, [gates('g1', [bad('test-passes')])])).toBe('build');
    expect(resumeWriteStep(steps, [gates('g2', [bad('unit')])])).toBe('build');
    expect(resumeWriteStep(steps, [gates('g4', [bad('diff-size')])])).toBe('build');
    // a writing turn recorded before turns carried their step: no answer (the last writing step, as before)
    expect(resumeWriteStep(steps, [ev('agent_prompt', { phase: 'implement' })])).toBeUndefined();
    // two gate steps that fit and disagree: no answer
    const twice = [...steps.slice(0, -1), { id: 'checks-2', kind: 'gate' as const, stage: 'g1' as const, gates: ['quick', 'integrity'], on_fail: 'docs' }, steps.at(-1)!];
    expect(resumeWriteStep(twice, [gates('g1', [bad('integrity')])])).toBeUndefined();
    expect(resumeWriteStep(twice, [gates('g1', [bad('integrity')], 'checks-2')])).toBe('docs');
  });

  it('a session that ended after a failed integrity check goes on at `build`: no new plan, no new test', async () => {
    let checks = 0;
    const x = harness({
      gates: {
        stages: {
          g1: (input) => (input.step !== 'checks' ? [gatePass(input.step ?? 'g1')] : checks++ === 0 ? [gatePass('lint'), gateFail('integrity', 'package.json: the scripts section changed')] : [gatePass('lint'), gatePass('integrity')]),
        },
      },
    });
    const init = x.gates.init.bind(x.gates);
    x.gates.init = async (input) => ({ ...(await init(input)), exportBaseline: () => '{"v":"start"}' });
    // test = round 1, build = 2, docs = 3; `checks` fails in round 3, the last one allowed
    const failed = await x.run({ flowDef: JSON.stringify(flow()), description: 'greeting missing', maxIterations: 3 });
    expect(failed).toMatchObject({ state: 'FAILED', endReason: 'max_iterations', iteration: 3 });
    expect(x.audit.list({ taskId: failed.id }).filter((e) => e.type === 'gate_results').map((e) => (e.payload as { step?: string }).step)).toEqual(['plan-gate', 'must-fail', 'test-passes', 'checks']);
    expect(x.orchestrator.resumeCheck(failed.id, 'REVIEWING')).toBe('integrity_failed');
    expect(x.orchestrator.resumeCheck(failed.id, 'IMPLEMENTING')).toBeNull();
    expect(x.orchestrator.resumeStep(failed.id)).toBe('build');

    const before = x.audit.list({ taskId: failed.id }).length;
    await x.orchestrator.resume(failed.id, { from: 'IMPLEMENTING' });
    await x.orchestrator.whenIdle();
    expect(x.tasks.get(failed.id)).toMatchObject({ state: 'PR_CREATED', iteration: 5 });
    const after = x.audit.list({ taskId: failed.id }).slice(before);
    const turns = after.filter((e) => e.type === 'agent_prompt').map((e) => e.payload as { phase: string; step?: string; agent?: string; prompt: string });
    // the builder first, with what the integrity check found; then the docs step and the two reviewers. No planner, no tester.
    expect(turns.map((t) => `${t.step}:${t.agent ?? '-'}`)).toEqual(['build:builder', 'docs:-', 'review:reviewer', 'review:security']);
    expect(turns[0]!.prompt).toContain('package.json: the scripts section changed');
    expect(after.filter((e) => e.type === 'gate_results').map((e) => (e.payload as { step?: string }).step)).toEqual(['test-passes', 'checks', 'checks-full', 'verdict', 'diff-size']);
  });

  it('an env_error at `checks` resumes at the step before it, not at the start of the flow', async () => {
    const x = harness({ gates: { stages: { g1: (input) => (input.step === 'checks' ? [gateEnvError('lint')] : [gatePass(input.step ?? 'g1')]) } } });
    const init = x.gates.init.bind(x.gates);
    x.gates.init = async (input) => ({ ...(await init(input)), exportBaseline: () => '{"v":"start"}' });
    const failed = await x.run({ flowDef: JSON.stringify(flow()), description: 'greeting missing' });
    expect(failed).toMatchObject({ state: 'FAILED', endReason: 'gate_env_error' });
    expect(x.orchestrator.resumeStep(failed.id)).toBe('docs');
  });
});
