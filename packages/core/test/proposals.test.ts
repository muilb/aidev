/**
 * B-063: coordinator proposals: `approveProposal` / `rejectProposal`. The coordinator task is created straight in the
 * store (it never runs); its children wait at the plan approval, so nothing finishes during a test.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DependencyError, ProposalError, parseProposalPayload, type OrchestratorEvent, type ProposalKind } from '../src/index.js';
import { createHarness, type Harness } from './helpers.js';

let h: Harness | undefined;
afterEach(() => {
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

function setup() {
  h = createHarness({ config: { maxParallel: 3, maxPerProject: 3 } });
  const coordinator = h.tasks.create({ projectId: h.project.id, description: 'epic', kind: 'coordinator', approvePlan: true });
  const propose = (kind: ProposalKind, payload: unknown) => h!.proposals.create({ coordinatorTaskId: coordinator.id, kind, payload });
  return { h, coordinator, propose };
}

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof ProposalError || e instanceof DependencyError ? e.code : `other: ${String(e)}`;
  }
  return 'no error';
};
const decided = (x: Harness) => x.events.filter((e): e is Extract<OrchestratorEvent, { type: 'proposal_decided' }> => e.type === 'proposal_decided');

const SPLIT3 = {
  tasks: [
    { key: 'ui', description: 'build the UI', dependsOn: ['api'] },
    { key: 'db', description: 'add the table' },
    { key: 'api', description: 'add the endpoint', skill: 'tdd', dependsOn: ['db'] },
  ],
};

describe('proposal payload schemas (B-063)', () => {
  it('treats an empty optional field as not set (D-166, real run sent "skill": "")', () => {
    const r = parseProposalPayload('split', { tasks: [{ key: 'a', description: 'x', skill: '', flow: '  ', stackOn: '' }, { key: 'b', description: 'y', skill: '' }] });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.payload).toEqual({ tasks: [{ key: 'a', description: 'x' }, { key: 'b', description: 'y' }] });
    expect(parseProposalPayload('split', { tasks: [{ key: '', description: 'x' }] }).ok).toBe(false);
    expect(parseProposalPayload('split', { tasks: [{ key: 'a', description: 'x', skill: 5 }] }).ok).toBe(false);
  });

  it('accepts the documented shapes and rejects the rest', () => {
    const ok = (k: ProposalKind, p: unknown) => parseProposalPayload(k, p).ok;
    expect(ok('split', SPLIT3)).toBe(true);
    expect(ok('depends_on', { taskId: 'a', dependsOn: 'b' })).toBe(true);
    expect(ok('depends_on', { taskId: 'a', dependsOn: 'b', kind: 'after' })).toBe(true);
    expect(ok('depends_on', { taskId: 'a', dependsOn: 'b', kind: 'stack' })).toBe(false);
    expect(ok('stack', { taskId: 'a', on: 'b' })).toBe(true);
    expect(ok('brief', { text: 'hi' })).toBe(true);
    expect(ok('brief', { text: '' })).toBe(false);
    expect(ok('split', { tasks: [] })).toBe(false);
    expect(ok('split', { tasks: Array.from({ length: 11 }, (_, i) => ({ key: `k${i}`, description: 'x' })) })).toBe(false);
    expect(ok('split', { tasks: Array.from({ length: 10 }, (_, i) => ({ key: `k${i}`, description: 'x' })) })).toBe(true);
    expect(ok('split', { tasks: [{ key: 'a', description: 'x' }, { key: 'a', description: 'y' }] })).toBe(false); // duplicate key
    expect(ok('split', { tasks: [{ key: 'a', description: 'x', dependsOn: ['zzz'] }] })).toBe(false); // outside the split
    expect(ok('split', { tasks: [{ key: 'a', description: 'x', dependsOn: ['a'] }] })).toBe(false); // itself
    expect(
      ok('split', {
        tasks: [
          { key: 'a', description: 'x', dependsOn: ['b'] },
          { key: 'b', description: 'y', dependsOn: ['a'] },
        ],
      }),
    ).toBe(false); // cycle
    expect(ok('split', { tasks: [{ key: 'a', description: 'x', extra: 1 }] })).toBe(false); // strict
    // stackOn (real run: parts changing the same file must build on each other's branch)
    expect(ok('split', { tasks: [{ key: 'a', description: 'x' }, { key: 'b', description: 'y', stackOn: 'a' }] })).toBe(true);
    expect(ok('split', { tasks: [{ key: 'a', description: 'x', stackOn: 'zzz' }] })).toBe(false);
    expect(ok('split', { tasks: [{ key: 'a', description: 'x', stackOn: 'a' }] })).toBe(false);
    expect(ok('split', { tasks: [{ key: 'a', description: 'x', stackOn: 'b' }, { key: 'b', description: 'y', dependsOn: ['a'] }] })).toBe(false); // cycle
  });
});

describe('split with stackOn', () => {
  it('a part with stackOn gets a stack dependency (and stackOn listed in dependsOn too is one stack, not two)', async () => {
    const { h, coordinator, propose } = setup();
    const p = propose('split', {
      tasks: [
        { key: 'div', description: 'add div' },
        { key: 'pow', description: 'add pow', stackOn: 'div', dependsOn: ['div'] },
      ],
    });
    h.orchestrator.approveProposal(p.id);
    const [div, pow] = h.orchestrator.children(coordinator.id).map((t) => t.id) as [string, string];
    expect(h.orchestrator.dependencies(pow)).toEqual([{ dependsOn: div, kind: 'stack' }]);
    // let the first part reach its plan approval before the harness closes (as the split test above does)
    await until(() => h!.orchestrator.pendingApprovals().some((a) => a.taskId === div));
  });
});

describe('approveProposal / rejectProposal (B-063)', () => {
  it('split of 3 parts + dependencies: tasks of the coordinator project, parentTaskId, dependencies by key, audit', async () => {
    const { h, coordinator, propose } = setup();
    const p = propose('split', SPLIT3);
    expect(h.tasks.list()).toHaveLength(1); // nothing exists before the approval
    const done = h.orchestrator.approveProposal(p.id);
    expect(done.status).toBe('approved');
    expect(done.decidedAt).not.toBeNull();
    const kids = h.orchestrator.children(coordinator.id);
    expect(kids.map((t) => t.description)).toEqual(['add the table', 'add the endpoint', 'build the UI']); // dependency order
    for (const k of kids) expect(k).toMatchObject({ parentTaskId: coordinator.id, projectId: h.project.id, kind: 'session', approvePlan: true });
    const [db, api, ui] = kids as [(typeof kids)[0], (typeof kids)[0], (typeof kids)[0]];
    expect(api.skill).toBe('tdd');
    expect(h.orchestrator.dependencies(db.id)).toEqual([]);
    expect(h.orchestrator.dependencies(api.id)).toEqual([{ dependsOn: db.id, kind: 'after' }]);
    expect(h.orchestrator.dependencies(ui.id)).toEqual([{ dependsOn: api.id, kind: 'after' }]);
    expect((done.decision as { createdTaskIds: string[] }).createdTaskIds).toEqual(kids.map((t) => t.id));

    const ev = decided(h);
    expect(ev.map((e) => e.taskId).sort()).toEqual([coordinator.id, ...kids.map((t) => t.id)].sort());
    for (const e of ev) expect(e).toMatchObject({ proposalId: p.id, kind: 'split', action: 'approve', coordinatorTaskId: coordinator.id });
    expect(h.audit.list({ taskId: coordinator.id }).find((a) => a.type === 'proposal_decided')).toMatchObject({ actor: 'user' });

    // Only the first part runs; the others wait for their dependency.
    await until(() => h.orchestrator.pendingApprovals().some((a) => a.taskId === db.id));
    expect(h.tasks.get(api.id)!.state).toBe('CREATED');
    expect(h.orchestrator.waitingOn(ui.id).map((w) => w.taskId)).toEqual([api.id]);
    expect(codeOf(() => h.orchestrator.approveProposal(p.id))).toBe('not_open');
  });

  it('an invalid payload creates nothing and marks the proposal failed', () => {
    const { h, coordinator, propose } = setup();
    const bad = propose('split', { tasks: [{ key: 'a', description: 'x', dependsOn: ['nope'] }] });
    expect(codeOf(() => h.orchestrator.approveProposal(bad.id))).toBe('invalid_payload');
    expect(h.tasks.list()).toHaveLength(1);
    expect(h.proposals.get(bad.id)).toMatchObject({ status: 'failed', decision: { reason: expect.stringContaining('unknown key') } });
    expect(decided(h)).toEqual([expect.objectContaining({ taskId: coordinator.id, action: 'fail' })]);
    expect(codeOf(() => h.orchestrator.approveProposal(bad.id))).toBe('not_open');
    expect(codeOf(() => h.orchestrator.rejectProposal(bad.id))).toBe('not_open');
  });

  it('a split that fails midway is rolled back (tasks, audit) and nothing starts', () => {
    const { h, coordinator, propose } = setup();
    const p = propose('split', { tasks: [{ key: 'a', description: 'x' }, { key: 'b', description: 'y', dependsOn: ['a'] }] });
    // Make the second createTask throw: the project check is the one thing validation does not cover for a part.
    const orig = h.tasks.create.bind(h.tasks);
    let n = 0;
    h.tasks.create = (input) => {
      if (++n === 2) throw new Error('disk full');
      return orig(input);
    };
    expect(() => h.orchestrator.approveProposal(p.id)).toThrow('disk full');
    h.tasks.create = orig;
    expect(h.tasks.list()).toHaveLength(1);
    expect(h.orchestrator.queuedTaskIds()).toEqual([]);
    expect(h.proposals.get(p.id)!.status).toBe('open');
    expect(h.audit.list({ taskId: coordinator.id }).filter((a) => a.type === 'proposal_decided')).toEqual([]);
  });

  it('reject creates and changes nothing; records the reason; audit actor user', () => {
    const { h, coordinator, propose } = setup();
    const p = propose('split', SPLIT3);
    const done = h.orchestrator.rejectProposal(p.id, '  too fine-grained ');
    expect(done).toMatchObject({ status: 'rejected', decision: { reason: 'too fine-grained' } });
    expect(h.tasks.list()).toHaveLength(1);
    expect(decided(h)).toEqual([expect.objectContaining({ taskId: coordinator.id, action: 'reject', reason: 'too fine-grained' })]);
    expect(h.audit.list({ taskId: coordinator.id }).find((a) => a.type === 'proposal_decided')!.actor).toBe('user');
    expect(codeOf(() => h.orchestrator.approveProposal(p.id))).toBe('not_open');
    expect(codeOf(() => h.orchestrator.rejectProposal(9999))).toBe('not_found');
  });

  it('depends_on adds an `after` dependency and audits both tasks; cycles are refused and leave the proposal open', () => {
    const { h, coordinator, propose } = setup();
    const a = h.orchestrator.createTask({ projectId: h.project.id, description: 'a', approvePlan: true });
    const b = h.orchestrator.createTask({ projectId: h.project.id, description: 'b', approvePlan: true });
    const p = propose('depends_on', { taskId: b.id, dependsOn: a.id });
    h.orchestrator.approveProposal(p.id);
    expect(h.orchestrator.dependencies(b.id)).toEqual([{ dependsOn: a.id, kind: 'after' }]);
    expect(decided(h).map((e) => e.taskId).sort()).toEqual([b.id, coordinator.id].sort());
    const cyc = propose('depends_on', { taskId: a.id, dependsOn: b.id });
    expect(codeOf(() => h.orchestrator.approveProposal(cyc.id))).toBe('cycle');
    expect(h.proposals.get(cyc.id)!.status).toBe('open');
    // A missing / foreign task makes the payload invalid.
    const ghost = propose('depends_on', { taskId: b.id, dependsOn: 'nope' });
    expect(codeOf(() => h.orchestrator.approveProposal(ghost.id))).toBe('invalid_payload');
    expect(h.proposals.get(ghost.id)!.status).toBe('failed');
  });

  it('stack: a task that has not started is stacked; one that has started → stack_started (proposal stays open)', async () => {
    const { h, propose } = setup();
    const base = h.orchestrator.createTask({ projectId: h.project.id, description: 'base', approvePlan: true });
    const later = h.tasks.create({ projectId: h.project.id, description: 'later' }); // CREATED, not queued
    const ok = propose('stack', { taskId: later.id, on: base.id });
    h.orchestrator.approveProposal(ok.id);
    expect(h.orchestrator.dependencies(later.id)).toEqual([{ dependsOn: base.id, kind: 'stack' }]);

    const other = h.orchestrator.createTask({ projectId: h.project.id, description: 'other', approvePlan: true });
    await until(() => h.orchestrator.pendingApprovals().some((a) => a.taskId === other.id));
    const p = propose('stack', { taskId: other.id, on: base.id });
    expect(codeOf(() => h.orchestrator.approveProposal(p.id))).toBe('stack_started');
    expect(h.proposals.get(p.id)!.status).toBe('open');
    expect(h.orchestrator.dependencies(other.id)).toEqual([]);
  });

  it('brief only acknowledges; handoff is unsupported and stays open (but can be rejected)', () => {
    const { h, coordinator, propose } = setup();
    const b = propose('brief', { text: 'ship it in two steps' });
    expect(h.orchestrator.approveProposal(b.id).status).toBe('approved');
    expect(h.tasks.list()).toHaveLength(1);
    expect(decided(h)).toEqual([expect.objectContaining({ taskId: coordinator.id, kind: 'brief', action: 'approve' })]);
    const ho = propose('handoff', { from: 'x' });
    expect(codeOf(() => h.orchestrator.approveProposal(ho.id))).toBe('unsupported');
    expect(h.proposals.get(ho.id)!.status).toBe('open');
    expect(h.orchestrator.rejectProposal(ho.id).status).toBe('rejected');
  });

  it('refuses tasks of another project in depends_on', () => {
    const { h, propose } = setup();
    const other = h.projects.create({ name: 'other', path: '/tmp/other-repo' });
    const foreign = h.tasks.create({ projectId: other.id, description: 'foreign' });
    const mine = h.tasks.create({ projectId: h.project.id, description: 'mine' });
    const p = propose('depends_on', { taskId: mine.id, dependsOn: foreign.id });
    expect(codeOf(() => h.orchestrator.approveProposal(p.id))).toBe('invalid_payload');
  });
});
