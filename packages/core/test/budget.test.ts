import { afterEach, describe, expect, it } from 'vitest';
import { BUDGET_WEIGHTS, END_REASONS, ResumeError, budgetTokens, effectiveBudgetCap, gatePass, reviewJson, tokensUsedBy, tokensUsedByAll, type FakeTurn, type Skill } from '../src/index.js';
import { createHarness, type Harness } from './helpers.js';

let h: Harness;
afterEach(() => h?.close());

const PLAN: FakeTurn = { finalText: '1. do it' };
// 10 + 5 tokens per implement turn, 100 + 20 per review turn. In budget tokens (output counts five times, B-109):
// 10 + 25 = 35 and 100 + 100 = 200.
const IMPL: FakeTurn = { files: { 'src/a.ts': 'export const a = 1;\n' }, finalText: 'done', usage: { inputTokens: 10, outputTokens: 5 } };
const PASS: FakeTurn = { finalText: reviewJson('pass'), usage: { inputTokens: 100, outputTokens: 20 } };
const FAIL: FakeTurn = { finalText: reviewJson('fail', [{ file: 'src/a.ts', line: 1, severity: 'major', message: 'nope' }]), usage: { inputTokens: 100, outputTokens: 20 } };
const skill = (name: string, budgetCap?: number): Skill => ({ name, description: 'd', implementPrompt: '', reviewCriteria: '', extraGates: [], ...(budgetCap ? { budgetCap } : {}) }) as Skill;

/** Harness whose gate sessions export a baseline and pass integrity in G1, so a stopped task can be resumed (like the real runner). */
function harness(opts: Parameters<typeof createHarness>[0] = {}): Harness {
  const x = createHarness({ provider: { phases: { plan: PLAN, implement: IMPL, review: PASS } }, ...opts, gates: { ...opts.gates, stages: { g1: [[gatePass('integrity'), gatePass('lint')]], ...opts.gates?.stages } } });
  const init = x.gates.init.bind(x.gates);
  x.gates.init = async (input) => ({ ...(await init(input)), exportBaseline: () => '{"v":"start"}' });
  return x;
}

async function expectResumeError(fn: () => unknown, code: string): Promise<void> {
  try {
    await fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ResumeError);
    expect((e as ResumeError).code).toBe(code);
    return;
  }
  throw new Error(`expected ResumeError ${code}`);
}

describe('token budget (B-072)', () => {
  it('has an end reason of its own', () => {
    expect(END_REASONS).toContain('budget');
  });

  it('cap of 1 token: stops after the first agent turn at the next boundary, STOPPED budget, the commit stays', async () => {
    h = harness();
    const task = await h.run({ budgetCap: 1 });
    expect(task).toMatchObject({ state: 'STOPPED', endReason: 'budget', iteration: 1, budgetCap: 1 });
    expect(task.endDetail).toContain('35 of 1 budget tokens');
    expect(h.workspace.commits).toHaveLength(1);
    expect(h.implementer.calls.map((c) => c.phase)).toEqual(['plan', 'implement']); // no review turn ran
    expect(h.workspace.pullRequests).toHaveLength(0);
    expect(h.audit.list({ taskId: task.id }).at(-1)).toMatchObject({ type: 'task_finished', payload: { state: 'STOPPED', reason: 'budget' } });
    expect(h.orchestrator.resumeCheck(task.id, 'REVIEWING')).toBeNull();
    expect(tokensUsedBy(h.audit, task.id)).toBe(35);
  });

  it('resume without a higher cap while the cap is used up → budget_exhausted; a cap not above the used tokens → invalid_budget_cap', async () => {
    h = harness();
    const task = await h.run({ budgetCap: 1 });
    await expectResumeError(() => h.orchestrator.resume(task.id, { from: 'REVIEWING' }), 'budget_exhausted');
    await expectResumeError(() => h.orchestrator.resume(task.id, { from: 'REVIEWING', budgetCap: 35 }), 'invalid_budget_cap');
    await expectResumeError(() => h.orchestrator.resume(task.id, { from: 'REVIEWING', budgetCap: 20.5 }), 'invalid_budget_cap');
    expect(h.tasks.get(task.id)).toMatchObject({ state: 'STOPPED', budgetCap: 1 });
  });

  it('resume with a larger cap stores it and runs on to PR_CREATED, counting tokens of the earlier run', async () => {
    h = harness();
    const stopped = await h.run({ budgetCap: 1 });
    await h.orchestrator.resume(stopped.id, { from: 'REVIEWING', budgetCap: 1000 });
    await h.orchestrator.whenIdle();
    const task = h.tasks.get(stopped.id)!;
    expect(task).toMatchObject({ state: 'PR_CREATED', endReason: null, budgetCap: 1000, iteration: 1 });
    expect(h.workspace.commits).toHaveLength(1); // nothing re-implemented
    expect(h.audit.list({ taskId: task.id }).find((e) => e.type === 'task_resumed')).toMatchObject({ payload: { budgetCap: 1000 } });
    expect(tokensUsedBy(h.audit, task.id)).toBe(235);
  });

  it('tokensUsedByAll (SQL aggregate, D-163) is the plain input + output total of the tasks, not the weighted budget', async () => {
    h = harness();
    const a = await h.run({ budgetCap: 1 });
    await h.orchestrator.resume(a.id, { from: 'REVIEWING', budgetCap: 1000 });
    await h.orchestrator.whenIdle();
    const b = await h.run({});
    // Odd shapes: a usage event with only one side, and a non-usage agent event with token-looking fields.
    h.audit.append({ taskId: b.id, actor: 'claude', type: 'agent_event', payload: { event: { type: 'usage', inputTokens: 7 } } });
    h.audit.append({ taskId: b.id, actor: 'claude', type: 'agent_event', payload: { event: { type: 'message', inputTokens: 1000 } } });
    // a: 15 + 120; b: 15 + 120 + 7
    expect(tokensUsedByAll(h.audit, [a.id, b.id, a.id])).toBe(135 + 142);
    expect(tokensUsedByAll(h.audit, [a.id])).toBe(135);
    expect(tokensUsedByAll(h.audit, [])).toBe(0);
    expect(tokensUsedByAll(h.audit, ['missing'])).toBe(0);
    // the budget of the same tasks: output five times, the lone 7 input tokens once
    expect(tokensUsedBy(h.audit, a.id)).toBe(235);
    expect(tokensUsedBy(h.audit, b.id)).toBe(235 + 7);
  });

  it('the cap counts tokens of earlier runs: a resume whose new cap is crossed again stops once more', async () => {
    h = harness({ provider: { phases: { plan: PLAN, implement: IMPL, review: [FAIL, PASS] } } });
    const stopped = await h.run({ budgetCap: 1 });
    // 35 used; cap 100 is enough for the review turn (starts at 35), but the review (200 budget tokens) pushes past it before round 2.
    await h.orchestrator.resume(stopped.id, { from: 'REVIEWING', budgetCap: 100 });
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(stopped.id)).toMatchObject({ state: 'STOPPED', endReason: 'budget', iteration: 1 });
    expect(h.tasks.get(stopped.id)!.endDetail).toContain('235 of 100');
    expect(h.implementer.calls.filter((c) => c.phase === 'implement')).toHaveLength(1);
    // Resume into IMPLEMENTING with a larger cap runs round 2.
    await h.orchestrator.resume(stopped.id, { from: 'IMPLEMENTING', budgetCap: 10_000 });
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(stopped.id)).toMatchObject({ state: 'PR_CREATED', iteration: 2 });
  });

  it('no cap anywhere: nothing changes (no budget stop, no extra events)', async () => {
    h = harness();
    const task = await h.run();
    expect(task).toMatchObject({ state: 'PR_CREATED', budgetCap: null });
    const created = h.audit.list({ taskId: task.id }).find((e) => e.type === 'task_created')!;
    expect(created.payload).not.toHaveProperty('budgetCap');
  });

  it('order: task > skill > settings default', async () => {
    // skill cap 1 stops; a task cap of 1000 overrides it.
    h = harness({ skills: [skill('s', 1)] });
    expect(await h.run({ skill: 's' })).toMatchObject({ state: 'STOPPED', endReason: 'budget' });
    expect(await h.run({ skill: 's', budgetCap: 1000 })).toMatchObject({ state: 'PR_CREATED' });
    h.close();
    // settings default 1 stops; the skill's 1000 overrides it, and the task's 1 overrides the skill's.
    h = harness({ skills: [skill('big', 1000), skill('none')], config: { defaultBudgetCap: 1 } });
    expect(await h.run({ skill: 'none' })).toMatchObject({ state: 'STOPPED', endReason: 'budget' });
    expect(await h.run({ skill: 'big' })).toMatchObject({ state: 'PR_CREATED' });
    expect(await h.run({ skill: 'big', budgetCap: 1 })).toMatchObject({ state: 'STOPPED', endReason: 'budget' });
    // Changing the default at run time applies at the next turn boundary.
    h.orchestrator.setDefaultBudgetCap(null);
    expect(await h.run({ skill: 'none' })).toMatchObject({ state: 'PR_CREATED' });
  });

  it('resume: the skill / settings cap decides budget_exhausted too', async () => {
    h = harness({ skills: [skill('s', 1)] });
    const task = await h.run({ skill: 's' });
    expect(task.endReason).toBe('budget');
    await expectResumeError(() => h.orchestrator.resume(task.id, { from: 'REVIEWING' }), 'budget_exhausted');
    h.orchestrator.setDefaultBudgetCap(null); // does not help: the skill's cap rules
    await expectResumeError(() => h.orchestrator.resume(task.id, { from: 'REVIEWING' }), 'budget_exhausted');
  });

  it('createTask rejects a cap that is not a positive integer', () => {
    h = harness();
    expect(() => h.orchestrator.createTask({ projectId: h.project.id, description: 'x', budgetCap: 0 })).toThrow(/budgetCap/);
    expect(() => h.orchestrator.createTask({ projectId: h.project.id, description: 'x', budgetCap: 1.5 })).toThrow(/budgetCap/);
  });

  it('effectiveBudgetCap: task > skill > default; null when none', () => {
    expect(effectiveBudgetCap({ budgetCap: 5 }, { budgetCap: 3 }, 1)).toBe(5);
    expect(effectiveBudgetCap({ budgetCap: null }, { budgetCap: 3 }, 1)).toBe(3);
    expect(effectiveBudgetCap({ budgetCap: null }, {}, 1)).toBe(1);
    expect(effectiveBudgetCap({ budgetCap: null }, undefined, null)).toBeNull();
  });
});

describe('budget tokens: each kind of token has its weight (B-109, D-180)', () => {
  it('plain input 1, cache read 0.1, cache write 1.25, output 5', () => {
    expect(BUDGET_WEIGHTS).toEqual({ input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 });
    expect(budgetTokens({ inputTokens: 100 })).toBe(100);
    expect(budgetTokens({ outputTokens: 100 })).toBe(500);
    // 1000 input = 60 plain + 900 read from the cache + 40 written to it
    expect(budgetTokens({ inputTokens: 1000, cacheReadTokens: 900, cacheWriteTokens: 40, outputTokens: 10 })).toBe(60 + 90 + 50 + 50);
    expect(budgetTokens({})).toBe(0);
  });
  it('a usage without the cache parts (other providers, older logs) counts all its input as plain input', () => {
    expect(budgetTokens({ inputTokens: 1000, outputTokens: 0 })).toBe(1000);
  });
  it('cache parts that do not fit in the input are cut to it, never counted twice or below zero', () => {
    expect(budgetTokens({ inputTokens: 100, cacheReadTokens: 500 })).toBe(10);
    expect(budgetTokens({ inputTokens: 100, cacheReadTokens: 80, cacheWriteTokens: 80 })).toBe(8 + 25);
    expect(budgetTokens({ inputTokens: -5, cacheReadTokens: -1, outputTokens: -2 })).toBe(0);
  });

  it('a turn that mostly re-reads its conversation from the cache no longer uses up a cap the plain total would', async () => {
    // 20 model calls over a 10k conversation: 200k plain tokens, of which 190k are cache reads and 8k cache writes.
    const cached: FakeTurn = { files: { 'src/a.ts': 'export const a = 1;\n' }, finalText: 'done', usage: { inputTokens: 200_000, cacheReadTokens: 190_000, cacheWriteTokens: 8_000, outputTokens: 1_000 } };
    h = harness({ provider: { phases: { plan: PLAN, implement: cached, review: PASS } } });
    const task = await h.run({ budgetCap: 100_000 });
    expect(task.state).toBe('PR_CREATED');
    // 2000 plain + 19000 + 10000 + 5000 for the implement turn, 200 for the review
    expect(tokensUsedBy(h.audit, task.id)).toBe(36_000 + 200);
    expect(tokensUsedByAll(h.audit, [task.id])).toBe(201_000 + 120);
    // the same turn without the cache parts (as before B-109) stops at that cap
    h.close();
    h = harness({ provider: { phases: { plan: PLAN, implement: { ...cached, usage: { inputTokens: 200_000, outputTokens: 1_000 } }, review: PASS } } });
    const plain = await h.run({ budgetCap: 100_000 });
    expect(plain).toMatchObject({ state: 'STOPPED', endReason: 'budget' });
    expect(plain.endDetail).toContain('205000 of 100000 budget tokens');
  });

  it('a turn that is stopped keeps the usage its model calls reported before the stop: it counts in the budget and blocks a too-low cap', async () => {
    const call = (n: number): { type: 'usage'; inputTokens: number; outputTokens: number; cacheReadTokens: number; contextTokens: number } => ({ type: 'usage', inputTokens: n, outputTokens: 1, cacheReadTokens: n - 100, contextTokens: n });
    const stuck: FakeTurn = { events: [{ type: 'tool_call', name: 'Read', input: {} }, call(10_100), { type: 'tool_call', name: 'Read', input: {} }, call(20_100)], hang: true };
    h = harness({ provider: { phases: { plan: PLAN, implement: stuck, review: PASS } } });
    let seen = 0;
    h.orchestrator.subscribe((e) => {
      if (e.type === 'agent_event' && e.event.type === 'usage' && ++seen === 2) setTimeout(() => h.orchestrator.stop(e.taskId), 1);
    });
    const task = await h.run({});
    expect(task).toMatchObject({ state: 'STOPPED', endReason: 'user_stop' });
    // per call: 100 plain + a tenth of the cache read + 5 for one output token
    expect(tokensUsedBy(h.audit, task.id)).toBe(100 + 1_000 + 5 + (100 + 2_000 + 5));
    expect(h.audit.list({ taskId: task.id }).find((e) => e.type === 'task_finished')!.payload).toMatchObject({ usage: { implementer: { inputTokens: 30_200, outputTokens: 2 } } });
    await expectResumeError(() => h.orchestrator.resume(task.id, { from: 'IMPLEMENTING', budgetCap: 3_210 }), 'invalid_budget_cap');
  });

  it('several usage events in one turn add up (Claude sends one per model call), and a fraction is rounded once', async () => {
    h = harness();
    const task = await h.run({});
    for (let i = 0; i < 3; i++) h.audit.append({ taskId: task.id, actor: 'claude', type: 'agent_event', payload: { event: { type: 'usage', inputTokens: 5, cacheReadTokens: 5, outputTokens: 0 } } });
    // 235 + 3 × 0.5 = 236.5 → 237 (three separately rounded halves would give 238)
    expect(tokensUsedBy(h.audit, task.id)).toBe(237);
  });
});
