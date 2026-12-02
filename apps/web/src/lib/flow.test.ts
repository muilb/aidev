import { describe, expect, it } from 'vitest';
import { applyEvent, emptyTimeline } from './timeline';
import { flowChips, flowPayload, flowWarnings, issueStepIndex, issuesOf, mapIssues, suggestedFlow, type FlowStepWire, type FlowWire } from './flow';

const quick: FlowStepWire[] = [
  { id: 'implement', kind: 'implement' },
  { id: 'g1', kind: 'gate', stage: 'g1', gates: ['quick', 'integrity'], on_fail: 'implement' },
  { id: 'review', kind: 'review', on_fail: 'implement' },
  { id: 'verdict', kind: 'gate', stage: 'g3', gates: ['verdict'], on_fail: 'fail' },
  { id: 'approve-pr', kind: 'approval', point: 'pr' },
  { id: 'pr', kind: 'pr' },
];

describe('flowChips', () => {
  it('turns steps into chips with gates, approval points and back arrows', () => {
    const c = flowChips(quick);
    expect(c.map((x) => x.label)).toEqual(['Implement', 'Gate g1', 'Review', 'Gate g3', 'Approval: pr', 'PR']);
    expect(c[1]).toMatchObject({ detail: 'quick, integrity', backTo: 'implement', failEnds: false });
    expect(c[2]).toMatchObject({ backTo: 'implement' });
    expect(c[3]).toMatchObject({ failEnds: true });
    expect(c[3].backTo).toBeUndefined();
    expect(c[0]).toMatchObject({ failEnds: false });
  });
  it('treats a missing on_fail of a gate as ending the task', () => {
    expect(flowChips([{ id: 'g', kind: 'gate', stage: 'g1', gates: ['x'] }])[0].failEnds).toBe(true);
  });
});

describe('issues', () => {
  it('reads the step index of a path', () => {
    expect(issueStepIndex('steps.3.on_fail')).toBe(3);
    expect(issueStepIndex('steps.12')).toBe(12);
    expect(issueStepIndex('name')).toBeUndefined();
    expect(issueStepIndex('steps')).toBeUndefined();
  });
  it('maps issues to their step, the rest is general', () => {
    const m = mapIssues([
      { file: 'f', path: 'steps.1.on_fail', message: 'unknown step "x"' },
      { file: 'f', path: 'steps.1.gates.0', message: 'unknown gate' },
      { file: 'f', path: '', message: 'no steps' },
    ]);
    expect(m.byStep.get(1)).toEqual(['steps.1.on_fail: unknown step "x"', 'steps.1.gates.0: unknown gate']);
    expect(m.general).toEqual(['no steps']);
  });
  it('extracts issues of an error body defensively', () => {
    expect(issuesOf({ error: 'x', issues: [{ file: 'a', path: 'steps.0', message: 'm' }, 5] })).toEqual([{ file: 'a', path: 'steps.0', message: 'm' }]);
    expect(issuesOf(undefined)).toEqual([]);
    expect(issuesOf({ issues: 'no' })).toEqual([]);
  });
  it('formats load errors as warnings', () => {
    expect(flowWarnings([{ file: '/x/a.yaml', path: 'steps.2.kind', message: 'bad' }])).toEqual(['/x/a.yaml steps.2.kind: bad']);
  });
});

describe('selection', () => {
  const flows: FlowWire[] = [
    { name: 'standard', description: '', source: 'builtin', steps: [] },
    { name: 'quick', description: '', source: 'builtin', steps: [] },
  ];
  it('Auto sends no flow', () => {
    expect(flowPayload('auto')).toEqual({});
    expect(flowPayload('quick')).toEqual({ flow: 'quick' });
  });
  it('suggests the skill default only when it exists', () => {
    expect(suggestedFlow({ defaultFlow: 'quick' }, flows)).toBe('quick');
    expect(suggestedFlow({ defaultFlow: 'nope' }, flows)).toBeUndefined();
    expect(suggestedFlow(undefined, flows)).toBeUndefined();
  });
});

describe('timeline flow_selected', () => {
  it('shows one info line', () => {
    const m = applyEvent(emptyTimeline, { id: 1, ts: '2026-01-01T00:00:00.000Z', type: 'flow_selected', data: { flow: 'quick', choice: { flow: 'quick', source: 'jev' } } });
    const items = m.sections.flatMap((s) => s.items);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'info', title: 'Flow: quick (decider)' });
  });
});
