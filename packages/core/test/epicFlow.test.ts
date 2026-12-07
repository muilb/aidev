/**
 * B-110 (D-181): the flow chosen for an epic (a `kind: coordinator` task) is the flow of the sessions it creates.
 * A part of a split that names its own flow keeps it; an epic without a flow leaves its sessions as before.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { epicSessionFlow, fakeScenario, type Task } from '../src/index.js';
import { childLine } from '../src/orchestrator/coordinator.js';
import { coordinatePrompt } from '../src/orchestrator/prompts.js';
import { createHarness, type Harness } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.orchestrator.shutdown();
  h?.close();
  h = undefined;
});

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** An edited flow as the server stores it (`flow_def`): only the name matters to these tests. */
const EDITED = JSON.stringify({ name: 'my-quick', description: 'edited', steps: [] });

/** The epic is created in the store (not started), so nothing but the split's sessions runs. */
function setup(flow: { flow?: string; flowDef?: string } = {}) {
  h = createHarness({ provider: fakeScenario('pass'), config: { maxParallel: 3, maxPerProject: 3 } });
  const coordinator = h.tasks.create({ projectId: h.project.id, description: 'epic', kind: 'coordinator', approvePlan: true, ...flow });
  const approve = (tasks: unknown[]) => {
    h!.orchestrator.approveProposal(h!.proposals.create({ coordinatorTaskId: coordinator.id, kind: 'split', payload: { tasks } }).id);
    return h!.orchestrator.children(coordinator.id).sort((a, b) => a.seq - b.seq);
  };
  return { h, coordinator, approve };
}
const flowOf = (t: Task | undefined) => ({ flow: t?.flow ?? null, flowDef: t?.flowDef ?? null });

describe('sessions of an epic run the flow chosen for the epic', () => {
  it('a part without a flow takes the epic flow; a part that names one keeps its own', () => {
    const { approve } = setup({ flow: 'quick' });
    const [a, b] = approve([
      { key: 'a', description: 'part a' },
      { key: 'b', description: 'part b', flow: 'bugfix', dependsOn: ['a'] },
    ]);
    expect(flowOf(a)).toEqual({ flow: 'quick', flowDef: null });
    expect(flowOf(b)).toEqual({ flow: 'bugfix', flowDef: null });
  });

  it('an edited flow of the epic is copied to the parts; a part that names a flow does not get the definition', () => {
    const { approve } = setup({ flowDef: EDITED });
    const [a, b] = approve([
      { key: 'a', description: 'part a' },
      { key: 'b', description: 'part b', flow: 'quick', dependsOn: ['a'] },
    ]);
    expect(flowOf(a)).toEqual({ flow: null, flowDef: EDITED });
    expect(flowOf(b)).toEqual({ flow: 'quick', flowDef: null });
  });

  it('an epic without a flow: the parts are created as before (no flow stored unless the part names one)', () => {
    const { approve } = setup();
    const [a, b] = approve([
      { key: 'a', description: 'part a' },
      { key: 'b', description: 'part b', flow: 'quick', dependsOn: ['a'] },
    ]);
    expect(flowOf(a)).toEqual({ flow: null, flowDef: null });
    expect(flowOf(b)).toEqual({ flow: 'quick', flowDef: null });
  });

  it('the session really runs that flow: no flow is chosen for it at run time', async () => {
    const { h, approve } = setup({ flow: 'quick' });
    const [a] = approve([{ key: 'a', description: 'part a' }]);
    await until(() => h.events.some((e) => e.type === 'agent_prompt' && e.taskId === a!.id));
    // `quick` has no plan step: the first turn of the session is an implement turn, and the Decider was not asked.
    expect(h.events.find((e) => e.type === 'agent_prompt' && e.taskId === a!.id)).toMatchObject({ phase: 'implement' });
    expect(h.events.some((e) => e.type === 'flow_selected' && e.taskId === a!.id)).toBe(false);
    expect(h.tasks.get(a!.id)!.flow).toBe('quick');
  });
});

describe('the coordinator is told the flow of its sessions', () => {
  const base = { epic: 'Epic: notes page', turn: 1, maxTurns: 5, children: [], proposals: [] };

  it('the prompt names the flow and asks to leave "flow" out of the parts; without one the prompt is unchanged', () => {
    const withFlow = coordinatePrompt({ ...base, sessionFlow: 'test-first' });
    expect(withFlow).toContain('## Flow of the sessions\nThe user chose the flow "test-first" for the sessions of this epic');
    expect(withFlow).toContain('Leave "flow" out of the parts');
    expect(withFlow.indexOf('## Flow of the sessions')).toBeGreaterThan(withFlow.indexOf('## Epic'));
    expect(withFlow.replace(/## Flow of the sessions\n[^\n]*\n\n/, '')).toBe(coordinatePrompt(base));
    expect(coordinatePrompt(base)).not.toContain('Flow of the sessions');
  });

  it('a running coordinator gets the line in its turn prompt', async () => {
    h = createHarness({ provider: fakeScenario('pass'), config: { maxParallel: 3, maxPerProject: 3 } });
    const c = h.orchestrator.createTask({ projectId: h.project.id, description: 'Epic: add a greeting API', kind: 'coordinator', approvePlan: true, flow: 'quick' });
    await until(() => h!.tasks.get(c.id)!.state === 'AWAITING_PLAN_APPROVAL');
    expect(h.implementer.calls[0]).toMatchObject({ phase: 'coordinate' });
    expect(h.implementer.calls[0]!.prompt).toContain('The user chose the flow "quick" for the sessions of this epic');
    // The epic's own run loads no flow and its stored flow is untouched.
    expect(h.tasks.get(c.id)).toMatchObject({ flow: 'quick', flowDef: null });
  });

  it('epicSessionFlow: the name, the name inside an edited definition, or nothing', () => {
    expect(epicSessionFlow({ flow: 'test-first', flowDef: null })).toBe('test-first');
    expect(epicSessionFlow({ flow: null, flowDef: EDITED })).toBe('my-quick');
    expect(epicSessionFlow({ flow: null, flowDef: '{broken' })).toBe('custom');
    expect(epicSessionFlow({ flow: null, flowDef: null })).toBeUndefined();
  });
});

describe('B-111: the coordinator is told why a session failed', () => {
  it('a failed session carries the harness reason (one line, capped); other states carry none', () => {
    h = createHarness({ provider: fakeScenario('pass') });
    const t = h.tasks.create({ projectId: h.project.id, description: 'Set up the notes page\nmore text' });
    const failed = { ...t, state: 'FAILED' as const, endReason: 'config_error' as const, endDetail: 'invalid flow: test-first:\n  (root): unknown flow "test-first" (known: quick, standard)' };
    const line = childLine(failed, []);
    expect(line).toContain('state=FAILED end=config_error');
    expect(line).toContain('why="invalid flow: test-first: (root): unknown flow \\"test-first\\" (known: quick, standard)"');
    expect(line.endsWith('— Set up the notes page')).toBe(true);
    expect(childLine({ ...failed, endDetail: 'x'.repeat(900) }, [])).toContain(`why="${'x'.repeat(400)}"`);
    expect(childLine({ ...failed, state: 'STOPPED' as const }, [])).not.toContain('why=');
    expect(childLine({ ...failed, endDetail: null }, [])).not.toContain('why=');
    expect(childLine(t, [])).not.toContain('why=');
  });
});
