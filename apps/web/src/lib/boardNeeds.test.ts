import { describe, expect, it } from 'vitest';
import type { BoardCoordinator, BoardEvent, BoardFinished, BoardSession } from './board';
import { approveLabel, finishedStatus, groupBoard, groupSummary, needsItems, pickedEpicsOf, showsEpicPicker, toggleEpic, visibleGroups } from './boardNeeds';

const agents = { implementer: { provider: 'claude', model: null }, reviewer: { provider: 'codex', model: null } };

function session(over: Partial<BoardSession> = {}): BoardSession {
  return { taskId: `t${over.seq ?? 1}`, seq: 1, projectId: 'p1', description: 'Do a thing', state: 'IMPLEMENTING', iteration: 1, flow: 'standard', currentStep: 'implement', steps: [{ key: 'implement', status: 'running', iteration: 1 }], agents, queued: false, ...over };
}

function fin(over: Partial<BoardFinished> = {}): BoardFinished {
  return { finished: true, taskId: `t${over.seq ?? 1}`, seq: 1, projectId: 'p1', description: 'Done thing', state: 'PR_CREATED', endReason: null, flow: 'standard', prUrl: null, endedAt: '2026-12-04T10:00:00Z', ...over };
}

function coord(over: Partial<BoardCoordinator> = {}): BoardCoordinator {
  return { taskId: 'c20', seq: 20, projectId: 'p1', description: 'Epic: model selection', state: 'AWAITING_PLAN_APPROVAL', endReason: null, turn: 1, maxTurns: 5, children: [], openProposals: [], ...over };
}

const event = (id: number, kind = 'overlap'): BoardEvent => ({ id, kind, taskIds: ['t1', 't2'], payload: {}, createdAt: '2026-12-04T10:00:00Z', source: 'harness_detected' });

describe('needsItems (B-104: one queue for everything that waits for you)', () => {
  it('approvals by #seq, then proposals, then harness events, oldest first', () => {
    const b = {
      sessions: [session({ seq: 7, pendingApproval: 'pr' }), session({ seq: 3 }), session({ seq: 5, pendingApproval: 'plan', plan: '1. do it', description: 'Add the API\nmore' })],
      events: [event(9, 'handoff'), event(4)],
      coordinators: [coord({ openProposals: [{ id: 12, kind: 'split', payload: {} }, { id: 11, kind: 'stack', payload: {} }] })],
    };
    const items = needsItems(b);
    expect(items.map((i) => i.key)).toEqual(['approval:t5', 'approval:t7', 'proposal:11', 'proposal:12', 'event:4', 'event:9']);
    expect(items[0]).toEqual({ key: 'approval:t5', kind: 'plan', taskId: 't5', seq: 5, title: 'Add the API', plan: '1. do it' });
    expect(items[1]).toMatchObject({ kind: 'pr', seq: 7 });
    expect('plan' in items[1]!).toBe(false);
  });
  it('is empty when nothing waits, also without coordinators (older server)', () => {
    expect(needsItems({ sessions: [session()], events: [] })).toEqual([]);
  });
  it('the primary button says what it approves', () => {
    expect([approveLabel('plan'), approveLabel('pr')]).toEqual(['Approve plan', 'Approve PR']);
  });
});

describe('finished sessions (B-104)', () => {
  it('status in the board vocabulary, with the reason of a failure or stop', () => {
    expect(finishedStatus(fin())).toEqual({ text: 'PR created', tone: 'ok' });
    expect(finishedStatus(fin({ state: 'FAILED', endReason: 'max_iterations' })).text).toMatch(/^failed · /);
    expect(finishedStatus(fin({ state: 'FAILED', endReason: null }))).toEqual({ text: 'failed', tone: 'bad' });
    expect(finishedStatus(fin({ state: 'STOPPED', endReason: null }))).toEqual({ text: 'stopped', tone: 'idle' });
    expect(finishedStatus(fin({ state: 'PR_CREATED', endReason: 'whatever' })).text).toBe('PR created');
  });
  it('summary of a group: PRs out of all its sessions, then only the counts that are not zero', () => {
    const w = [{ taskId: 't1', seq: 1, state: 'IMPLEMENTING', kind: 'after' as const }];
    const sessions = [session({ seq: 2 }), session({ seq: 3, pendingApproval: 'plan' }), session({ seq: 4, queued: true, waitingOn: w }), session({ seq: 5, queued: true })];
    const finished = [fin({ seq: 6 }), fin({ seq: 7 }), fin({ seq: 8, state: 'FAILED' }), fin({ seq: 9, state: 'STOPPED' })];
    expect(groupSummary(sessions, finished)).toBe('2 / 8 PRs created · 1 running · 1 needs you · 2 waiting · 1 failed · 1 stopped');
    expect(groupSummary([session(), session({ seq: 2, pendingApproval: 'pr' }), session({ seq: 3, pendingApproval: 'pr' })], [])).toBe('0 / 3 PRs created · 1 running · 2 need you');
    expect(groupSummary([], [fin()])).toBe('1 / 1 PR created');
    // B-115: a session that was run again is not counted; the session that replaced it is
    expect(groupSummary([session({ seq: 5 })], [fin({ state: 'FAILED', replacedBy: 5 }), fin({ state: 'STOPPED' })])).toBe('0 / 2 PRs created · 1 running · 1 stopped');
    expect(finishedStatus(fin({ state: 'FAILED', endReason: 'agent_error', replacedBy: 5 }))).toEqual({ text: 'failed · run again as #5', tone: 'idle' });
  });
});

describe('groupBoard (B-104: finished sessions stay under their epic)', () => {
  const c = coord({ children: [{ taskId: 't21', seq: 21, state: 'PR_CREATED', waitingOn: [] }, { taskId: 't22', seq: 22, state: 'IMPLEMENTING', waitingOn: [] }] });
  it('splits each group into active cards and finished rows, with summary and picker key', () => {
    const g = groupBoard([session({ seq: 22 }), session({ seq: 30 })], [fin({ seq: 21 }), fin({ seq: 29, state: 'FAILED' })], [c]);
    expect(g.map((x) => [x.title, x.pick, x.chip, x.sessions.map((s) => s.seq), x.finished.map((f) => f.seq), x.summary])).toEqual([
      ['Epic #20: Epic: model selection', '20', 'Epic #20', [22], [21], '1 / 2 PRs created · 1 running'],
      ['Other sessions', 'other', 'Other', [30], [29], '0 / 2 PRs created · 1 running · 1 failed'],
    ]);
  });
  it('an epic whose sessions all ended keeps its group', () => {
    const g = groupBoard([], [fin({ seq: 21 })], [c]);
    expect(g.map((x) => [x.pick, x.sessions.length, x.finished.length])).toEqual([['20', 0, 1]]);
  });
  it('groups with running work come first; one that holds only finished sessions goes below', () => {
    const g = groupBoard([session({ seq: 30 })], [fin({ seq: 21 })], [c]);
    expect(g.map((x) => x.pick)).toEqual(['other', '20']);
  });
  it('a finished child of an epic that left the board is grouped by its own epic; no epic at all: one group without a heading', () => {
    const ended = groupBoard([], [fin({ seq: 41, epic: { taskId: 'c40', seq: 40, description: 'Old epic', ended: 'ended' } })]);
    expect(ended.map((x) => [x.title, x.pick])).toEqual([['Epic #40 (ended): Old epic', '40']]);
    const plain = groupBoard([session({ seq: 2 })], [fin({ seq: 1 })]);
    expect(plain.map((x) => [x.title, x.pick, x.sessions.length, x.finished.length])).toEqual([[null, 'other', 1, 1]]);
    expect(groupBoard([], [])).toEqual([]);
  });
});

describe('epic picker (B-104: ?e=20,22,other)', () => {
  const groups = [{ pick: '20', title: 'Epic #20' }, { pick: '22', title: 'Epic #22' }, { pick: 'other', title: 'Other sessions' }];
  it('reads the URL: #seq numbers and "other", no repeats, junk dropped', () => {
    expect(pickedEpicsOf('20, other,20,x,0,-1,2.5')).toEqual(['20', 'other']);
    expect([pickedEpicsOf(null), pickedEpicsOf(''), pickedEpicsOf(undefined)]).toEqual([[], [], []]);
  });
  it('a click puts a group in the pick or takes it out', () => {
    expect(toggleEpic([], '20')).toEqual(['20']);
    expect(toggleEpic(['20', '22'], '20')).toEqual(['22']);
  });
  it('shows the picked groups; no pick or a stale pick shows all', () => {
    expect(visibleGroups(groups, ['22', 'other']).map((g) => g.pick)).toEqual(['22', 'other']);
    expect(visibleGroups(groups, []).map((g) => g.pick)).toEqual(['20', '22', 'other']);
    expect(visibleGroups(groups, ['99']).map((g) => g.pick)).toEqual(['20', '22', 'other']);
  });
  it('is offered only when there are at least two headed groups', () => {
    expect(showsEpicPicker(groups)).toBe(true);
    expect(showsEpicPicker([{ title: null }])).toBe(false);
    expect(showsEpicPicker([{ title: 'Epic #20' }])).toBe(false);
  });
});
