import { describe, expect, it } from 'vitest';
import { buildSwimlane, cellLabel, defaultRowKey, votesText, type SwimEvent, type SwimStep } from './swimlane';

const STEPS: SwimStep[] = [
  { id: 'implement', kind: 'implement' },
  { id: 'g1', kind: 'gate', stage: 'g1', gates: ['quick'], on_fail: 'implement' },
  { id: 'review', kind: 'review', agents: ['sec', 'perf'], merge: 'majority', on_fail: 'implement' },
  { id: 'verdict', kind: 'gate', gates: ['verdict'], on_fail: 'implement' },
  { id: 'pr', kind: 'pr' },
];

let id = 0;
const ev = (type: string, data: Record<string, unknown> = {}): SwimEvent => ({ id: ++id, type, actor: 'system', data });
const vote = (agent: string, verdict: 'pass' | 'fail', iteration = 1) => ev('review', { iteration, attempt: 1, providerId: 'claude', agent, vote: true, verdict });
const merged = (verdict: 'pass' | 'fail', verdicts: { agent: string; verdict: string }[], iteration = 1, extra: Record<string, unknown> = {}) =>
  ev('review_merged', { iteration, step: 'review', merge: 'majority', verdict, verdicts, ...extra });
const cell = (lane: ReturnType<typeof buildSwimlane>, row: string, step: string) => lane.rows.find((r) => r.key === row)!.cells.find((c) => c.stepId === step)!;

const START = [ev('task_state', { to: 'IMPLEMENTING', iteration: 1 }), ev('task_state', { to: 'G1', iteration: 1 }), ev('gate_results', { stage: 'g1', status: 'pass', iteration: 1, attempt: 1 }), ev('task_state', { to: 'REVIEWING', iteration: 1 })];

describe('swimlane with several reviewers (B-070)', () => {
  it('puts a multi-reviewer review step in one `reviewers` row', () => {
    expect(defaultRowKey(STEPS[2]!)).toBe('reviewers');
    const lane = buildSwimlane(STEPS, []);
    expect(lane.rows.map((r) => r.key)).toEqual(['implementer', 'reviewers', 'orchestrator', 'jev']);
  });

  it('shows votes while reviewers report, without deciding the step', () => {
    const lane = buildSwimlane(STEPS, [...START, vote('sec', 'pass')]);
    const c = cell(lane, 'reviewers', 'review');
    expect(c.status).toBe('running');
    expect(c.votes).toEqual([{ agent: 'sec', verdict: 'pass' }]);
    expect(c.merge).toBe('majority');
  });

  it('a merged pass is done with the votes in the cell', () => {
    const lane = buildSwimlane(STEPS, [...START, vote('sec', 'pass'), vote('perf', 'fail'), merged('pass', [{ agent: 'sec', verdict: 'pass' }, { agent: 'perf', verdict: 'fail' }])]);
    const c = cell(lane, 'reviewers', 'review');
    expect(c.status).toBe('done');
    expect(votesText(c.votes)).toBe('sec ✓ · perf ✕');
  });

  it('a failed vote does not fail the step by itself (majority): the merged verdict does, and the loop counts at the verdict gate', () => {
    const afterVotes = buildSwimlane(STEPS, [...START, vote('sec', 'fail'), vote('perf', 'pass')]);
    expect(cell(afterVotes, 'reviewers', 'review').status).toBe('running');
    const lane = buildSwimlane(STEPS, [
      ...START,
      vote('sec', 'fail'),
      vote('perf', 'fail'),
      merged('fail', [{ agent: 'sec', verdict: 'fail' }, { agent: 'perf', verdict: 'fail' }]),
      ev('task_state', { to: 'G3', iteration: 1 }),
      ev('gate_results', { stage: 'g3', status: 'fail', iteration: 1, attempt: 1 }),
    ]);
    expect(cell(lane, 'reviewers', 'review')).toMatchObject({ status: 'fail', loops: 0 });
    expect(cell(lane, 'orchestrator', 'verdict')).toMatchObject({ status: 'fail', loops: 1 });
    expect(cellLabel(cell(lane, 'orchestrator', 'verdict'))).toBe('FAIL ↺1');
  });

  it('without a verdict gate the failed merge itself loops back; reviewer errors show as `!`', () => {
    const steps = STEPS.filter((s) => s.id !== 'verdict');
    const lane = buildSwimlane(steps, [...START, merged('fail', [{ agent: 'sec', verdict: 'error' }, { agent: 'perf', verdict: 'fail' }], 1, { error: 'sec failed' })]);
    const c = cell(lane, 'reviewers', 'review');
    expect(c).toMatchObject({ status: 'fail', loops: 1 });
    expect(votesText(c.votes)).toBe('sec ! · perf ✕');
  });

  it('a new round starts with fresh votes', () => {
    const lane = buildSwimlane(STEPS, [...START, vote('sec', 'fail', 1), merged('fail', [{ agent: 'sec', verdict: 'fail' }], 1), ev('task_state', { to: 'IMPLEMENTING', iteration: 2 }), ev('task_state', { to: 'REVIEWING', iteration: 2 }), vote('perf', 'pass', 2)]);
    expect(cell(lane, 'reviewers', 'review').votes).toEqual([{ agent: 'perf', verdict: 'pass' }]);
  });

  it('a single-agent review keeps its own row and has no votes', () => {
    const lane = buildSwimlane([{ id: 'implement', kind: 'implement' }, { id: 'review', kind: 'review', agent: 'sec' }], []);
    expect(lane.rows.map((r) => r.key)).toContain('sec');
    expect(cell(lane, 'sec', 'review').votes).toBeUndefined();
  });
});
