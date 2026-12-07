/**
 * B-115 (D-185): "Run again from the start". A FAILED or STOPPED session is not touched; a new session with the same settings
 * is created and takes its place: same epic, same dependencies, and the sessions that waited for the old one wait for the new
 * one. B-114: the coordinator's line of a session names its flow and, once it was run again, the session that replaced it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { RerunError, childLine, coordinatePrompt, fakeScenario, type FakeTurn, type OrchestratorEvent } from '../src/index.js';
import { createHarness, type Harness } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.orchestrator.shutdown();
  h?.close();
  h = undefined;
});

const pass = fakeScenario('pass').phases!;
/** Not a temporary error (B-112), so the turn is not retried: the session fails at once. */
const BROKEN: FakeTurn = { error: 'claude: API Error: 401 invalid x-api-key' };
const of = <T extends OrchestratorEvent['type']>(x: Harness, type: T, taskId: string) => x.events.filter((e): e is Extract<OrchestratorEvent, { type: T }> => e.type === type && e.taskId === taskId);
const code = (fn: () => unknown) => {
  try {
    fn();
    return 'ok';
  } catch (e) {
    return e instanceof RerunError ? e.code : `other: ${String(e)}`;
  }
};

/** The first plan turn fails, every later one works. */
function setup() {
  h = createHarness({ provider: { phases: { ...pass, plan: [BROKEN, ...Array.from({ length: 8 }, () => pass.plan as FakeTurn)] } as never } });
  return h;
}

describe('Orchestrator.rerun', () => {
  it('a failed session: a new session with the same settings runs to its PR; the old one stays as it was', async () => {
    const x = setup();
    const old = await x.run({ description: 'Add hello', approvePlan: false, maxIterations: 4, budgetCap: 90_000, flow: 'standard', implementerModel: 'm-impl', reviewerModel: 'm-rev' });
    expect(old).toMatchObject({ state: 'FAILED', endReason: 'agent_error', plan: null });
    expect(x.orchestrator.rerunCheck(old.id)).toBeNull();

    const created = x.orchestrator.rerun(old.id);
    expect(created.id).not.toBe(old.id);
    expect(created).toMatchObject({ rerunOf: old.id, seq: old.seq + 1, description: 'Add hello', approvePlan: false, maxIterations: 4, budgetCap: 90_000, flow: 'standard', implementerModel: 'm-impl', reviewerModel: 'm-rev', parentTaskId: null, kind: 'session' });
    await x.orchestrator.whenIdle();
    expect(x.tasks.get(created.id)).toMatchObject({ state: 'PR_CREATED' });
    // the old session: same state, same end, same history plus one line
    expect(x.tasks.get(old.id)).toMatchObject({ state: 'FAILED', endReason: 'agent_error', rerunOf: null });
    expect(of(x, 'task_rerun', old.id)).toEqual([expect.objectContaining({ by: created.id, bySeq: created.seq })]);
    expect(of(x, 'task_rerun_of', created.id)).toEqual([expect.objectContaining({ of: old.id, ofSeq: old.seq, moved: [] })]);
    expect(x.tasks.list({ rerunOf: old.id }).map((t) => t.id)).toEqual([created.id]);
  });

  it('only a failed or stopped session, and only once', async () => {
    const x = setup();
    const failed = await x.run();
    const done = await x.run();
    expect(done.state).toBe('PR_CREATED');
    expect(code(() => x.orchestrator.rerun('nope'))).toBe('not_found');
    expect(code(() => x.orchestrator.rerun(done.id))).toBe('finished');
    const epic = x.tasks.create({ projectId: x.project.id, description: 'an epic', kind: 'coordinator' });
    x.tasks.update(epic.id, { state: 'STOPPED' });
    expect(code(() => x.orchestrator.rerun(epic.id))).toBe('coordinator');
    const queued = x.tasks.create({ projectId: x.project.id, description: 'not started' });
    expect(code(() => x.orchestrator.rerun(queued.id))).toBe('not_ended');

    const again = x.orchestrator.rerun(failed.id);
    expect(x.orchestrator.rerunCheck(failed.id)).toBe('already_rerun');
    expect(() => x.orchestrator.rerun(failed.id)).toThrow(`was already run again as session #${again.seq}`);
    // nothing was created by the refused calls
    expect(x.tasks.list().filter((t) => t.rerunOf).map((t) => t.id)).toEqual([again.id]);
    await x.orchestrator.whenIdle();
  });

  it('in an epic: the new session keeps the parent and the dependencies, and the sessions that waited for the old one now wait for it', async () => {
    const x = setup();
    const epic = x.tasks.create({ projectId: x.project.id, description: 'an epic', kind: 'coordinator' });
    const base = await x.run({ description: 'base' }); // takes the broken plan turn
    expect(base.state).toBe('FAILED');
    const first = x.orchestrator.rerun(base.id);
    await x.orchestrator.whenIdle();
    expect(x.tasks.get(first.id)!.state).toBe('PR_CREATED');

    // a: fails (stopped here by the user before it starts would also do); b and c wait for a
    const a = x.orchestrator.createTask({ projectId: x.project.id, description: 'part a', parentTaskId: epic.id }, { dependsOn: [{ taskId: first.id, kind: 'after' }] });
    await x.orchestrator.whenIdle();
    x.tasks.update(a.id, { state: 'FAILED', endReason: 'agent_error', endDetail: 'boom' });
    const b = x.orchestrator.createTask({ projectId: x.project.id, description: 'part b', parentTaskId: epic.id }, { dependsOn: [{ taskId: a.id, kind: 'after' }] });
    const c = x.orchestrator.createTask({ projectId: x.project.id, description: 'part c', parentTaskId: epic.id }, { dependsOn: [{ taskId: a.id, kind: 'stack' }] });
    await x.orchestrator.whenIdle();
    expect([x.tasks.get(b.id)!.state, x.tasks.get(c.id)!.state]).toEqual(['CREATED', 'CREATED']);
    expect(x.orchestrator.waitingOn(b.id).map((w) => w.taskId)).toEqual([a.id]);

    const a2 = x.orchestrator.rerun(a.id);
    expect(a2).toMatchObject({ parentTaskId: epic.id, rerunOf: a.id, description: 'part a' });
    expect(x.orchestrator.dependencies(a2.id)).toEqual([{ dependsOn: first.id, kind: 'after' }]);
    expect(x.orchestrator.dependencies(b.id)).toEqual([{ dependsOn: a2.id, kind: 'after' }]);
    expect(x.orchestrator.dependencies(c.id)).toEqual([{ dependsOn: a2.id, kind: 'stack' }]);
    expect(of(x, 'task_rerun_of', a2.id)[0]!.moved).toEqual([{ taskId: b.id, seq: b.seq }, { taskId: c.id, seq: c.seq }]);
    // the waiting sessions start once the new session has its PR
    await x.orchestrator.whenIdle();
    expect([a2.id, b.id].map((id) => x.tasks.get(id)!.state)).toEqual(['PR_CREATED', 'PR_CREATED']);
    // c is stacked on the new session's branch and started too (how it ends is the fake scenario's business: the stacked
    // worktree already has the file the fake agent writes)
    expect(x.tasks.get(c.id)!.state).not.toBe('CREATED');
    expect(of(x, 'workspace_created', c.id)).toHaveLength(1);
    // the coordinator's children: the old session is still listed, marked as replaced
    const kids = x.orchestrator.children(epic.id);
    expect(kids.map((k) => k.id)).toEqual([a.id, b.id, c.id, a2.id]);
  });
});

describe('what the coordinator is told about a session (B-114, B-115)', () => {
  it('the line names the flow the session runs and the session that replaced it', async () => {
    const x = setup();
    const t = await x.run({ flow: 'bugfix' });
    expect(childLine(t, [], 'progress=plan:failed tokens=0')).toContain(' flow=bugfix ');
    // no flow stored: `standard` once started, nothing while it is still queued (the Decider may choose)
    expect(childLine({ ...t, flow: null }, [])).toContain(' flow=standard ');
    expect(childLine({ ...t, flow: null, state: 'CREATED' as const }, [])).not.toContain('flow=');
    expect(childLine({ ...t, flow: null, flowDef: JSON.stringify({ name: 'my-flow', steps: [] }) }, [])).toContain(' flow=my-flow ');
    expect(childLine(t, [], undefined, { seq: 81 })).toContain(' replaced_by=#81 ');
    expect(childLine(t, [])).not.toContain('replaced_by');
  });

  it('the prompt explains that "progress" is not the list of the flow\'s steps', () => {
    const p = coordinatePrompt({ epic: 'e', turn: 2, maxTurns: 5, children: ['- #79 id=x state=IMPLEMENTING flow=test-first progress=plan:done,implement:running tokens=1'], proposals: [] });
    expect(p).toContain('"progress" is a fixed summary of six stages (plan, approval, implement, gates, review, pr), the same for every flow');
    expect(p).toContain('Do not report a wrong flow because of "progress"');
    expect(p).toContain('"replaced_by=#N"');
    // no sessions yet: no legend
    expect(coordinatePrompt({ epic: 'e', turn: 1, maxTurns: 5, children: [], proposals: [] })).not.toContain('How to read a line');
  });
});
