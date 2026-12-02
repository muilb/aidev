import { describe, expect, it } from 'vitest';
import { agentOptions, hasAgentField, setReviewMerge, setStepAgent, toggleReviewAgent, validateDraft, type FlowDraft } from './flow';

const FLOW: FlowDraft = {
  name: 'f',
  description: 'd',
  steps: [
    { id: 'plan', kind: 'plan' },
    { id: 'plan-gate', kind: 'gate', gates: ['plan'], on_fail: 'fail' },
    { id: 'implement', kind: 'implement' },
    { id: 'g1', kind: 'gate', stage: 'g1', gates: ['quick'], on_fail: 'implement' },
    { id: 'review', kind: 'review', on_fail: 'implement' },
    { id: 'verdict', kind: 'gate', gates: ['verdict'], on_fail: 'implement' },
    { id: 'approve-pr', kind: 'approval', point: 'pr' },
    { id: 'pr', kind: 'pr' },
  ],
};
const REVIEW = 4;
const paths = (f: FlowDraft) => validateDraft(f).map((i) => i.path);

describe('flow editor agents (B-070)', () => {
  it('sets and clears the agent of a plan / writing / review step, and ignores other kinds', () => {
    const a = setStepAgent(FLOW, 2, 'builder');
    expect(a.steps[2]!.agent).toBe('builder');
    expect(setStepAgent(a, 2, undefined).steps[2]).not.toHaveProperty('agent');
    expect(setStepAgent(FLOW, 0, 'p').steps[0]!.agent).toBe('p');
    expect(setStepAgent(FLOW, 3, 'x')).toBe(FLOW);
    expect(hasAgentField('gate')).toBe(false);
    expect(hasAgentField('fix')).toBe(true);
  });

  it('toggles reviewers: the first replaces `agent`, the last removed drops `merge`', () => {
    let f = setStepAgent(FLOW, REVIEW, 'reviewer');
    f = toggleReviewAgent(f, REVIEW, 'a', true);
    expect(f.steps[REVIEW]).toMatchObject({ agents: ['a'] });
    expect(f.steps[REVIEW]).not.toHaveProperty('agent');
    f = toggleReviewAgent(f, REVIEW, 'b', true);
    f = setReviewMerge(f, REVIEW, 'majority');
    expect(f.steps[REVIEW]).toMatchObject({ agents: ['a', 'b'], merge: 'majority' });
    expect(paths(f)).toEqual([]);
    f = toggleReviewAgent(toggleReviewAgent(f, REVIEW, 'a', false), REVIEW, 'b', false);
    expect(f.steps[REVIEW]).not.toHaveProperty('agents');
    expect(f.steps[REVIEW]).not.toHaveProperty('merge');
  });

  it('choosing one agent drops the several reviewers; merge needs agents', () => {
    const f = toggleReviewAgent(FLOW, REVIEW, 'a', true);
    const one = setStepAgent(f, REVIEW, 'z');
    expect(one.steps[REVIEW]).toMatchObject({ agent: 'z' });
    expect(one.steps[REVIEW]).not.toHaveProperty('agents');
    expect(setReviewMerge(FLOW, REVIEW, 'majority')).toBe(FLOW);
  });

  it('validates agents and merge with the D-152 paths', () => {
    const bad: FlowDraft = { ...FLOW, steps: FLOW.steps.map((s, i) => (i === REVIEW ? { ...s, agent: 'a', agents: ['a', 'a'] } : s)) };
    expect(paths(bad)).toContain('steps.4.agents');
    expect(paths(bad)).toContain('steps.4.agents.1');
    const merge: FlowDraft = { ...FLOW, steps: FLOW.steps.map((s, i) => (i === REVIEW ? { ...s, merge: 'majority' } : s)) };
    expect(paths(merge)).toEqual(['steps.4.merge']);
  });

  it('agentOptions offers the roster plus names the step has that the roster lacks', () => {
    expect(agentOptions(['a', 'b'], ['b', 'zz'])).toEqual([{ name: 'a', known: true }, { name: 'b', known: true }, { name: 'zz', known: false }]);
  });
});
