import { describe, expect, it } from 'vitest';
import { buildSwimlane, cellLabel, cellNote, jevText, latestHandoff, stepsFromFlowDef, swimGateStage, type SwimEvent, type SwimStep } from './swimlane';

const STANDARD: SwimStep[] = [
  { id: 'plan', kind: 'plan' },
  { id: 'plan-gate', kind: 'gate', gates: ['plan'], on_fail: 'fail' },
  { id: 'approve-plan', kind: 'approval', point: 'plan' },
  { id: 'implement', kind: 'implement' },
  { id: 'g1', kind: 'gate', stage: 'g1', gates: ['quick', 'integrity'], on_fail: 'implement' },
  { id: 'g2', kind: 'gate', stage: 'g2', gates: ['full'], on_fail: 'implement' },
  { id: 'review', kind: 'review', on_fail: 'implement' },
  { id: 'verdict', kind: 'gate', gates: ['verdict'], on_fail: 'implement' },
  { id: 'diff-size', kind: 'gate', gates: ['diff-size'], on_fail: 'implement' },
  { id: 'approve-pr', kind: 'approval', point: 'pr' },
  { id: 'pr', kind: 'pr' },
];

const BUGFIX: SwimStep[] = [
  { id: 'repro', kind: 'repro' },
  { id: 'must-fail', kind: 'gate', stage: 'g1', on_fail: 'repro' },
  { id: 'fix', kind: 'fix' },
  { id: 'checks', kind: 'gate', stage: 'g1', on_fail: 'fix' },
  { id: 'review', kind: 'review', on_fail: 'fix' },
  { id: 'pr', kind: 'pr' },
];

let id = 0;
const ev = (type: string, data: Record<string, unknown> = {}, actor = 'system'): SwimEvent => ({ id: ++id, type, actor, data });
const state = (to: string, iteration = 0) => ev('task_state', { to, iteration });
const prompt = (phase: string, iteration = 0, role = phase === 'review' ? 'reviewer' : 'implementer') => ev('agent_prompt', { role, providerId: 'fake', phase, iteration });
const gate = (stage: string, status: 'pass' | 'fail', iteration = 1, attempt = 1) => ev('gate_results', { stage, status, iteration, attempt });
const review = (verdict: 'pass' | 'fail', iteration = 1) => ev('review', { iteration, attempt: 1, providerId: 'fake', verdict });

const cellOf = (lane: ReturnType<typeof buildSwimlane>, row: string, step: string) => lane.rows.find((r) => r.key === row)!.cells.find((c) => c.stepId === step)!;
const statuses = (lane: ReturnType<typeof buildSwimlane>, row: string) => lane.rows.find((r) => r.key === row)!.cells.map((c) => c.status);

const passRound = (): SwimEvent[] => [
  state('IMPLEMENTING', 1),
  prompt('implement', 1),
  state('G1', 1),
  gate('g1', 'pass'),
  state('G2', 1),
  gate('g2', 'pass'),
  state('REVIEWING', 1),
  prompt('review', 1),
  review('pass'),
  state('G3', 1),
  gate('g3', 'pass'),
  state('G4', 1),
  gate('g4', 'pass'),
];

describe('buildSwimlane: one pass', () => {
  it('lays out one column per step and the rows you, implementer, reviewer, orchestrator, jev', () => {
    id = 0;
    const lane = buildSwimlane(STANDARD, []);
    expect(lane.columns.map((c) => c.id)).toEqual(STANDARD.map((s) => s.id));
    expect(lane.rows.map((r) => r.key)).toEqual(['you', 'implementer', 'reviewer', 'orchestrator', 'jev']);
    expect(cellOf(lane, 'implementer', 'plan').status).toBe('next');
    expect(cellOf(lane, 'reviewer', 'review').status).toBe('pending');
    expect(cellOf(lane, 'orchestrator', 'g1').status).toBe('pending');
    expect(cellOf(lane, 'implementer', 'g1').status).toBe('none');
    expect(lane.runningNow).toEqual([]);
  });

  it('marks every step done after a clean round and the approval steps skipped without approvals', () => {
    id = 0;
    const events = [
      ev('task_created', { approvePlan: false, approvePR: false }),
      state('PLANNING'),
      prompt('plan'),
      state('G_PLAN'),
      gate('plan', 'pass', 0),
      ...passRound(),
      ev('pr_created'),
      state('PR_CREATED', 1),
    ];
    const lane = buildSwimlane(STANDARD, events);
    expect(statuses(lane, 'implementer').filter((s) => s !== 'none')).toEqual(['done', 'done']);
    expect(statuses(lane, 'orchestrator').filter((s) => s !== 'none')).toEqual(['done', 'done', 'done', 'done', 'done', 'done']);
    expect(statuses(lane, 'you').filter((s) => s !== 'none')).toEqual(['skipped', 'skipped']);
    expect(cellOf(lane, 'reviewer', 'review')).toMatchObject({ status: 'done', loops: 0, detail: 'fake' });
    expect(lane.active).toBe(false);
    expect(lane.runningNow).toEqual([]);
  });

  it('shows the running step, and the next one when nothing runs', () => {
    id = 0;
    const running = buildSwimlane(STANDARD, [state('IMPLEMENTING', 1), prompt('implement', 1)]);
    expect(cellOf(running, 'implementer', 'implement').status).toBe('running');
    expect(running.runningNow).toEqual([{ stepId: 'implement', label: 'implement', row: 'implementer', status: 'running' }]);
    const between = buildSwimlane(STANDARD, [state('IMPLEMENTING', 1), prompt('implement', 1), gate('g1', 'pass')]);
    expect(cellOf(between, 'implementer', 'implement').status).toBe('done');
    expect(cellOf(between, 'orchestrator', 'g1').status).toBe('done');
    expect(cellOf(between, 'orchestrator', 'g2')).toMatchObject({ status: 'next', next: true });
  });
});

describe('buildSwimlane: failures loop back (↺)', () => {
  it('a failed g1 shows ↺1 on the g1 cell, then done when the second round passes', () => {
    id = 0;
    const failed = [state('IMPLEMENTING', 1), prompt('implement', 1), state('G1', 1), gate('g1', 'fail', 1)];
    const afterFail = buildSwimlane(STANDARD, failed);
    expect(cellOf(afterFail, 'orchestrator', 'g1')).toMatchObject({ status: 'fail', loops: 1 });
    expect(cellLabel(cellOf(afterFail, 'orchestrator', 'g1'))).toBe('FAIL ↺1');
    // the flow goes back to implement: that is the next step
    expect(cellOf(afterFail, 'implementer', 'implement')).toMatchObject({ next: true });

    const second = buildSwimlane(STANDARD, [...failed, state('IMPLEMENTING', 2), prompt('implement', 2), state('G1', 2), gate('g1', 'pass', 2)]);
    expect(cellOf(second, 'orchestrator', 'g1')).toMatchObject({ status: 'done', loops: 1 });
    expect(cellLabel(cellOf(second, 'orchestrator', 'g1'))).toBe('DONE ↺1');
    expect(cellOf(second, 'implementer', 'implement')).toMatchObject({ runs: 2, loops: 0 });
  });

  it('fix-then-pass: a failing review verdict is carried to the verdict gate, which holds the ↺', () => {
    id = 0;
    const events = [
      ...passRound().slice(0, 9), // up to the review prompt
      review('fail', 1),
      state('G3', 1),
      gate('g3', 'fail', 1),
      state('IMPLEMENTING', 2),
      prompt('implement', 2),
      state('G1', 2),
      gate('g1', 'pass', 2),
      state('G2', 2),
      gate('g2', 'pass', 2),
      state('REVIEWING', 2),
      prompt('review', 2),
      review('pass', 2),
      state('G3', 2),
      gate('g3', 'pass', 2),
    ];
    const lane = buildSwimlane(STANDARD, events);
    expect(cellOf(lane, 'reviewer', 'review')).toMatchObject({ status: 'done', loops: 0, runs: 2 });
    expect(cellOf(lane, 'orchestrator', 'verdict')).toMatchObject({ status: 'done', loops: 1 });
    expect(cellOf(lane, 'orchestrator', 'g1').loops).toBe(0);
    expect(cellOf(lane, 'orchestrator', 'g2').loops).toBe(0);
  });

  it('a review without a verdict gate after it holds the ↺ itself', () => {
    id = 0;
    const steps: SwimStep[] = [
      { id: 'implement', kind: 'implement' },
      { id: 'review', kind: 'review', on_fail: 'implement' },
    ];
    const lane = buildSwimlane(steps, [state('IMPLEMENTING', 1), prompt('implement', 1), state('REVIEWING', 1), review('fail', 1)]);
    expect(cellOf(lane, 'reviewer', 'review')).toMatchObject({ status: 'fail', loops: 1 });
  });

  it('several reviewers of one round count one loop and a fail beats a pass', () => {
    id = 0;
    const steps: SwimStep[] = [{ id: 'review', kind: 'review', on_fail: 'review' }];
    const lane = buildSwimlane(steps, [state('REVIEWING', 1), review('pass', 1), review('fail', 1)]);
    expect(cellOf(lane, 'reviewer', 'review')).toMatchObject({ status: 'fail', loops: 1 });
  });

  it('a failing step whose on_fail is `fail` gets no ↺', () => {
    id = 0;
    const lane = buildSwimlane(STANDARD, [state('G_PLAN'), gate('plan', 'fail', 0), state('FAILED')]);
    expect(cellOf(lane, 'orchestrator', 'plan-gate')).toMatchObject({ status: 'fail', loops: 0 });
    expect(lane.active).toBe(false);
  });

  it('a task that ends FAILED turns the running cell into fail', () => {
    id = 0;
    const lane = buildSwimlane(STANDARD, [state('IMPLEMENTING', 1), prompt('implement', 1), state('FAILED', 1)]);
    expect(cellOf(lane, 'implementer', 'implement').status).toBe('fail');
    expect(lane.runningNow).toEqual([]);
  });
});

describe('buildSwimlane: needs you', () => {
  it('waits on the plan approval, then on the PR approval', () => {
    id = 0;
    const plan = buildSwimlane(STANDARD, [ev('task_created', { approvePlan: true, approvePR: true }), state('PLANNING'), prompt('plan'), state('G_PLAN'), gate('plan', 'pass', 0), state('AWAITING_PLAN_APPROVAL'), ev('awaiting_approval', { kind: 'plan' })]);
    expect(cellOf(plan, 'you', 'approve-plan').status).toBe('needs-you');
    expect(plan.runningNow).toEqual([{ stepId: 'approve-plan', label: 'approve-plan', row: 'you', status: 'needs-you' }]);
    expect(cellLabel(cellOf(plan, 'you', 'approve-plan'))).toBe('NEEDS YOU');

    const approved = buildSwimlane(STANDARD, [...[state('PLANNING'), prompt('plan'), ev('awaiting_approval', { kind: 'plan' }), ev('approval', { kind: 'plan', approved: true })], ...passRound(), state('AWAITING_PR_APPROVAL', 1), ev('awaiting_approval', { kind: 'pr' })]);
    expect(cellOf(approved, 'you', 'approve-plan').status).toBe('done');
    expect(cellOf(approved, 'you', 'approve-pr').status).toBe('needs-you');
  });

  it('a rejected plan approval fails that cell', () => {
    id = 0;
    const lane = buildSwimlane(STANDARD, [ev('awaiting_approval', { kind: 'plan' }), ev('approval', { kind: 'plan', approved: false })]);
    expect(cellOf(lane, 'you', 'approve-plan').status).toBe('fail');
  });
});

describe('cellLabel / cellNote (B-103: a cell in words)', () => {
  const step = (id: string) => STANDARD.find((s) => s.id === id)!;
  it('names every state, with the loop count where the step looped', () => {
    expect(['pending', 'next', 'running', 'done', 'fail', 'needs-you', 'skipped', 'none'].map((status) => cellLabel({ status: status as never, loops: 0 }))).toEqual(['TO DO', 'NEXT', 'RUNNING', 'DONE', 'FAIL', 'NEEDS YOU', 'SKIPPED', '']);
    expect(cellLabel({ status: 'running', loops: 2 })).toBe('RUNNING ↺2');
    expect(cellLabel({ status: 'skipped', loops: 1 })).toBe('SKIPPED');
  });
  it('a Jev cell says whether Jev answered, the fallback rule did, or the call failed', () => {
    expect(cellLabel({ status: 'done', loops: 0 }, 'jev')).toBe('ANSWERED');
    expect(cellLabel({ status: 'done', loops: 0, fallback: true }, 'jev')).toBe('FALLBACK');
    expect(cellLabel({ status: 'fail', loops: 0, fallback: true }, 'jev')).toBe('ERROR');
    id = 0;
    const fallback = buildSwimlane(STANDARD, [ev('flow_selected', { choice: { source: 'fallback' } })]);
    expect(cellOf(fallback, 'jev', 'plan')).toMatchObject({ status: 'done', fallback: true, detail: '1 call, 1 fallback' });
    const answered = buildSwimlane(STANDARD, [ev('flow_selected', { choice: { source: 'jev', confidence: 0.9 } })]);
    expect(cellOf(answered, 'jev', 'plan').fallback).toBeUndefined();
  });
  it('second line: gates of a gate step, what an approval asks or how it ended, the provider of an agent step', () => {
    expect(cellNote(step('g1'), { status: 'pending' })).toBe('quick, integrity');
    // D-176: a PR sent back for changes is not a rejected PR
    expect(cellNote({ kind: 'approval', point: 'pr' }, { status: 'fail', detail: 'changes requested' })).toBe('changes requested');
    expect(cellNote({ kind: 'approval', point: 'pr' }, { status: 'fail' })).toBe('PR rejected');
    expect(cellNote({ kind: 'gate', stage: 'g1' }, { status: 'done' })).toBe('');
    expect(cellNote({ id: 'verdict', kind: 'gate', gates: ['verdict'] }, { status: 'pending' })).toBe('');
    expect(cellNote(step('approve-plan'), { status: 'needs-you' })).toBe('approve the plan');
    expect(cellNote(step('approve-pr'), { status: 'pending' })).toBe('approve the PR');
    expect(cellNote(step('approve-pr'), { status: 'done' })).toBe('PR approved');
    expect(cellNote(step('approve-plan'), { status: 'fail' })).toBe('plan rejected');
    expect(cellNote(step('approve-plan'), { status: 'skipped' })).toBe('auto-approved');
    expect(cellNote(step('pr'), { status: 'pending' })).toBe('open the PR');
    expect(cellNote(step('pr'), { status: 'done' })).toBe('PR opened');
    expect(cellNote(step('implement'), { status: 'running', detail: 'claude' })).toBe('claude');
    expect(cellNote(step('implement'), { status: 'pending' })).toBe('');
    expect(cellNote(step('implement'), { status: 'none' })).toBe('');
  });
});

describe('buildSwimlane: bugfix flow (repro / fix)', () => {
  it('walks repro -> must-fail -> fix -> checks and loops fix on a failing check', () => {
    id = 0;
    const events = [
      state('IMPLEMENTING', 1),
      prompt('implement', 1),
      state('G1', 1),
      gate('g1', 'pass', 1), // must-fail passes (the repro fails as it should)
      state('IMPLEMENTING', 1),
      prompt('implement', 1),
      state('G1', 1),
      gate('g1', 'fail', 1),
    ];
    const lane = buildSwimlane(BUGFIX, events);
    expect(cellOf(lane, 'implementer', 'repro').status).toBe('done');
    expect(cellOf(lane, 'orchestrator', 'must-fail')).toMatchObject({ status: 'done', loops: 0 });
    expect(cellOf(lane, 'implementer', 'fix').status).toBe('done');
    expect(cellOf(lane, 'orchestrator', 'checks')).toMatchObject({ status: 'fail', loops: 1 });
    expect(cellOf(lane, 'implementer', 'fix')).toMatchObject({ next: true });
  });

  it('a failing must-fail goes back to repro, not fix', () => {
    id = 0;
    const lane = buildSwimlane(BUGFIX, [state('IMPLEMENTING', 1), prompt('implement', 1), state('G1', 1), gate('g1', 'fail', 1)]);
    expect(cellOf(lane, 'orchestrator', 'must-fail')).toMatchObject({ status: 'fail', loops: 1 });
    expect(cellOf(lane, 'implementer', 'repro').next).toBe(true);
    expect(cellOf(lane, 'implementer', 'fix').next).toBe(false);
  });

  it('two writing steps in a row share one IMPLEMENTING state', () => {
    id = 0;
    const steps: SwimStep[] = [
      { id: 'repro', kind: 'repro' },
      { id: 'fix', kind: 'fix' },
      { id: 'pr', kind: 'pr' },
    ];
    const lane = buildSwimlane(steps, [state('IMPLEMENTING', 1), prompt('implement', 1), prompt('implement', 1)]);
    expect(cellOf(lane, 'implementer', 'repro').status).toBe('done');
    expect(cellOf(lane, 'implementer', 'fix').status).toBe('running');
  });
});

describe('buildSwimlane: agents', () => {
  it('a step with `agent` gets its own row, and an agent_prompt agent field moves the cell', () => {
    id = 0;
    const steps: SwimStep[] = [
      { id: 'implement', kind: 'implement', agent: 'coder' },
      { id: 'review', kind: 'review' },
    ];
    const lane = buildSwimlane(steps, [state('IMPLEMENTING', 1), prompt('implement', 1)]);
    expect(lane.rows.map((r) => r.key)).toEqual(['coder', 'reviewer', 'jev']);
    const named = buildSwimlane([{ id: 'implement', kind: 'implement' }], [state('IMPLEMENTING', 1), ev('agent_prompt', { role: 'implementer', providerId: 'claude', phase: 'implement', iteration: 1, agent: 'senior' })]);
    expect(named.rows.map((r) => r.key)).toEqual(['senior', 'jev']);
    expect(cellOf(named, 'senior', 'implement').detail).toBe('claude');
  });
});

describe('buildSwimlane: Jev stats', () => {
  it('counts calls and fallbacks and compares the last confidence with 0.8', () => {
    id = 0;
    const events = [
      ev('skill_selected', { auto: true, choice: { skill: 'x', source: 'jev', confidence: 0.93 } }, 'jev'),
      ev('flow_selected', { choice: { flow: 'bugfix', source: 'jev', confidence: 0.85 } }, 'jev'),
      ev('finding_check', { resolution: { resolved: false, source: 'fallback' } }),
      ev('finding_check', { resolution: { resolved: true, source: 'jev', confidence: 0.7 } }, 'jev'),
    ];
    const lane = buildSwimlane(STANDARD, events);
    expect(lane.jev).toEqual({ calls: 4, fallbacks: 1, lastConfidence: 0.7, threshold: 0.8, belowThreshold: true });
    expect(jevText(lane.jev)).toBe('4 calls · 1 fallback · confidence 0.70 < 0.8');
    expect(cellOf(lane, 'jev', 'plan')).toMatchObject({ status: 'done', runs: 2 });
    expect(cellOf(lane, 'jev', 'review')).toMatchObject({ status: 'done', runs: 2 });
  });

  it('a chooseFlow error is a fallback call; a skill given by the user is not a call', () => {
    id = 0;
    const lane = buildSwimlane(STANDARD, [ev('skill_selected', { auto: false, choice: undefined }), ev('decider_error', { call: 'chooseFlow' })]);
    expect(lane.jev).toMatchObject({ calls: 1, fallbacks: 1, lastConfidence: null, belowThreshold: null });
    expect(cellOf(lane, 'jev', 'plan').status).toBe('fail');
    expect(jevText(lane.jev)).toContain('n/a');
  });

  it('no Jev events: zero calls', () => {
    id = 0;
    expect(buildSwimlane(STANDARD, passRound()).jev).toMatchObject({ calls: 0, fallbacks: 0 });
  });
});

describe('helpers', () => {
  it('derives the gate stage of a step', () => {
    expect(swimGateStage({ kind: 'gate', gates: ['verdict'] })).toBe('g3');
    expect(swimGateStage({ kind: 'gate', gates: [{ name: 'diff-size' }] })).toBe('g4');
    expect(swimGateStage({ kind: 'gate', stage: 'g2' })).toBe('g2');
    expect(swimGateStage({ kind: 'review' })).toBeUndefined();
  });

  it('takes the full gate_results payload (results list) as well as the reduced one', () => {
    id = 0;
    const lane = buildSwimlane(STANDARD, [ev('gate_results', { stage: 'g1', iteration: 1, attempt: 1, results: [{ status: 'pass' }, { status: 'fail' }] })]);
    expect(cellOf(lane, 'orchestrator', 'g1').status).toBe('fail');
    const review = buildSwimlane(STANDARD, [ev('review', { iteration: 1, attempt: 1, review: { verdict: 'pass' } })]);
    expect(cellOf(review, 'reviewer', 'review').status).toBe('done');
  });

  it('latestHandoff reads the newest handoff event of the task, empty when none', () => {
    expect(latestHandoff([], 't1')).toBeNull();
    const events = [
      { kind: 'handoff', taskIds: ['t1', 't2'], payload: { summary: 'old' } },
      { kind: 'overlap', taskIds: ['t1'], payload: {} },
      { kind: 'handoff', taskIds: ['t1'], payload: { message: 'API ready for #2' } },
      { kind: 'handoff', taskIds: ['t9'], payload: { message: 'other' } },
    ];
    expect(latestHandoff(events, 't1')).toBe('API ready for #2');
    expect(latestHandoff([{ kind: 'handoff', taskIds: ['t1'], payload: null }], 't1')).toBe('handoff');
  });

  it('stepsFromFlowDef parses an override definition and tolerates garbage', () => {
    expect(stepsFromFlowDef(JSON.stringify({ name: 'x', steps: [{ id: 'a', kind: 'plan' }] }))).toEqual([{ id: 'a', kind: 'plan' }]);
    expect(stepsFromFlowDef('not json')).toBeUndefined();
    expect(stepsFromFlowDef(null)).toBeUndefined();
  });
});
