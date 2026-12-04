import { describe, expect, it } from 'vitest';
import type { BoardCoordinator, BoardSession } from './board';
import {
  cardAgents,
  coordinatorKnown,
  defaultSelectedId,
  dispatchText,
  isLive,
  isWorking,
  latestProposal,
  needsYou,
  orderedSessions,
  resolveSelectedId,
  sessionStatus,
  signoffLines,
  swimlaneSub,
  swimlaneTitle,
} from './boardFlow';
import { boardEpics, groupSessionsByEpic } from './boardLayout';
import type { SwimStep } from './swimlane';

const agents = { implementer: { provider: 'claude', model: 'sonnet' }, reviewer: { provider: 'codex', model: null } };

function session(over: Partial<BoardSession> = {}): BoardSession {
  return { taskId: `t${over.seq ?? 1}`, seq: 1, projectId: 'p1', description: 'Do a thing', state: 'IMPLEMENTING', iteration: 1, flow: 'standard', currentStep: 'implement', steps: [{ key: 'implement', status: 'running', iteration: 1 }], agents, queued: false, ...over };
}

function coord(over: Partial<BoardCoordinator> = {}): BoardCoordinator {
  return { taskId: 'c20', seq: 20, projectId: 'p1', description: 'Epic: model selection', state: 'AWAITING_PLAN_APPROVAL', endReason: null, turn: 1, maxTurns: 5, children: [], openProposals: [], ...over };
}

const child = (taskId: string, seq: number, state = 'IMPLEMENTING') => ({ taskId, seq, state, waitingOn: [] });
const after3 = [{ taskId: 't3', seq: 3, state: 'IMPLEMENTING', kind: 'after' }];

describe('selected session (B-100)', () => {
  it('default: the first session that needs you, else the first running, else the first; null when empty', () => {
    const queued = session({ seq: 4, queued: true });
    const paused = session({ seq: 3, waitingOn: after3 });
    const running = session({ seq: 2 });
    const needs = session({ seq: 5, pendingApproval: 'plan' });
    expect(defaultSelectedId([queued, paused, running, needs])).toBe('t5');
    expect(defaultSelectedId([queued, paused, running])).toBe('t2');
    expect(defaultSelectedId([queued, paused])).toBe('t4');
    expect(defaultSelectedId([])).toBeNull();
  });
  it('a swimlane step waiting for you counts as needing you', () => {
    const steps: SwimStep[] = [
      { id: 'plan', kind: 'plan' },
      { id: 'approve-plan', kind: 'approval', point: 'plan' },
      { id: 'implement', kind: 'implement' },
    ];
    const audit = [
      { id: 1, type: 'task_created', data: { approvePlan: true } },
      { id: 2, type: 'task_state', data: { to: 'PLANNING', iteration: 0 } },
      { id: 3, type: 'task_state', data: { to: 'AWAITING_PLAN_APPROVAL', iteration: 0 } },
      { id: 4, type: 'awaiting_approval', data: { kind: 'plan' } },
    ];
    const s = session({ seq: 7, flowSteps: steps, audit });
    expect(needsYou(s)).toBe(true);
    expect(needsYou(session({ pendingApproval: 'pr' }))).toBe(true);
    expect(needsYou(session())).toBe(false);
    expect(defaultSelectedId([session({ seq: 2 }), s])).toBe('t7');
    expect(sessionStatus(s)).toEqual({ key: 'needs', text: 'needs you', tone: 'wait' });
  });
  it('keeps the clicked session while it is on the board, else falls back to the default', () => {
    const list = [session({ seq: 1, pendingApproval: 'plan' }), session({ seq: 2 })];
    expect(resolveSelectedId(list, 't2')).toBe('t2');
    expect(resolveSelectedId(list, 'gone')).toBe('t1');
    expect(resolveSelectedId(list, null)).toBe('t1');
  });
  it('card order follows the groups: epics first, then Other sessions', () => {
    const sessions = [session({ seq: 5, taskId: 't5' }), session({ seq: 21, taskId: 't21' })];
    const groups = groupSessionsByEpic(sessions, [coord({ children: [child('t21', 21)] })]);
    expect(orderedSessions(groups).map((s) => s.seq)).toEqual([21, 5]);
  });
  it('swimlane block heading and sub line', () => {
    expect(swimlaneTitle(session({ seq: 17, description: 'Model picker end-to-end\nmore' }))).toBe('#17 Model picker end-to-end · inside the session');
    expect(swimlaneSub(session())).toBe('flow standard · one row per agent · read left → right · nothing running');
    const steps: SwimStep[] = [{ id: 'implement', kind: 'implement' }];
    const audit = [{ id: 1, type: 'task_state', data: { to: 'IMPLEMENTING', iteration: 1 } }];
    expect(swimlaneSub(session({ flowSteps: steps, audit }))).toBe('flow standard · one row per agent · read left → right · 1 running');
  });
});

describe('compact card status / dispatch strip (B-100)', () => {
  it('one status badge per card', () => {
    expect(sessionStatus(session({ pendingApproval: 'plan' }))).toEqual({ key: 'needs', text: 'needs you · plan', tone: 'wait' });
    expect(sessionStatus(session({ pendingApproval: 'pr' })).text).toBe('needs you · PR');
    expect(sessionStatus(session({ queued: true, waitingOn: after3 }))).toEqual({ key: 'queued', text: 'queued', tone: 'idle' });
    expect(sessionStatus(session({ waitingOn: after3 }))).toEqual({ key: 'paused', text: 'paused', tone: 'wait' });
    expect(sessionStatus(session())).toEqual({ key: 'running', text: 'running', tone: 'run' });
  });
  it('dispatch strip counts started and queued sessions', () => {
    const list = [session(), session({ seq: 2, pendingApproval: 'plan' }), session({ seq: 3, queued: true })];
    expect(dispatchText(list, true)).toBe('dispatch to child sessions · 2 running · 1 queued · each in its own worktree');
    expect(dispatchText([], false)).toBe('dispatch to sessions · 0 running · 0 queued · each in its own worktree');
  });
});

describe('coordinator boxes of the diagram (B-100)', () => {
  it('known sessions of a coordinator: children, their dependencies, itself', () => {
    const c = coord({ children: [{ taskId: 't21', seq: 21, state: 'CREATED', waitingOn: [{ taskId: 't9', seq: 9, state: 'IMPLEMENTING', kind: 'after' }] }] });
    expect(coordinatorKnown(c)).toEqual([
      { taskId: 't21', seq: 21 },
      { taskId: 't9', seq: 9 },
      { taskId: 'c20', seq: 20 },
    ]);
  });
  it('proposal box: the newest open proposal, its first summary line, how many more; null when none', () => {
    expect(latestProposal([])).toBeNull();
    expect(latestProposal([coord()])).toBeNull();
    const c = coord({
      children: [child('t21', 21)],
      openProposals: [
        { id: 3, kind: 'brief', payload: { text: 'old' } },
        { id: 7, kind: 'split', payload: { tasks: [{ key: 'docs', description: 'Document the feature' }] } },
      ],
    });
    const p = latestProposal([c])!;
    expect(p.title).toBe('Split into sessions');
    expect(p.detail).toContain('Document the feature');
    expect(p.more).toBe(1);
    const two = latestProposal([c, coord({ taskId: 'c30', seq: 30, openProposals: [{ id: 9, kind: 'brief', payload: {} }] })])!;
    expect(two.title).toBe('#30 · Brief');
    expect(two.detail).toBe('');
    expect(two.more).toBe(2);
  });
  it('sign-off box: progress of a running epic, a signed-off epic with its children still on the board', () => {
    const c = coord({ children: [child('t21', 21, 'PR_CREATED'), child('t22', 22), child('t23', 23)] });
    const old = { taskId: 'c30', seq: 30, description: 'Old', ended: 'signed_off' as const };
    const sessions = [session({ seq: 31, taskId: 't31', epic: old }), session({ seq: 32, taskId: 't32', epic: old })];
    const epics = boardEpics({ sessions, coordinators: [c] });
    expect(signoffLines(epics, [c])).toEqual(['#20: 1 / 3 child PRs created · sign off in the coordinator column', '#30 signed off · 2 child sessions still on the board']);
  });
});

describe('agents of a card (B-101)', () => {
  const STANDARD: SwimStep[] = [
    { id: 'plan', kind: 'plan' },
    { id: 'approve-plan', kind: 'approval', point: 'plan' },
    { id: 'implement', kind: 'implement' },
    { id: 'g1', kind: 'gate', stage: 'g1' },
    { id: 'review', kind: 'review' },
    { id: 'pr', kind: 'pr' },
  ];
  const BUGFIX: SwimStep[] = [
    { id: 'repro', kind: 'repro', agent: 'tester' },
    { id: 'fix', kind: 'fix', agent: 'builder' },
    { id: 'review', kind: 'review', agents: ['security', 'perf'], merge: 'all-pass' },
    { id: 'pr', kind: 'pr' },
  ];
  const states = (s: BoardSession) => cardAgents(s).map((a) => [a.name, a.sub ?? '', a.state]);
  const ev = (type: string, data: object) => ({ id: 0, type, data });
  const implementing = [ev('task_created', { approvePlan: false }), ev('task_state', { to: 'PLANNING' }), ev('task_state', { to: 'IMPLEMENTING' })];

  it('roles with their provider: the one at work runs, the next one waits; the orchestrator only while it holds a step', () => {
    const s = session({ flowSteps: STANDARD, audit: implementing });
    expect(states(s)).toEqual([
      ['implementer', 'claude', 'running'],
      ['reviewer', 'codex', 'waiting'],
    ]);
    expect(isWorking(s) && isLive(s)).toBe(true);
    const awaiting = [ev('task_created', { approvePlan: true }), ev('task_state', { to: 'PLANNING' }), ev('task_state', { to: 'AWAITING_PLAN_APPROVAL' }), ev('awaiting_approval', { kind: 'plan' })];
    const w = session({ flowSteps: STANDARD, audit: awaiting });
    expect(states(w)).toEqual([
      ['implementer', 'claude', 'waiting'],
      ['reviewer', 'codex', 'waiting'],
      ['orchestrator', '', 'needs-you'],
    ]);
    expect(cardAgents(w).map((a) => a.text)).toEqual(['waiting', 'waiting', 'needs you']);
    expect([isWorking(w), isLive(w)]).toEqual([false, true]);
  });

  it('flow agents and the reviewers of a merged review (done once voted); Jev while the session is alive and Jev answered', () => {
    const audit = [
      ev('skill_selected', { auto: true, choice: { source: 'jev', confidence: 0.9 } }),
      ev('agent_prompt', { phase: 'implement', providerId: 'claude' }),
      ev('agent_prompt', { phase: 'implement', providerId: 'claude' }),
      ev('task_state', { to: 'REVIEWING' }),
      ev('review', { vote: true, agent: 'security', verdict: 'pass', iteration: 1 }),
    ];
    const s = session({ flow: 'bugfix', flowSteps: BUGFIX, audit });
    expect(states(s)).toEqual([
      ['@tester', '', 'done'],
      ['@builder', '', 'done'],
      ['@security', '', 'done'],
      ['@perf', '', 'running'],
      ['jev', '1 answer', 'done'],
    ]);
    const fallbackOnly = audit.map((e) => (e.type === 'skill_selected' ? ev('skill_selected', { auto: true, choice: { source: 'fallback' } }) : e));
    expect(states(session({ flow: 'bugfix', flowSteps: BUGFIX, audit: fallbackOnly })).map((x) => x[0])).not.toContain('jev');
    expect(cardAgents(s).find((a) => a.key === 'tester')?.tone).toBe('claude');
    const ended = session({ flow: 'bugfix', flowSteps: BUGFIX, audit: [...audit, ev('task_state', { to: 'PR_CREATED' })] });
    expect(states(ended).map((x) => x[0])).not.toContain('jev');
    expect(states(ended).every((x) => x[2] === 'done')).toBe(true);
  });

  it('a failed gate sends the flow back: the agents wait again while the session lives, failed once it ended', () => {
    const audit = [...implementing, ev('task_state', { to: 'G1' }), ev('gate_results', { stage: 'g1', status: 'fail', iteration: 1, attempt: 1 })];
    const flow: SwimStep[] = [{ id: 'implement', kind: 'implement' }, { id: 'review', kind: 'review', on_fail: 'implement' }];
    const reviewFail = [ev('task_state', { to: 'IMPLEMENTING' }), ev('task_state', { to: 'REVIEWING' }), ev('review', { verdict: 'fail', iteration: 1 })];
    expect(states(session({ flowSteps: STANDARD, audit }))[0]).toEqual(['implementer', 'claude', 'done']);
    expect(states(session({ flowSteps: flow, audit: reviewFail }))[1]).toEqual(['reviewer', 'codex', 'waiting']);
    expect(states(session({ flowSteps: flow, audit: [...reviewFail, ev('task_state', { to: 'FAILED' })] }))[1]).toEqual(['reviewer', 'codex', 'failed']);
  });

  it('without flow steps (older server): implementer and reviewer, idle; queued and paused cards do not move', () => {
    expect(states(session())).toEqual([
      ['implementer', 'claude', 'idle'],
      ['reviewer', 'codex', 'idle'],
    ]);
    expect(isWorking(session({ queued: true }))).toBe(false);
    expect(isLive(session({ waitingOn: after3 }))).toBe(false);
    expect(isWorking(session())).toBe(true);
  });
});
