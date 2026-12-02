import { describe, expect, it } from 'vitest';
import { agentSummary, flowAgentsView, flowAgentWarnings, rosterOf, stepAgentNames, type RosterAgent } from './agents';
import { PROVIDER_IDS, PROVIDER_LABEL, providersFor } from './agentDefaults';
import type { FlowStepWire } from './flow';

const ROSTER: RosterAgent[] = [
  { name: 'tester', provider: 'claude', access: 'write', allow_write: ['tests/**'], source: 'default' },
  { name: 'builder', provider: 'claude', access: 'write', source: 'default' },
  { name: 'implementer', provider: 'claude', model: 'claude-sonnet-5', access: 'write', source: 'default' },
  { name: 'reviewer', provider: 'codex', access: 'read', source: 'default' },
  { name: 'sec', provider: 'copilot', model: 'gpt-5.2', access: 'read', source: 'project' },
  { name: 'cl', provider: 'claude', model: 'claude-sonnet-5', access: 'read', source: 'global' },
  { name: 'cl2', provider: 'claude', access: 'read', source: 'global' },
];

const BUGFIX: FlowStepWire[] = [
  { id: 'repro', kind: 'repro', agent: 'tester' },
  { id: 'must-fail', kind: 'gate', stage: 'g1' },
  { id: 'fix', kind: 'fix', agent: 'builder' },
  { id: 'review', kind: 'review' },
];

describe('flowAgentsView (B-070)', () => {
  it('lists the agent of each step that names one, with the roster entry', () => {
    const v = flowAgentsView(BUGFIX, ROSTER);
    expect(v.map((s) => [s.stepId, s.agents.map((a) => a.name)])).toEqual([['repro', ['tester']], ['fix', ['builder']]]);
    expect(v[0]!.agents[0]!.summary).toBe('claude · default model · write (tests/**)');
    expect(v[0]!.agents[0]!.agent?.source).toBe('default');
  });

  it('shows the reviewers and the merge rule of a review step', () => {
    const steps: FlowStepWire[] = [{ id: 'review', kind: 'review', agents: ['reviewer', 'sec'], merge: 'majority' }, { id: 'r2', kind: 'review', agents: ['sec'] }];
    const v = flowAgentsView(steps, ROSTER);
    expect(v[0]).toMatchObject({ merge: 'majority' });
    expect(v[0]!.agents.map((a) => a.summary)).toEqual(['codex · default model · read-only', 'copilot · gpt-5.2 · read-only']);
    expect(v[1]!.merge).toBe('all-pass');
  });

  it('marks an agent the roster does not have', () => {
    const v = flowAgentsView([{ id: 'fix', kind: 'fix', agent: 'ghost' }], ROSTER);
    expect(v[0]!.agents[0]).toMatchObject({ name: 'ghost', summary: 'not in the roster' });
    expect(v[0]!.agents[0]!.issue).toContain('unknown agent "ghost"');
  });
});

describe('flowAgentWarnings (B-070)', () => {
  it('flags an unknown agent and a read-only provider on a writing step (the server answers 400)', () => {
    const w = flowAgentWarnings([{ id: 'fix', kind: 'fix', agent: 'ghost' }, { id: 'impl', kind: 'implement', agent: 'sec' }], ROSTER);
    expect(w.map((x) => [x.kind, x.stepId, x.agent])).toEqual([['unknown', 'fix', 'ghost'], ['unsupported', 'impl', 'sec']]);
  });

  it('warns when a reviewer uses the same model as the writing agent', () => {
    const w = flowAgentWarnings([{ id: 'implement', kind: 'implement' }, { id: 'review', kind: 'review', agents: ['cl', 'sec'] }], ROSTER);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ kind: 'same_model', agent: 'cl' });
    expect(w[0]!.message).toContain('claude-sonnet-5');
  });

  it('warns about the same provider when a model is not set, and about nothing for a different vendor or model', () => {
    const same = flowAgentWarnings([{ id: 'impl', kind: 'implement', agent: 'builder' }, { id: 'review', kind: 'review', agent: 'cl2' }], ROSTER);
    expect(same.map((x) => x.kind)).toEqual(['same_provider']);
    expect(flowAgentWarnings([{ id: 'impl', kind: 'implement' }, { id: 'review', kind: 'review', agents: ['reviewer', 'sec'] }], ROSTER)).toEqual([]);
    const modelsDiffer: RosterAgent[] = [{ ...ROSTER[2]!, model: 'a' }, { ...ROSTER[5]!, model: 'b' }];
    expect(flowAgentWarnings([{ id: 'impl', kind: 'implement' }, { id: 'review', kind: 'review', agent: 'cl' }], modelsDiffer)).toEqual([]);
  });

  it('has nothing to say about a flow without agents', () => {
    expect(flowAgentWarnings([{ id: 'implement', kind: 'implement' }, { id: 'review', kind: 'review' }], ROSTER)).toEqual([]);
  });
});

describe('agent helpers', () => {
  it('stepAgentNames, agentSummary, rosterOf', () => {
    expect(stepAgentNames({ agent: 'a' })).toEqual(['a']);
    expect(stepAgentNames({ agents: ['a', 'b'] })).toEqual(['a', 'b']);
    expect(stepAgentNames({})).toEqual([]);
    expect(agentSummary({ name: 'x', provider: 'claude', model: 'm', effort: 'high', access: 'read', source: 'default' })).toBe('claude · m · effort high · read-only');
    expect(rosterOf({ agents: [ROSTER[0], { nope: 1 }] })).toEqual([ROSTER[0]]);
    expect(rosterOf({ error: 'x' })).toEqual([]);
  });

  it('Settings provider list: every provider reviews, only Claude implements (D-146, Q15)', () => {
    expect(providersFor('reviewer')).toEqual(['claude', 'codex', 'copilot']);
    expect(providersFor('implementer')).toEqual(['claude']);
    expect(PROVIDER_LABEL.copilot).toBe('GitHub Copilot');
    expect(Object.keys(PROVIDER_LABEL)).toEqual([...PROVIDER_IDS]);
  });
});
