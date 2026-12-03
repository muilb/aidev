import { afterEach, describe, expect, it } from 'vitest';
import { END_REASONS, ResumeError, effectiveBudgetCap, gatePass, reviewJson, tokensUsedBy, tokensUsedByAll, type FakeTurn, type Skill } from '../src/index.js';
import { createHarness, type Harness } from './helpers.js';

let h: Harness;
afterEach(() => h?.close());

const PLAN: FakeTurn = { finalText: '1. do it' };
// 10 + 5 tokens per implement turn, 100 + 20 per review turn.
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
    expect(task.endDetail).toContain('15 of 1');
    expect(h.workspace.commits).toHaveLength(1);
    expect(h.implementer.calls.map((c) => c.phase)).toEqual(['plan', 'implement']); // no review turn ran
    expect(h.workspace.pullRequests).toHaveLength(0);
    expect(h.audit.list({ taskId: task.id }).at(-1)).toMatchObject({ type: 'task_finished', payload: { state: 'STOPPED', reason: 'budget' } });
    expect(h.orchestrator.resumeCheck(task.id, 'REVIEWING')).toBeNull();
    expect(tokensUsedBy(h.audit, task.id)).toBe(15);
  });

  it('resume without a higher cap while the cap is used up → budget_exhausted; a cap not above the used tokens → invalid_budget_cap', async () => {
    h = harness();
    const task = await h.run({ budgetCap: 1 });
    await expectResumeError(() => h.orchestrator.resume(task.id, { from: 'REVIEWING' }), 'budget_exhausted');
    await expectResumeError(() => h.orchestrator.resume(task.id, { from: 'REVIEWING', budgetCap: 15 }), 'invalid_budget_cap');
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
    expect(tokensUsedBy(h.audit, task.id)).toBe(135);
  });

  it('tokensUsedByAll (SQL aggregate, D-163) agrees with tokensUsedBy summed over the tasks', async () => {
    h = harness();
    const a = await h.run({ budgetCap: 1 });
    await h.orchestrator.resume(a.id, { from: 'REVIEWING', budgetCap: 1000 });
    await h.orchestrator.whenIdle();
    const b = await h.run({});
    // Odd shapes: a usage event with only one side, and a non-usage agent event with token-looking fields.
    h.audit.append({ taskId: b.id, actor: 'claude', type: 'agent_event', payload: { event: { type: 'usage', inputTokens: 7 } } });
    h.audit.append({ taskId: b.id, actor: 'claude', type: 'agent_event', payload: { event: { type: 'message', inputTokens: 1000 } } });
    const sum = tokensUsedBy(h.audit, a.id) + tokensUsedBy(h.audit, b.id);
    expect(sum).toBeGreaterThan(135);
    expect(tokensUsedByAll(h.audit, [a.id, b.id, a.id])).toBe(sum);
    expect(tokensUsedByAll(h.audit, [a.id])).toBe(tokensUsedBy(h.audit, a.id));
    expect(tokensUsedByAll(h.audit, [])).toBe(0);
    expect(tokensUsedByAll(h.audit, ['missing'])).toBe(0);
  });

  it('the cap counts tokens of earlier runs: a resume whose new cap is crossed again stops once more', async () => {
    h = harness({ provider: { phases: { plan: PLAN, implement: IMPL, review: [FAIL, PASS] } } });
    const stopped = await h.run({ budgetCap: 1 });
    // 15 used; cap 100 is enough for the review turn (starts at 15), but the 120-token review pushes past it before round 2.
    await h.orchestrator.resume(stopped.id, { from: 'REVIEWING', budgetCap: 100 });
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(stopped.id)).toMatchObject({ state: 'STOPPED', endReason: 'budget', iteration: 1 });
    expect(h.tasks.get(stopped.id)!.endDetail).toContain('135 of 100');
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
