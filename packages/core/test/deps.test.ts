/**
 * B-058: task dependencies (`after` / `stack`), the scheduler that respects them, the pause gate at step
 * boundaries and decisions on cross-session events. FakeWorkspace; the real-git stack case is in integration.test.ts.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DependencyError, closesCycle, reviewJson, type FakeCall, type FakeTurn, type OrchestratorEvent } from '../src/index.js';
import { createHarness, type Harness } from './helpers.js';

let h: Harness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
});

/** Each task writes `<marker>.ts`; a marker listed in `failing` makes the implement turn error. */
function harness(failing: string[] = [], maxParallel = 2) {
  const marker = (call: FakeCall) => /\[(\w+)\]/.exec(call.prompt)?.[1] ?? 'x';
  const script = (call: FakeCall): FakeTurn => {
    const k = marker(call);
    if (call.phase === 'plan') return { finalText: '1. do it' };
    if (call.phase === 'implement') return failing.includes(k) ? { error: 'boom' } : { files: { [`${k}.ts`]: `${k}\n` } };
    return { finalText: reviewJson('pass') };
  };
  return createHarness({ provider: { script }, config: { maxParallel, maxPerProject: maxParallel } });
}

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const awaiting = (x: Harness, taskId: string, kind: 'plan' | 'pr') => () => x.orchestrator.pendingApprovals().some((p) => p.taskId === taskId && p.kind === kind);
const ofType = <T extends OrchestratorEvent['type']>(x: Harness, type: T, taskId?: string) =>
  x.events.filter((e) => e.type === type && (taskId === undefined || e.taskId === taskId)) as Extract<OrchestratorEvent, { type: T }>[];
const indexOf = (x: Harness, pred: (e: OrchestratorEvent) => boolean) => x.events.findIndex(pred);
const create = (x: Harness, d: string, extra: Record<string, unknown> = {}, dependsOn?: { taskId: string; kind: 'after' | 'stack' }[]) =>
  x.orchestrator.createTask({ projectId: x.project.id, description: `task [${d}]`, ...extra }, dependsOn ? { dependsOn } : {});
const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof DependencyError ? e.code : `other: ${String(e)}`;
  }
  return 'no error';
};

describe('task dependencies (B-058)', () => {
  it('B after A: B stays CREATED (queued, waitingOn A) until A is PR_CREATED, then runs', async () => {
    h = harness();
    const a = create(h, 'a', { approvePR: true });
    await until(awaiting(h, a.id, 'pr'));
    const b = create(h, 'b', {}, [{ taskId: a.id, kind: 'after' }]);
    await new Promise((r) => setTimeout(r, 30));
    expect(h.tasks.get(b.id)!.state).toBe('CREATED');
    expect(h.orchestrator.queuedTaskIds()).toEqual([b.id]);
    expect(h.orchestrator.waitingOn(b.id)).toEqual([{ taskId: a.id, seq: a.seq, state: 'AWAITING_PR_APPROVAL', kind: 'after' }]);
    expect(h.orchestrator.dependencies(b.id)).toEqual([{ dependsOn: a.id, kind: 'after' }]);
    expect(ofType(h, 'deps_changed', b.id)).toEqual([expect.objectContaining({ added: { dependsOn: a.id, kind: 'after' }, deps: [{ dependsOn: a.id, kind: 'after' }] })]);
    expect(h.audit.list({ taskId: b.id }).find((e) => e.type === 'deps_changed')!.actor).toBe('user');

    h.orchestrator.approvePR(a.id);
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(b.id)!.state).toBe('PR_CREATED');
    const aDone = indexOf(h, (e) => e.type === 'task_state' && e.taskId === a.id && e.to === 'PR_CREATED');
    const bStart = indexOf(h, (e) => e.type === 'task_state' && e.taskId === b.id);
    expect(bStart).toBeGreaterThan(aDone);
    expect(h.orchestrator.waitingOn(b.id)).toEqual([]);
    // Never started while waiting → never paused.
    expect(ofType(h, 'task_paused')).toEqual([]);
  });

  it('A FAILED → B keeps waiting with the reason (whenIdle resolves); removing the dependency starts B', async () => {
    h = harness(['a']);
    const a = create(h, 'a');
    const b = create(h, 'b', {}, [{ taskId: a.id, kind: 'after' }]);
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(a.id)!.state).toBe('FAILED');
    expect(h.tasks.get(b.id)!.state).toBe('CREATED');
    expect(h.orchestrator.queuedTaskIds()).toEqual([b.id]);
    expect(h.orchestrator.waitingOn(b.id)).toEqual([{ taskId: a.id, seq: a.seq, state: 'FAILED', kind: 'after' }]);

    expect(h.orchestrator.removeDependency(b.id, a.id)).toEqual([]);
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(b.id)!.state).toBe('PR_CREATED');
    expect(ofType(h, 'deps_changed', b.id).at(-1)).toMatchObject({ removed: { dependsOn: a.id, kind: 'after' }, deps: [] });
    expect(codeOf(() => h!.orchestrator.removeDependency(b.id, a.id))).toBe('not_a_dependency');
  });

  it('a waiting task does not hold back the queue: a later task starts in its place', async () => {
    h = harness();
    const a = create(h, 'a', { approvePR: true });
    await until(awaiting(h, a.id, 'pr'));
    const b = create(h, 'b', {}, [{ taskId: a.id, kind: 'after' }]);
    const c = create(h, 'c');
    await until(() => h!.tasks.get(c.id)!.state === 'PR_CREATED');
    expect(h.tasks.get(b.id)!.state).toBe('CREATED');
    h.orchestrator.approvePR(a.id);
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(b.id)!.state).toBe('PR_CREATED');
  });

  it('cycles, unknown tasks and bad stacks are refused; nothing is created on a refused createTask', async () => {
    h = harness();
    const other = h.projects.create({ name: 'other', path: `${h.home}/other` });
    const a = create(h, 'a', { approvePR: true });
    const b = create(h, 'b', {}, [{ taskId: a.id, kind: 'after' }]);
    const c = create(h, 'c', {}, [{ taskId: b.id, kind: 'after' }]);
    expect(codeOf(() => h!.orchestrator.addDependency(a.id, { taskId: c.id, kind: 'after' }))).toBe('cycle');
    expect(codeOf(() => h!.orchestrator.addDependency(a.id, { taskId: a.id, kind: 'after' }))).toBe('cycle');
    expect(codeOf(() => h!.orchestrator.addDependency(a.id, { taskId: 'nope', kind: 'after' }))).toBe('unknown_dependency');
    expect(codeOf(() => h!.orchestrator.addDependency('nope', { taskId: a.id, kind: 'after' }))).toBe('not_found');
    const count = h.tasks.list().length;
    expect(codeOf(() => create(h!, 'd', {}, [{ taskId: 'nope', kind: 'after' }]))).toBe('unknown_dependency');
    const x = h.orchestrator.createTask({ projectId: other.id, description: 'task [x]' });
    expect(codeOf(() => create(h!, 'd', {}, [{ taskId: x.id, kind: 'stack' }]))).toBe('stack_cross_project');
    expect(
      codeOf(() =>
        create(h!, 'd', {}, [
          { taskId: b.id, kind: 'stack' },
          { taskId: c.id, kind: 'stack' },
        ]),
      ),
    ).toBe('multiple_stack');
    expect(h.tasks.list().length).toBe(count + 1); // only x
    // `after` across projects is fine.
    expect(h.orchestrator.addDependency(x.id, { taskId: a.id, kind: 'after' })).toEqual([{ dependsOn: a.id, kind: 'after' }]);
    // a has started: it cannot be stacked any more (fork instead).
    const e = create(h, 'e', { approvePlan: true });
    expect(codeOf(() => h!.orchestrator.addDependency(a.id, { taskId: e.id, kind: 'stack' }))).toBe('stack_started');
    expect(closesCycle([{ taskId: 'b', dependsOn: 'a' }], 'a', 'b')).toBe(true);
    expect(closesCycle([{ taskId: 'b', dependsOn: 'a' }], 'c', 'b')).toBe(false);
    // x was already running (other project): its new `after` holds it at its next step; stop everything.
    for (const t of [a, e, x]) h.orchestrator.stop(t.id);
    await h.orchestrator.whenIdle();
  });

  it('stack: B starts from the last commit of A (fake workspace) and keeps A base branch', async () => {
    h = harness();
    const a = create(h, 'a');
    const b = create(h, 'b', {}, [{ taskId: a.id, kind: 'stack' }]);
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(b.id)!.state).toBe('PR_CREATED');
    const aSha = h.workspace.commits.filter((c) => c.taskId === a.id).at(-1)!.sha;
    expect(h.tasks.get(b.id)!.baseRef).toBe(aSha);
    expect(ofType(h, 'task_stacked', b.id)).toEqual([expect.objectContaining({ on: a.id, onSeq: a.seq, sha: aSha })]);
    expect(ofType(h, 'workspace_created', b.id)[0]).toMatchObject({ baseRef: aSha });
  });

  it('decide sequence: the later-started task pauses at its next step boundary until the other is PR_CREATED', async () => {
    h = harness();
    const a = create(h, 'a', { approvePR: true });
    await until(awaiting(h, a.id, 'pr'));
    const b = create(h, 'b', { approvePlan: true });
    await until(awaiting(h, b.id, 'plan'));
    const row = h.crossEvents.create({ kind: 'overlap', taskIds: [b.id, a.id], payload: { projectId: h.project.id, files: ['x.ts'] } });

    const decided = h.orchestrator.decideCrossEvent(row.id, { action: 'sequence' });
    expect(decided).toMatchObject({ status: 'resolved', decision: { action: 'sequence', first: a.id, second: b.id, kind: 'after' } });
    expect(ofType(h, 'deps_changed', b.id).at(-1)).toMatchObject({ added: { dependsOn: a.id, kind: 'after' }, crossEventId: row.id });
    expect(ofType(h, 'cross_event_decided').map((e) => e.taskId).sort()).toEqual([a.id, b.id].sort());
    expect(codeOf(() => h!.orchestrator.decideCrossEvent(row.id, { action: 'ignore' }))).toBe('not_open');

    // Not paused while waiting for its approval; the hold starts at the next step (implement).
    expect(h.orchestrator.pausedTaskIds()).toEqual([]);
    h.orchestrator.approvePlan(b.id);
    await until(() => h!.orchestrator.pausedTaskIds().includes(b.id));
    expect(ofType(h, 'task_paused', b.id)).toEqual([expect.objectContaining({ waitingOn: [{ taskId: a.id, seq: a.seq, state: 'AWAITING_PR_APPROVAL', kind: 'after' }] })]);
    await new Promise((r) => setTimeout(r, 30));
    expect(h.tasks.get(b.id)!.state).toBe('AWAITING_PLAN_APPROVAL');
    expect(ofType(h, 'agent_prompt', b.id).filter((e) => e.phase === 'implement')).toEqual([]);

    h.orchestrator.approvePR(a.id);
    await h.orchestrator.whenIdle();
    expect(h.tasks.get(b.id)!.state).toBe('PR_CREATED');
    const aDone = indexOf(h, (e) => e.type === 'task_state' && e.taskId === a.id && e.to === 'PR_CREATED');
    const unpaused = indexOf(h, (e) => e.type === 'task_unpaused' && e.taskId === b.id);
    const bImpl = indexOf(h, (e) => e.type === 'task_state' && e.taskId === b.id && e.to === 'IMPLEMENTING');
    expect(aDone).toBeGreaterThan(-1);
    expect(unpaused).toBeGreaterThan(aDone);
    expect(bImpl).toBeGreaterThan(unpaused);
    expect(h.orchestrator.pausedTaskIds()).toEqual([]);
  });

  it('a paused task can be stopped; removing the dependency releases it; stack on running tasks → stack_started', async () => {
    h = harness([], 3);
    const a = create(h, 'a', { approvePR: true });
    await until(awaiting(h, a.id, 'pr'));
    const b = create(h, 'b', { approvePlan: true });
    const c = create(h, 'c', { approvePlan: true });
    await until(() => awaiting(h!, b.id, 'plan')() && awaiting(h!, c.id, 'plan')());
    const row = h.crossEvents.create({ kind: 'overlap', taskIds: [a.id, b.id], payload: {} });
    expect(codeOf(() => h!.orchestrator.decideCrossEvent(row.id, { action: 'stack' }))).toBe('stack_started');
    expect(h.crossEvents.get(row.id)!.status).toBe('open');
    expect(codeOf(() => h!.orchestrator.decideCrossEvent(row.id, { action: 'sequence', first: 'zzz' }))).toBe('invalid_decision');
    // b and c (both running) wait for a: each is held at its next step boundary.
    h.orchestrator.addDependency(b.id, { taskId: a.id, kind: 'after' });
    h.orchestrator.addDependency(c.id, { taskId: a.id, kind: 'after' });
    h.orchestrator.approvePlan(b.id);
    h.orchestrator.approvePlan(c.id);
    await until(() => h!.orchestrator.pausedTaskIds().length === 2);
    expect(h.orchestrator.stop(b.id)).toBe(true);
    h.orchestrator.removeDependency(c.id, a.id);
    await until(() => h!.tasks.get(c.id)!.state === 'PR_CREATED');
    expect(ofType(h, 'task_unpaused', c.id)).toHaveLength(1);
    expect(h.tasks.get(b.id)).toMatchObject({ state: 'STOPPED', endReason: 'user_stop' });
    expect(ofType(h, 'task_unpaused', b.id)).toEqual([]);
    h.orchestrator.approvePR(a.id);
    await h.orchestrator.whenIdle();

    const r2 = h.crossEvents.create({ kind: 'overlap', taskIds: [a.id, c.id], payload: {} });
    expect(h.orchestrator.decideCrossEvent(r2.id, { action: 'ignore' })).toMatchObject({ status: 'dismissed', decision: { action: 'ignore' } });
    expect(codeOf(() => h!.orchestrator.decideCrossEvent(999, { action: 'ignore' }))).toBe('not_found');
  });
});
