/**
 * B-106 (D-177): approvals of the sessions of an epic. Chosen per part when a split is approved, and changed after a
 * session was created (`setApprovals`), for one session or for every session of the epic that has not created its PR.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalsError, ProposalError, fakeScenario, type OrchestratorEvent, type Task } from '../src/index.js';
import { createHarness, type Harness } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  // A later part of a chain may still be running when a test ends: stop the runs before the database closes.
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

function setup(flags: { approvePlan?: boolean; approvePR?: boolean } = { approvePlan: true }) {
  h = createHarness({ provider: fakeScenario('pass'), config: { maxParallel: 3, maxPerProject: 3 } });
  const coordinator = h.tasks.create({ projectId: h.project.id, description: 'epic', kind: 'coordinator', ...flags });
  const split = (payload: unknown = CHAIN) => h!.proposals.create({ coordinatorTaskId: coordinator.id, kind: 'split', payload });
  return { h, coordinator, split };
}

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof ProposalError || e instanceof ApprovalsError ? e.code : `other: ${String(e)}`;
  }
  return 'no error';
};
const changedEvents = (x: Harness) => x.events.filter((e): e is Extract<OrchestratorEvent, { type: 'approvals_changed' }> => e.type === 'approvals_changed');
const flags = (t: Task | undefined) => ({ plan: t?.approvePlan, pr: t?.approvePR });
const waitsFor = (x: Harness, taskId: string, kind: 'plan' | 'pr') => x.orchestrator.pendingApprovals().some((a) => a.taskId === taskId && a.kind === kind);

/** db → api → ui: one part runs at a time. */
const CHAIN = {
  tasks: [
    { key: 'db', description: 'add the table' },
    { key: 'api', description: 'add the endpoint', dependsOn: ['db'] },
    { key: 'ui', description: 'build the UI', dependsOn: ['api'] },
  ],
};

describe('approvals chosen when a split is approved', () => {
  it('a part takes what the user chose; a part or field left out keeps the epic default; only differences are in the decision', async () => {
    const { h, coordinator, split } = setup({ approvePlan: true, approvePR: false });
    const done = h.orchestrator.approveProposal(split().id, { approvals: { db: { plan: false }, ui: { pr: true }, api: { plan: true } } });
    const [db, api, ui] = h.orchestrator.children(coordinator.id) as [Task, Task, Task];
    expect(flags(db)).toEqual({ plan: false, pr: false });
    expect(flags(api)).toEqual({ plan: true, pr: false }); // same as the epic
    expect(flags(ui)).toEqual({ plan: true, pr: true });
    expect((done.decision as { approvals?: unknown }).approvals).toEqual({ db: { plan: false, pr: false }, ui: { plan: true, pr: true } });
    // the task_created events carry the flags of each session
    const created = h.events.filter((e): e is Extract<OrchestratorEvent, { type: 'task_created' }> => e.type === 'task_created');
    expect(created.map((e) => [e.approvePlan, e.approvePR])).toEqual([
      [false, false],
      [true, false],
      [true, true],
    ]);
    // db asks for nothing, so it runs to its PR and api then waits for its plan
    await until(() => waitsFor(h, api.id, 'plan'));
    expect(h.tasks.get(db.id)!.state).toBe('PR_CREATED');
  });

  it('without a choice every part inherits the epic and the decision has no approvals', async () => {
    const { h, coordinator, split } = setup({ approvePlan: true, approvePR: true });
    const done = h.orchestrator.approveProposal(split().id);
    const kids = h.orchestrator.children(coordinator.id);
    expect(kids.map(flags)).toEqual([
      { plan: true, pr: true },
      { plan: true, pr: true },
      { plan: true, pr: true },
    ]);
    expect(done.decision).not.toHaveProperty('approvals');
    expect(h.orchestrator.approveProposal(split({ tasks: [{ key: 'x', description: 'one more' }] }).id, { approvals: {} }).decision).not.toHaveProperty('approvals');
    await until(() => waitsFor(h, kids[0]!.id, 'plan'));
  });

  it('a part that is not in the split, or approvals for another kind: refused, the proposal stays open, nothing is created', () => {
    const { h, coordinator, split } = setup();
    const p = split();
    expect(codeOf(() => h.orchestrator.approveProposal(p.id, { approvals: { db: { plan: false }, nope: { pr: true } } }))).toBe('invalid_approvals');
    expect(h.proposals.get(p.id)!.status).toBe('open');
    expect(h.orchestrator.children(coordinator.id)).toEqual([]);
    const brief = h.proposals.create({ coordinatorTaskId: coordinator.id, kind: 'brief', payload: { text: 'hello' } });
    expect(codeOf(() => h.orchestrator.approveProposal(brief.id, { approvals: { db: { plan: false } } }))).toBe('invalid_approvals');
    expect(h.proposals.get(brief.id)!.status).toBe('open');
  });
});

describe('setApprovals on one session', () => {
  it('turned off before the session starts: it does not stop at that approval', async () => {
    const { h, coordinator, split } = setup({ approvePlan: true, approvePR: false });
    h.orchestrator.approveProposal(split().id);
    const [db, api] = h.orchestrator.children(coordinator.id) as [Task, Task, Task];
    await until(() => waitsFor(h, db.id, 'plan'));
    const r = h.orchestrator.setApprovals(api.id, { approvePlan: false });
    expect(r).toMatchObject({ changed: [api.id], skipped: [] });
    expect(flags(r.task)).toEqual({ plan: false, pr: false });
    expect(changedEvents(h)).toEqual([expect.objectContaining({ taskId: api.id, approvePlan: false, approvePR: false, previous: { approvePlan: true, approvePR: false } })]);
    expect(changedEvents(h)[0]).not.toHaveProperty('epicTaskId');
    expect(h.audit.list({ taskId: api.id }).find((a) => a.type === 'approvals_changed')).toMatchObject({ actor: 'user' });

    h.orchestrator.approvePlan(db.id);
    await until(() => h.tasks.get(api.id)!.state === 'PR_CREATED');
    expect(h.events.some((e) => e.type === 'awaiting_approval' && e.taskId === api.id)).toBe(false);
  });

  it('turned on while the session runs: it stops at that approval when it gets there', async () => {
    const { h, coordinator, split } = setup({ approvePlan: true, approvePR: false });
    h.orchestrator.approveProposal(split().id);
    const [db] = h.orchestrator.children(coordinator.id) as [Task, Task, Task];
    await until(() => waitsFor(h, db.id, 'plan'));
    expect(h.orchestrator.setApprovals(db.id, { approvePR: true }).changed).toEqual([db.id]); // the other flag of a waiting session
    h.orchestrator.approvePlan(db.id);
    await until(() => waitsFor(h, db.id, 'pr'));
    expect(h.tasks.get(db.id)!.state).toBe('AWAITING_PR_APPROVAL');
  });

  it('refused: the approval it waits for right now, a session that created its PR, an unknown task; no change → no event', async () => {
    const { h, coordinator, split } = setup({ approvePlan: true, approvePR: false });
    h.orchestrator.approveProposal(split({ tasks: [{ key: 'only', description: 'one part' }] }).id);
    const [only] = h.orchestrator.children(coordinator.id) as [Task];
    await until(() => waitsFor(h, only.id, 'plan'));
    expect(codeOf(() => h.orchestrator.setApprovals(only.id, { approvePlan: false }))).toBe('waiting');
    expect(h.tasks.get(only.id)!.approvePlan).toBe(true);
    expect(h.orchestrator.setApprovals(only.id, { approvePlan: true, approvePR: false }).changed).toEqual([]);
    expect(changedEvents(h)).toEqual([]);
    h.orchestrator.approvePlan(only.id);
    await until(() => h.tasks.get(only.id)!.state === 'PR_CREATED');
    expect(codeOf(() => h.orchestrator.setApprovals(only.id, { approvePR: true }))).toBe('finished');
    expect(codeOf(() => h.orchestrator.setApprovals('nope', { approvePR: true }))).toBe('not_found');
  });
});

describe('setApprovals on an epic', () => {
  it('with children: the default and every session without a PR; a waiting one keeps the flag it waits for, a finished one is left', async () => {
    const { h, coordinator, split } = setup({ approvePlan: false, approvePR: true });
    // `first` asks for nothing and finishes; then db waits for its plan (chosen at the split), api and ui have not started.
    h.orchestrator.approveProposal(split({ tasks: [{ key: 'first', description: 'done before the change' }] }).id, { approvals: { first: { pr: false } } });
    const [first] = h.orchestrator.children(coordinator.id) as [Task];
    await until(() => h.tasks.get(first.id)!.state === 'PR_CREATED');
    h.orchestrator.approveProposal(split().id, { approvals: { db: { plan: true } } });
    const [, db, api, ui] = h.orchestrator.children(coordinator.id).sort((a, b) => a.seq - b.seq) as [Task, Task, Task, Task];
    await until(() => waitsFor(h, db.id, 'plan'));

    const r = h.orchestrator.setApprovals(coordinator.id, { approvePlan: false, approvePR: false }, { children: true });
    expect(flags(r.task)).toEqual({ plan: false, pr: false });
    expect(r.changed).toEqual([coordinator.id, db.id, api.id, ui.id]);
    expect(r.skipped).toEqual([
      { taskId: first.id, reason: 'finished' },
      { taskId: db.id, reason: 'waiting' },
    ]);
    expect(flags(h.tasks.get(first.id))).toEqual({ plan: false, pr: false }); // untouched (it was created like this)
    expect(flags(h.tasks.get(db.id))).toEqual({ plan: true, pr: false }); // still waits for its plan; the PR flag changed
    expect(flags(h.tasks.get(api.id))).toEqual({ plan: false, pr: false });
    expect(flags(h.tasks.get(ui.id))).toEqual({ plan: false, pr: false });
    for (const e of changedEvents(h)) expect(e.epicTaskId).toBe(coordinator.id);
    expect(changedEvents(h).map((e) => e.taskId)).toEqual(r.changed);

    // the rest of the chain now runs without asking
    h.orchestrator.approvePlan(db.id);
    await until(() => h.tasks.get(ui.id)!.state === 'PR_CREATED');
    expect(h.events.filter((e) => e.type === 'awaiting_approval').map((e) => e.taskId)).toEqual([db.id]);
  });

  it('without children only the default changes: sessions that exist keep theirs, a later split inherits the new one', async () => {
    const { h, coordinator, split } = setup({ approvePlan: true, approvePR: false });
    h.orchestrator.approveProposal(split({ tasks: [{ key: 'a', description: 'first' }] }).id);
    const [a] = h.orchestrator.children(coordinator.id) as [Task];
    await until(() => waitsFor(h, a.id, 'plan'));
    const r = h.orchestrator.setApprovals(coordinator.id, { approvePlan: false, approvePR: true });
    expect(r).toMatchObject({ changed: [coordinator.id], skipped: [] });
    expect(flags(h.tasks.get(a.id))).toEqual({ plan: true, pr: false });
    h.orchestrator.approveProposal(split({ tasks: [{ key: 'b', description: 'second' }] }).id);
    const b = h.orchestrator.children(coordinator.id).find((t) => t.id !== a.id)!;
    expect(flags(b)).toEqual({ plan: false, pr: true });
    await until(() => waitsFor(h, b.id, 'pr'));
  });
});
