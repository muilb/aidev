import { describe, expect, it } from 'vitest';
import { buildSummary, flowStepKeys, guessLastActive, stepsFor, type SummaryEvent } from './summary.js';

const created = (approvePlan = false): SummaryEvent => ({ type: 'task_created', payload: { approvePlan, approvePR: false } });
const state = (to: string, iteration = 0, from = 'CREATED'): SummaryEvent => ({ type: 'task_state', payload: { from, to, iteration } });
const usage = (role: string, phase: string, iteration: number, i: number, o: number): SummaryEvent => ({
  type: 'agent_event',
  payload: { role, phase, iteration, event: { type: 'usage', inputTokens: i, outputTokens: o } },
});
const statuses = (events: SummaryEvent[]) => buildSummary(events).steps.map((s) => s.status);

describe('buildSummary', () => {
  it('empty task: everything pending, approval skipped when not requested', () => {
    expect(statuses([created()])).toEqual(['pending', 'skipped', 'pending', 'pending', 'pending', 'pending']);
    expect(statuses([created(true)])).toEqual(['pending', 'pending', 'pending', 'pending', 'pending', 'pending']);
  });

  it('waiting for plan approval', () => {
    expect(statuses([created(true), state('PLANNING'), state('G_PLAN'), state('AWAITING_PLAN_APPROVAL')])).toEqual([
      'done', 'waiting', 'pending', 'pending', 'pending', 'pending',
    ]);
  });

  it('plan rejected goes back to planning', () => {
    expect(statuses([created(true), state('AWAITING_PLAN_APPROVAL'), state('PLANNING')])).toEqual([
      'running', 'pending', 'pending', 'pending', 'pending', 'pending',
    ]);
  });

  it('fail at review: review failed, earlier steps done, iteration carried', () => {
    const s = buildSummary([created(), state('IMPLEMENTING', 1), state('G1', 1), state('G2', 1), state('REVIEWING', 1), state('G3', 1), state('FAILED', 1)]);
    expect(s.steps.map((x) => x.status)).toEqual(['done', 'skipped', 'done', 'done', 'failed', 'pending']);
    expect(s.steps[4]!.iteration).toBe(1);
    expect(s.iterations).toBe(1);
  });

  it('second round: implement running again, review pending, gates keep iteration', () => {
    const s = buildSummary([created(), state('IMPLEMENTING', 1), state('REVIEWING', 1), state('IMPLEMENTING', 2)]);
    expect(s.steps.map((x) => x.status)).toEqual(['done', 'skipped', 'running', 'pending', 'pending', 'pending']);
    expect(s.steps[2]!.iteration).toBe(2);
    expect(s.steps[3]!.iteration).toBeNull();
  });

  it('awaiting PR approval waits on the PR step; PR_CREATED is all done', () => {
    expect(statuses([created(), state('G4', 1), state('AWAITING_PR_APPROVAL', 1)])[5]).toBe('waiting');
    expect(statuses([created(), state('AWAITING_PR_APPROVAL', 1), state('PR_CREATED', 1)])).toEqual(['done', 'skipped', 'done', 'done', 'done', 'done']);
  });

  it('stopped while waiting for the PR approval marks the PR step failed', () => {
    expect(statuses([created(), state('AWAITING_PR_APPROVAL', 1), state('STOPPED', 1)])[5]).toBe('failed');
  });

  it('B-109: cache parts are summed per turn and in all; `budget` weighs each kind (plain 1, cache read 0.1, cache write 1.25, output 5)', () => {
    const call = (i: number, o: number, read?: number, write?: number, context?: number): SummaryEvent => ({
      type: 'agent_event',
      payload: { role: 'implementer', phase: 'implement', iteration: 1, event: { type: 'usage', inputTokens: i, outputTokens: o, ...(read ? { cacheReadTokens: read } : {}), ...(write ? { cacheWriteTokens: write } : {}), ...(context ? { contextTokens: context } : {}) } },
    });
    const s = buildSummary([
      created(),
      usage('implementer', 'plan', 0, 100, 10), // no cache parts: all plain → 100 + 50
      call(10_005, 1, 9_000, 1_000, 10_005), // 5 + 900 + 1250 + 5
      call(10_305, 2, 10_000, 300, 10_305), // 5 + 1000 + 375 + 10
      call(0, 2_597), // the settled output: 12985
      usage('reviewer', 'review', 1, 500, 20), // 500 + 100
    ]);
    expect(s.tokens.byTurn).toEqual([
      { role: 'implementer', phase: 'plan', iteration: 0, inputTokens: 100, outputTokens: 10 },
      // the settling event has no contextTokens: the last model call's stays
      { role: 'implementer', phase: 'implement', iteration: 1, inputTokens: 20_310, outputTokens: 2_600, cacheReadTokens: 19_000, cacheWriteTokens: 1_300, contextTokens: 10_305 },
      { role: 'reviewer', phase: 'review', iteration: 1, inputTokens: 500, outputTokens: 20 },
    ]);
    expect(s.tokens.total).toEqual({ inputTokens: 20_910, outputTokens: 2_630 });
    expect(s.tokens.cache).toEqual({ readTokens: 19_000, writeTokens: 1_300 });
    expect(s.tokens.budget).toBe(150 + 2_160 + 1_390 + 12_985 + 600);
  });

  it('B-109: a log from before B-109 (no cache parts) has a budget of input + five times output, and no cached tokens', () => {
    const s = buildSummary([created(), usage('implementer', 'implement', 1, 1_000, 10)]);
    expect(s.tokens.cache).toEqual({ readTokens: 0, writeTokens: 0 });
    expect(s.tokens.budget).toBe(1_050);
  });

  it('B-107: a turn carries the conversation size its provider reported (the latest one when a turn is retried)', () => {
    const withContext = (i: number, c?: number): SummaryEvent => ({ type: 'agent_event', payload: { role: 'implementer', phase: 'implement', iteration: 1, event: { type: 'usage', inputTokens: i, outputTokens: 1, ...(c !== undefined ? { contextTokens: c } : {}) } } });
    const s = buildSummary([created(), usage('implementer', 'plan', 0, 10, 5), withContext(300, 40), withContext(200, 55)]);
    expect(s.tokens.byTurn).toEqual([
      { role: 'implementer', phase: 'plan', iteration: 0, inputTokens: 10, outputTokens: 5 },
      { role: 'implementer', phase: 'implement', iteration: 1, inputTokens: 500, outputTokens: 2, contextTokens: 55 },
    ]);
  });

  it('tokens: per turn (retries merge), per role, task_finished wins', () => {
    const evs = [created(), usage('implementer', 'plan', 0, 10, 5), usage('reviewer', 'review', 1, 7, 3), usage('reviewer', 'review', 1, 1, 1)];
    const s = buildSummary(evs);
    expect(s.tokens.byTurn).toHaveLength(2);
    expect(s.tokens.byRole.reviewer).toEqual({ inputTokens: 8, outputTokens: 4 });
    expect(s.tokens.total).toEqual({ inputTokens: 18, outputTokens: 9 });
    const fin = buildSummary([
      ...evs,
      { type: 'task_finished', payload: { iterations: 1, usage: { implementer: { inputTokens: 10, outputTokens: 5 }, reviewer: { inputTokens: 8, outputTokens: 4 } } } },
    ]);
    expect(fin.tokens.total).toEqual(s.tokens.total);
  });

  it('tokens after a resume (B-019): every task_finished adds up, plus the run in progress', () => {
    const fin = (i: number, o: number, ri: number, ro: number): SummaryEvent => ({
      type: 'task_finished',
      payload: { iterations: 1, usage: { implementer: { inputTokens: i, outputTokens: o }, reviewer: { inputTokens: ri, outputTokens: ro } } },
    });
    const run1 = [created(), usage('implementer', 'implement', 1, 10, 5), state('FAILED', 1), fin(10, 5, 0, 0)];
    const resumed = [...run1, state('REVIEWING', 1, 'FAILED'), usage('reviewer', 'review', 1, 7, 3)];
    const live = buildSummary(resumed);
    expect(live.tokens.byRole).toEqual({ implementer: { inputTokens: 10, outputTokens: 5 }, reviewer: { inputTokens: 7, outputTokens: 3 } });
    const done = buildSummary([...resumed, state('PR_CREATED', 1, 'G4'), fin(0, 0, 7, 3)]);
    expect(done.tokens.byRole).toEqual(live.tokens.byRole);
    expect(done.tokens.total).toEqual({ inputTokens: 17, outputTokens: 8 });
    const turns = done.tokens.byTurn.reduce((a, t) => a + t.inputTokens + t.outputTokens, 0);
    expect(turns).toBe(done.tokens.total.inputTokens + done.tokens.total.outputTokens);
    expect(done.iterations).toBe(1);
  });

  it('tokens of a question asked while the session was ended stay in the total after it is resumed and finishes (B-107)', () => {
    const fin = (i: number, o: number): SummaryEvent => ({ type: 'task_finished', payload: { iterations: 1, usage: { implementer: { inputTokens: i, outputTokens: o }, reviewer: { inputTokens: 0, outputTokens: 0 } } } });
    const stopped = [created(), usage('implementer', 'implement', 1, 10, 5), state('STOPPED', 1), fin(10, 5)];
    // The question runs while the task is STOPPED: no run carries it in its `task_finished`.
    const asked = [...stopped, usage('implementer', 'ask', 1, 100, 2)];
    expect(buildSummary(asked).tokens.total).toEqual({ inputTokens: 110, outputTokens: 7 });
    const resumed = [...asked, state('IMPLEMENTING', 1, 'STOPPED'), usage('implementer', 'implement', 1, 20, 4)];
    expect(buildSummary(resumed).tokens.total).toEqual({ inputTokens: 130, outputTokens: 11 });
    const done = buildSummary([...resumed, state('PR_CREATED', 1, 'G4'), fin(20, 4)]);
    expect(done.tokens.total).toEqual({ inputTokens: 130, outputTokens: 11 });
    const turns = done.tokens.byTurn.reduce((a, t) => a + t.inputTokens + t.outputTokens, 0);
    expect(turns).toBe(141);
  });

  it('diff: latest event, +/- counted from the patch, null when truncated', () => {
    const patch = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1,2 @@\n-old\n+new\n+more\n';
    const d = (iteration: number, truncated: boolean): SummaryEvent => ({
      type: 'diff',
      payload: { iteration, truncated, diff: { patch, files: ['a'], linesChanged: 3 } },
    });
    expect(buildSummary([d(1, false), d(2, false)]).diff).toEqual({ iteration: 2, files: 1, linesChanged: 3, additions: 2, deletions: 1, truncated: false });
    expect(buildSummary([d(1, true)]).diff).toMatchObject({ additions: null, deletions: null, truncated: true });
    expect(buildSummary([]).diff).toBeNull();
  });
});

describe('B-055: flowStepKeys / stepsFor with a flow', () => {
  it('maps flow steps onto the display keys and the standard flow gives the six', async () => {
    const { loadFlow } = await import('@aidev/core');
    expect(flowStepKeys(await loadFlow('standard'))).toEqual(['plan', 'approval', 'implement', 'gates', 'review', 'pr']);
    // bugfix: repro and fix are writing steps, shown as Implement (they were dropped, so the stepper read Gates/Review/PR)
    expect(flowStepKeys(await loadFlow('bugfix'))).toEqual(['implement', 'gates', 'review', 'pr']);
    const keys = flowStepKeys({ steps: [{ id: 'i', kind: 'implement' }, { id: 'g', kind: 'gate', gates: ['quick'] }, { id: 'p', kind: 'pr' }] });
    expect(keys).toEqual(['implement', 'gates', 'pr']);
    // A state whose step the flow lacks marks nothing as done.
    expect(stepsFor('REVIEWING', 'REVIEWING', true, 1, keys).map((s) => s.status)).toEqual(['pending', 'pending', 'pending']);
    expect(stepsFor('G1', 'G1', true, 1, keys).map((s) => s.status)).toEqual(['done', 'running', 'pending']);
    expect(stepsFor('PR_CREATED', 'AWAITING_PR_APPROVAL', true, 1, keys).map((s) => s.status)).toEqual(['done', 'done', 'done']);
  });
});

describe('guessLastActive (B-052)', () => {
  const failed = { state: 'FAILED', plan: null, iteration: 0, endReason: 'step_failed' };
  it('standard: no plan yet means PLANNING', () => {
    expect(guessLastActive(failed)).toBe('PLANNING');
  });
  it('a flow without a plan step never guesses PLANNING', () => {
    const keys = ['implement', 'gates', 'review', 'pr'] as never;
    expect(guessLastActive(failed, keys)).toBe('IMPLEMENTING');
    expect(guessLastActive({ ...failed, iteration: 2, endReason: 'gate_env_error' }, keys)).toBe('G1');
    expect(guessLastActive({ ...failed, iteration: 2, endReason: 'stuck' }, keys)).toBe('REVIEWING');
  });
  it('a flow with a plan step still guesses PLANNING', () => {
    expect(guessLastActive(failed, ['plan', 'implement', 'pr'] as never)).toBe('PLANNING');
  });
});
