import { describe, expect, it } from 'vitest';
import { applyEvent, emptyTimeline } from './timeline';
import { addStep, changeKind, draftFrom, flowBody, flowChips, kindAndFlowBody, flowPayload, flowToYaml, flowWarnings, gatesFromText, gatesToText, issueStepIndex, issuesOf, mapIssues, moveStep, needsNoReviewSwitch, onFailOptions, patchStep, removeStep, suggestedFlow, uncommittedWarnings, validateDraft, withoutReview, type FlowDraft, type FlowStepWire, type FlowWire } from './flow';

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

// ----------------------------------------------------------------------------------------------------- B-056: the editor

/** The built-in `standard` flow, as GET /api/flows/standard returns it. */
const STANDARD: FlowDraft = {
  name: 'standard',
  description: 'Plan, implement, gates, model review, then PR (SPEC §4)',
  steps: [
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
  ],
};
const paths = (f: FlowDraft, allow = false) => validateDraft(f, { allowFlowsWithoutReview: allow }).map((i) => i.path);
const ids = (f: FlowDraft) => f.steps.map((s) => s.id);

describe('editing operations', () => {
  it('draftFrom copies and renames, leaving the original alone', () => {
    const d = draftFrom(STANDARD);
    expect(d.name).toBe('standard-custom');
    d.steps[0]!.id = 'x';
    expect(STANDARD.steps[0]!.id).toBe('plan');
  });
  it('add: before a trailing pr step by default, at an index when given, with fresh ids', () => {
    const a = addStep(STANDARD, 'gate');
    expect(ids(a).slice(-3)).toEqual(['approve-pr', 'gate', 'pr']);
    expect(a.steps[a.steps.length - 2]).toMatchObject({ kind: 'gate', stage: 'g1', gates: ['quick'], on_fail: 'fail' });
    const b = addStep(a, 'gate');
    expect(ids(b)).toContain('gate-2');
    expect(addStep(STANDARD, 'review', 0).steps[0]).toMatchObject({ id: 'review-2', kind: 'review' });
  });
  it('remove: later references to the step fall back to fail', () => {
    const r = removeStep(STANDARD, 3);
    expect(ids(r)).not.toContain('implement');
    expect(r.steps.find((s) => s.id === 'g1')!.on_fail).toBe('fail');
    expect(removeStep(STANDARD, 99)).toBe(STANDARD);
  });
  it('move up and down, a no-op at the ends', () => {
    const up = moveStep(STANDARD, 5, -1);
    expect(ids(up).slice(4, 6)).toEqual(['g2', 'g1']);
    expect(ids(moveStep(up, 4, 1)).slice(4, 6)).toEqual(['g1', 'g2']);
    expect(moveStep(STANDARD, 0, -1)).toBe(STANDARD);
    expect(moveStep(STANDARD, STANDARD.steps.length - 1, 1)).toBe(STANDARD);
  });
  it('patch: renaming an id follows on_fail; undefined removes a field', () => {
    const r = patchStep(STANDARD, 3, { id: 'impl' });
    expect(r.steps.find((s) => s.id === 'g1')!.on_fail).toBe('impl');
    expect(r.steps.find((s) => s.id === 'review')!.on_fail).toBe('impl');
    const t = patchStep(patchStep(STANDARD, 3, { prompt: 'be careful' }), 3, { prompt: undefined });
    expect('prompt' in t.steps[3]!).toBe(false);
  });
  it('on_fail options: fail and the steps before', () => {
    expect(onFailOptions(STANDARD, 4)).toEqual(['fail', 'plan', 'plan-gate', 'approve-plan', 'implement']);
    expect(onFailOptions(STANDARD, 0)).toEqual(['fail']);
  });
  it('changeKind keeps the id and gives the new kind its fields', () => {
    const r = changeKind(STANDARD, 6, 'gate');
    expect(r.steps[6]).toEqual({ id: 'review', kind: 'gate', stage: 'g1', gates: ['quick'], on_fail: 'fail' });
    const back = changeKind(STANDARD, 4, 'approval');
    expect(back.steps[4]).toEqual({ id: 'g1', kind: 'approval', point: 'pr' });
  });
  it('gate text round-trips, keeping the `with` of an inline built-in', () => {
    const gates = ['quick', { name: 'size', use: 'builtin/diff-size', with: { max: 5 } }];
    expect(gatesToText(gates)).toBe('quick, size=builtin/diff-size');
    expect(gatesFromText('quick,  size=builtin/diff-size, ,', gates)).toEqual(gates);
    expect(gatesFromText('size=builtin/other', gates)).toEqual([{ name: 'size', use: 'builtin/other' }]);
  });
});

describe('validateDraft (D-123, same rules as the server)', () => {
  it('accepts standard as it is', () => {
    expect(validateDraft(STANDARD)).toEqual([]);
  });
  it('shape: name, description, ids, gates, stage, point, allow_write, max_iterations', () => {
    expect(paths({ ...STANDARD, name: 'Bad Name', description: ' ', max_iterations: 0 })).toEqual(['name', 'description', 'max_iterations']);
    const f = patchStep(patchStep(patchStep(STANDARD, 4, { gates: [] }), 2, { point: 'x' as never }), 3, { allow_write: [''] });
    expect(paths(patchStep(f, 0, { id: 'Plan!' }))).toEqual(['steps.0.id', 'steps.2.point', 'steps.3.allow_write.0', 'steps.4.gates']);
    expect(paths(patchStep(STANDARD, 4, { stage: 'g3' as never }))).toEqual(['steps.4.stage']);
    expect(paths({ ...STANDARD, steps: [] })).toEqual(['steps']);
  });
  it('unique ids', () => {
    expect(paths(patchStep(STANDARD, 5, { id: 'g1' }))).toContain('steps.5.id');
  });
  it('on_fail: unknown, forward and loops without implement', () => {
    expect(paths(patchStep(STANDARD, 4, { on_fail: 'nope' }))).toEqual(['steps.4.on_fail']);
    expect(paths(patchStep(STANDARD, 4, { on_fail: 'review' }))).toEqual(['steps.4.on_fail']);
    expect(paths(patchStep(STANDARD, 4, { on_fail: 'g1' }))).toEqual(['steps.4.on_fail']);
    expect(paths(patchStep(STANDARD, 4, { on_fail: 'plan' }))).toEqual([]);
  });
  it('plan: single, before implement, followed by the plan gate, which cannot loop', () => {
    expect(paths(addStep(STANDARD, 'plan', 5))).toContain('steps.5.kind');
    expect(paths(removeStep(STANDARD, 1))).toContain('steps.0');
    expect(paths(patchStep(STANDARD, 1, { on_fail: 'plan' }))).toContain('steps.1.on_fail');
  });
  it('internal gates: alone, no stage; verdict needs a review; plan gate follows plan', () => {
    expect(paths(patchStep(STANDARD, 7, { gates: ['verdict', 'full'] }))).toContain('steps.7.gates');
    expect(paths(patchStep(STANDARD, 7, { stage: 'g1' }))).toContain('steps.7.stage');
    expect(paths(removeStep(STANDARD, 6))).toContain('steps.6.gates'); // verdict is now at 6
  });
  it('approvals: one per point, in place', () => {
    expect(paths(patchStep(STANDARD, 9, { point: 'plan' }))).toContain('steps.9.point');
    expect(paths(moveStep(STANDARD, 9, -1))).toContain('steps.8.point');
  });
  it('pr: exactly one, last, after a gate and a review', () => {
    expect(paths(removeStep(STANDARD, 10))).toContain('steps');
    expect(paths(addStep(STANDARD, 'pr', 4))).toContain('steps.4.kind');
    expect(paths(moveStep(STANDARD, 10, -1))).toContain('steps.9.kind');
    const noReview = removeStep(removeStep(STANDARD, 7), 6); // review + verdict gone, no `review: none`
    expect(paths(noReview)).toEqual(['steps.8.kind']);
    const noGate = { ...STANDARD, steps: STANDARD.steps.filter((s) => !['g1', 'g2', 'verdict', 'diff-size'].includes(s.id)) };
    expect(paths(noGate)).toContain('steps.6.kind');
  });
  it('review: none needs the Settings switch and no review step', () => {
    const none = withoutReview(STANDARD);
    expect(none.review).toBe('none');
    expect(ids(none)).toEqual(['plan', 'plan-gate', 'approve-plan', 'implement', 'g1', 'g2', 'diff-size', 'approve-pr', 'pr']);
    expect(paths(none, false)).toEqual(['review']);
    expect(paths(none, true)).toEqual([]);
    expect(paths({ ...STANDARD, review: 'none' }, true)).toEqual(['review']);
    expect(needsNoReviewSwitch(none, false)).toBe(true);
    expect(needsNoReviewSwitch(none, true)).toBe(false);
    expect(needsNoReviewSwitch(STANDARD, false)).toBe(false);
  });
});

describe('payloads', () => {
  it('B-111: says when the picked flow or its agents.yaml is not in the last commit', () => {
    const mine = { name: 'test-first', uncommitted: 'new' as const };
    expect(uncommittedWarnings(mine, false)).toEqual(['Flow "test-first" is not committed yet. A session runs on the last commit, so it cannot use this flow: commit the .aidev folder first.']);
    expect(uncommittedWarnings({ name: 'mine', uncommitted: 'changed' }, false)).toEqual(['Flow "mine" has changes that are not committed. A session runs the committed version.']);
    // agents.yaml only matters to a flow that names agents
    expect(uncommittedWarnings({ name: 'quick' }, false, 'new')).toEqual([]);
    expect(uncommittedWarnings({ name: 'quick' }, true, 'new')).toEqual(['.aidev/agents.yaml is not committed yet. A session runs on the last commit, so the agents of this flow may be missing: commit the .aidev folder first.']);
    expect(uncommittedWarnings(undefined, true, 'changed')).toEqual(['.aidev/agents.yaml has changes that are not committed. A session uses the committed version.']);
    expect(uncommittedWarnings(mine, true, 'new')).toHaveLength(2);
    // Auto, or everything committed: nothing
    expect(uncommittedWarnings(undefined, false)).toEqual([]);
    expect(uncommittedWarnings({ name: 'standard' }, true)).toEqual([]);
  });

  it('B-110: an epic sends the chosen flow too (the flow of its sessions); Auto sends none', () => {
    expect(kindAndFlowBody(true, undefined, 'test-first')).toEqual({ kind: 'coordinator', flow: 'test-first' });
    expect(kindAndFlowBody(true, undefined, 'auto')).toEqual({ kind: 'coordinator' });
    expect(kindAndFlowBody(true, STANDARD, 'standard')).toEqual({ kind: 'coordinator', flowOverride: STANDARD });
    expect(kindAndFlowBody(false, undefined, 'quick')).toEqual({ flow: 'quick' });
    expect(kindAndFlowBody(false, undefined, 'auto')).toEqual({});
  });

  it('flowBody sends the edit as flowOverride, else the picked flow', () => {
    expect(flowBody(undefined, 'auto')).toEqual({});
    expect(flowBody(undefined, 'quick')).toEqual({ flow: 'quick' });
    const body = flowBody(STANDARD, 'standard');
    expect(body.flow).toBeUndefined();
    expect(body.flowOverride).toEqual(STANDARD);
    expect(body.flowOverride).not.toBe(STANDARD);
  });
  it('flowToYaml writes one block per step with JSON scalars', () => {
    const y = flowToYaml({ name: 'mine', description: 'a: b', review: 'none', max_iterations: 3, steps: [{ id: 'g', kind: 'gate', gates: ['quick', { name: 'n', use: 'builtin/x' }], on_fail: 'fail' }, { id: 'pr', kind: 'pr' }] });
    expect(y).toBe(
      'name: "mine"\ndescription: "a: b"\nmax_iterations: 3\nreview: none\nsteps:\n  - id: "g"\n    kind: "gate"\n    gates: ["quick",{"name":"n","use":"builtin/x"}]\n    on_fail: "fail"\n  - id: "pr"\n    kind: "pr"\n',
    );
  });
});

describe('repro and fix steps (B-053)', () => {
  const tail: FlowDraft['steps'] = [
    { id: 'review', kind: 'review' },
    { id: 'verdict', kind: 'gate', gates: ['verdict'] },
    { id: 'approve-pr', kind: 'approval', point: 'pr' },
    { id: 'pr', kind: 'pr' },
  ];
  const flow = (steps: FlowDraft['steps']): FlowDraft => ({ name: 'bug', description: 'd', steps });

  it('are writing steps: a gate may loop back to them, and the chips are labelled', () => {
    const f = flow([{ id: 'repro', kind: 'repro' }, { id: 'must-fail', kind: 'gate', gates: ['quick'], on_fail: 'repro' }, { id: 'fix', kind: 'fix' }, { id: 'checks', kind: 'gate', gates: ['quick'], on_fail: 'fix' }, ...tail]);
    expect(validateDraft(f)).toEqual([]);
    expect(flowChips([{ id: 'repro', kind: 'repro' }, { id: 'fix', kind: 'fix' }]).map((c) => c.label)).toEqual(['Repro', 'Fix']);
  });

  it('a flow cannot start with a gate or review step (the task leaves CREATED into a plan or writing step)', () => {
    const f = flow([{ id: 'g', kind: 'gate', gates: ['quick'] }, { id: 'fix', kind: 'fix' }, ...tail]);
    expect(validateDraft(f).map((i) => i.path)).toContain('steps.0.kind');
  });

  it('changing the kind keeps agent and allow_write only where they fit', () => {
    const f = flow([{ id: 'a', kind: 'implement', agent: 'tester', allow_write: ['test/**'], prompt: 'p' }, ...tail]);
    const g = changeKind(f, 0, 'repro');
    expect(g.steps[0]).toEqual({ id: 'a', kind: 'repro', agent: 'tester' });
  });
});
