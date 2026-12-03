import { describe, expect, it } from 'vitest';
import type { BoardCoordinator, BoardLogEntry, BoardSession } from './board';
import {
  agentTone,
  bannerParts,
  bannerText,
  boardEpics,
  boardLegend,
  boardSummary,
  groupLog,
  groupSessionsByEpic,
  isAtBottom,
  logActor,
  providerTone,
  sessionAgents,
  sessionDeps,
  sessionNow,
} from './boardLayout';
import { buildSwimlane, rowNowText, type SwimStep } from './swimlane';

const agents = { implementer: { provider: 'claude', model: 'sonnet' }, reviewer: { provider: 'codex', model: null } };

function session(over: Partial<BoardSession> = {}): BoardSession {
  return { taskId: `t${over.seq ?? 1}`, seq: 1, projectId: 'p1', description: 'Do a thing', state: 'IMPLEMENTING', iteration: 1, flow: 'standard', currentStep: 'implement', steps: [{ key: 'implement', status: 'running', iteration: 1 }], agents, queued: false, ...over };
}

function coord(over: Partial<BoardCoordinator> = {}): BoardCoordinator {
  return { taskId: 'c20', seq: 20, projectId: 'p1', description: 'Epic: model selection', state: 'AWAITING_PLAN_APPROVAL', endReason: null, turn: 1, maxTurns: 5, children: [], openProposals: [], ...over };
}

const child = (taskId: string, seq: number) => ({ taskId, seq, state: 'IMPLEMENTING', waitingOn: [] });

const STANDARD: SwimStep[] = [
  { id: 'plan', kind: 'plan' },
  { id: 'implement', kind: 'implement' },
  { id: 'g1', kind: 'gate', stage: 'g1' },
  { id: 'review', kind: 'review' },
  { id: 'pr', kind: 'pr' },
];
const BUGFIX: SwimStep[] = [
  { id: 'repro', kind: 'repro', agent: 'tester' },
  { id: 'fix', kind: 'fix', agent: 'builder' },
  { id: 'review', kind: 'review', agents: ['security', 'perf'], merge: 'majority' },
];

describe('agent colours (B-084)', () => {
  it('fixes harness rows, providers and built-ins; other names get a stable extra colour', () => {
    expect(agentTone('orchestrator')).toBe('harness');
    expect(agentTone('jev')).toBe('jev');
    expect(agentTone('implementer', { agents })).toBe('claude');
    expect(agentTone('reviewer', { agents })).toBe('codex');
    expect(agentTone('reviewers', { agents: { ...agents, reviewer: { provider: 'copilot', model: null } } })).toBe('copilot');
    expect(agentTone('tester')).toBe('claude');
    expect(agentTone('security')).toMatch(/^x[1-4]$/);
    expect(agentTone('security')).toBe(agentTone('security'));
    expect(providerTone('fake')).toMatch(/^x[1-4]$/);
  });
});

describe('sessionAgents (B-085)', () => {
  it('without flow steps: implementer and reviewer with their providers', () => {
    expect(sessionAgents(session()).map((a) => a.label)).toEqual(['implementer · claude', 'reviewer · codex']);
  });
  it('follows the flow: roles once, named agents, reviewers of a merged review; never the orchestrator', () => {
    expect(sessionAgents(session({ flowSteps: STANDARD })).map((a) => a.key)).toEqual(['implementer', 'reviewer']);
    expect(sessionAgents(session({ flowSteps: BUGFIX })).map((a) => [a.key, a.label, a.tone])).toEqual([
      ['tester', '@tester', 'claude'],
      ['builder', '@builder', 'claude'],
      ['security', '@security', agentTone('security')],
      ['perf', '@perf', agentTone('perf')],
    ]);
  });
});

describe('boardSummary / bannerText / boardLegend (B-084)', () => {
  const slots = { running: 2, max: 3, queued: 0 };
  it('one project, one epic: project name · epic · child sessions (all children) · slots', () => {
    const parts = boardSummary({ sessions: [session()], coordinators: [coord({ children: [child('a', 21), child('b', 22)] })], slots }, { p1: 'aidev' });
    expect(parts.map((p) => p.text)).toEqual(['project aidev', 'epic #20', '2 child sessions', 'slots 2/3']);
  });
  it('no epic: number of sessions; several projects counted; unknown name falls back to the short id', () => {
    expect(boardSummary({ sessions: [session(), session({ seq: 2, projectId: 'p2' })], slots }).map((p) => p.key)).toEqual(['project', 'sessions', 'slots']);
    expect(boardSummary({ sessions: [session(), session({ seq: 2, projectId: 'p2' })], slots })[0]!.text).toBe('2 projects');
    expect(boardSummary({ sessions: [session({ projectId: 'abcdef123456' })], slots })[0]!.text).toBe('project abcdef12');
    expect(boardSummary({ sessions: [], slots }).map((p) => p.text)).toEqual(['0 sessions', 'slots 2/3']);
  });
  it('banner names the epic only when there is exactly one', () => {
    expect(bannerText([coord()])).toBe('EPIC #20 · COORDINATOR PROPOSES · HARNESS ENFORCES · YOU APPROVE');
    expect(bannerText([])).toBe('COORDINATOR PROPOSES · HARNESS ENFORCES · YOU APPROVE');
    expect(bannerText([coord(), coord({ seq: 21 })])).toBe('COORDINATOR PROPOSES · HARNESS ENFORCES · YOU APPROVE');
  });
  it('legend: coordinator when an epic runs, orchestrator, jev, each agent once per colour, you last', () => {
    const copilot = session({ seq: 2, agents: { ...agents, reviewer: { provider: 'copilot', model: null } } });
    const l = boardLegend([session(), session({ seq: 3 }), copilot], [coord()]);
    expect(l.map((x) => [x.label, x.sub, x.tone])).toEqual([
      ['@coordinator', 'proposes · read-only', 'coord'],
      ['orchestrator', 'aidev harness · gates', 'harness'],
      ['jev', 'decider', 'jev'],
      ['implementer', 'claude', 'claude'],
      ['reviewer', 'codex', 'codex'],
      ['reviewer', 'copilot', 'copilot'],
      ['you', 'approvals', 'you'],
    ]);
    expect(boardLegend([]).map((x) => x.key)).toEqual(['orchestrator', 'jev', 'you']);
  });
});

describe('B-098: a signed-off epic stays while its child sessions are on the board', () => {
  const slots = { running: 2, max: 3, queued: 0 };
  const epic = { taskId: 'c20', seq: 20, description: 'Epic: model selection', ended: 'signed_off' as const };
  it('boardEpics: running coordinators (all children) and signed-off epics (children on the board), by #seq', () => {
    // c30 came from an older server (no `ended`): shown as ended.
    const sessions = [session({ seq: 31, taskId: 't31', epic: { taskId: 'c30', seq: 30, description: 'Next' } }), session({ seq: 21, taskId: 't21', epic }), session({ seq: 22, taskId: 't22', epic }), session({ seq: 5, taskId: 't5' })];
    expect(boardEpics({ sessions })).toEqual([
      { taskId: 'c20', seq: 20, description: 'Epic: model selection', ended: 'signed_off', children: 2 },
      { taskId: 'c30', seq: 30, description: 'Next', ended: 'ended', children: 1 },
    ]);
    // A running coordinator counts all its children once, whether or not they carry `epic`.
    const running = boardEpics({ sessions, coordinators: [coord({ children: [child('t21', 21), child('t22', 22), child('t23', 23)] })] });
    expect(running.map((e) => [e.seq, e.ended, e.children])).toEqual([
      [20, null, 3],
      [30, 'ended', 1],
    ]);
    expect(boardEpics({ sessions: [session()] })).toEqual([]);
  });
  it('header keeps "epic #20 (signed off) · n child sessions" and the banner keeps the epic', () => {
    const sessions = [session({ seq: 21, taskId: 't21', epic }), session({ seq: 22, taskId: 't22', epic }), session({ seq: 5, taskId: 't5' })];
    expect(boardSummary({ sessions, coordinators: [], slots }, { p1: 'aidev' }).map((p) => p.text)).toEqual(['project aidev', 'epic #20 (signed off)', '2 child sessions', 'slots 2/3']);
    const epics = boardEpics({ sessions });
    expect(bannerText(epics)).toBe('EPIC #20 (SIGNED OFF) · COORDINATOR PROPOSES · HARNESS ENFORCES · YOU APPROVE');
    expect(boardLegend(sessions, epics)[0]!.key).toBe('coordinator');
    // Stopped or failed instead of signed off: "ended".
    const stopped = sessions.map((s) => (s.epic ? { ...s, epic: { ...s.epic, ended: 'ended' as const } } : s));
    expect(boardSummary({ sessions: stopped, slots })[0]!.text).toBe('project p1');
    expect(boardSummary({ sessions: stopped, slots }).map((p) => p.text)).toContain('epic #20 (ended)');
    expect(groupSessionsByEpic(stopped).map((g) => g.title)).toEqual(['Epic #20 (ended): Epic: model selection', 'Other sessions']);
  });
  it('banner parts carry the role colours', () => {
    expect(bannerParts([{ seq: 20, ended: null }])).toEqual([
      { text: 'EPIC #20', tone: null },
      { text: 'COORDINATOR PROPOSES', tone: 'coord' },
      { text: 'HARNESS ENFORCES', tone: 'harness' },
      { text: 'YOU APPROVE', tone: 'you' },
    ]);
    expect(bannerParts([]).map((p) => p.tone)).toEqual(['coord', 'harness', 'you']);
  });
});

describe('sessionNow / sessionDeps (B-085)', () => {
  it('needs you, waiting on dependencies, waiting for a slot', () => {
    expect(sessionNow(session({ pendingApproval: 'pr' }))).toMatchObject({ text: 'needs you: approve the pull request', kind: 'needs-you' });
    expect(sessionNow(session({ queued: true, waitingOn: [{ taskId: 'x', seq: 3, state: 'IMPLEMENTING', kind: 'after' }] }))).toMatchObject({ text: 'waiting for #3', kind: 'waiting' });
    expect(sessionNow(session({ waitingOn: [{ taskId: 'x', seq: 3, state: 'IMPLEMENTING', kind: 'stack' }] })).text).toBe('paused, waiting for #3');
    expect(sessionNow(session({ queued: true }))).toMatchObject({ text: 'waiting for a free slot', kind: 'waiting' });
  });
  it('running step of the swimlane with its agent and colour; else the display step', () => {
    const audit = [
      { id: 1, type: 'task_state', data: { to: 'PLANNING', iteration: 0 } },
      { id: 2, type: 'task_state', data: { to: 'IMPLEMENTING', iteration: 1 } },
    ];
    expect(buildSwimlane(STANDARD, audit).runningNow.map((r) => r.stepId)).toEqual(['implement']);
    expect(sessionNow(session({ flowSteps: STANDARD, audit }))).toEqual({ text: 'implement · implementer', tone: 'claude', kind: 'running' });
    expect(sessionNow(session())).toEqual({ text: 'Implement', kind: 'running' });
    expect(sessionNow(session({ currentStep: null, steps: [] }))).toEqual({ text: 'starting', kind: 'idle' });
  });
  it('deps label', () => {
    expect(sessionDeps(session({ waitingOn: [{ taskId: 'x', seq: 3, state: 'IMPLEMENTING', kind: 'stack' }, { taskId: 'y', seq: 5, state: 'CREATED', kind: 'after' }] }))).toBe('stacked on #3, after #5');
    expect(sessionDeps(session())).toBe('');
  });
});

describe('rowNowText (B-085 Running now column)', () => {
  it('lists what the row runs or waits on now', () => {
    const lane = { runningNow: [{ stepId: 'a', label: 'Review', row: 'reviewer', status: 'running' as const }, { stepId: 'b', label: 'Approve PR', row: 'orchestrator', status: 'needs-you' as const }] };
    expect(rowNowText(lane, 'reviewer')).toBe('● Review');
    expect(rowNowText(lane, 'orchestrator')).toBe('◔ needs you: Approve PR');
    expect(rowNowText(lane, 'implementer')).toBe('');
  });
});

describe('groupSessionsByEpic (B-085)', () => {
  it('no epic: one group without a heading, sorted', () => {
    const g = groupSessionsByEpic([session({ seq: 2, taskId: 't2' }), session({ seq: 1, taskId: 't1', pendingApproval: 'plan' })]);
    expect(g.map((x) => [x.title, x.sessions.map((s) => s.seq)])).toEqual([[null, [1, 2]]]);
    expect(groupSessionsByEpic([])).toEqual([]);
  });
  it('children under "Epic #n: …" (coordinator children, else the session epic), then Other sessions', () => {
    const sessions = [session({ seq: 5, taskId: 't5' }), session({ seq: 21, taskId: 't21' }), session({ seq: 31, taskId: 't31', epic: { taskId: 'c30', seq: 30, description: 'Old epic', ended: 'signed_off' } }), session({ seq: 22, taskId: 't22' })];
    const g = groupSessionsByEpic(sessions, [coord({ children: [child('t21', 21), child('t22', 22)] })]);
    expect(g.map((x) => [x.title, x.epicTaskId, x.sessions.map((s) => s.seq)])).toEqual([
      ['Epic #20: Epic: model selection', 'c20', [21, 22]],
      ['Epic #30 (signed off): Old epic', 'c30', [31]],
      ['Other sessions', null, [5]],
    ]);
  });
  it('an epic with no child on the board gets no heading', () => {
    expect(groupSessionsByEpic([session()], [coord()]).map((x) => x.title)).toEqual([null]);
  });
});

describe('groupLog (B-090)', () => {
  const entry = (id: number, taskId: string | null, over: Partial<BoardLogEntry> = {}): BoardLogEntry => ({ id, ts: '2026-12-03T10:00:00Z', taskId, seq: null, actor: 'system', type: 'task_state', payload: {}, ...over });
  it('splits epic entries (server epicTaskId, else coordinator / children) from the rest, oldest first', () => {
    const c = coord({ children: [child('t21', 21)] });
    const g = groupLog([entry(5, 't21'), entry(4, 'c20', { seq: 20 }), entry(3, 't5'), entry(2, 'tx', { epicTaskId: 'c20' }), entry(1, null)], [c]);
    expect(g.map((x) => [x.title, x.entries.map((e) => e.id)])).toEqual([
      ['Epic #20: Epic: model selection', [2, 4, 5]],
      ['Other', [1, 3]],
    ]);
  });
  it('an epic that left the board is named from its own entries or the short id', () => {
    const g = groupLog([entry(1, 'gone', { epicTaskId: 'gone-epic-id' }), entry(2, 'gone-epic-id', { seq: 9, epicTaskId: 'gone-epic-id' })]);
    expect(g.map((x) => x.title)).toEqual(['Epic #9']);
    expect(groupLog([entry(1, 'z', { epicTaskId: 'abcdef123456' })]).map((x) => x.title)).toEqual(['Epic abcdef12']);
  });
  it('without any epic the single group is "All sessions"', () => {
    expect(groupLog([entry(1, 'a'), entry(2, 'b')]).map((x) => [x.title, x.epicTaskId])).toEqual([['All sessions', null]]);
    expect(groupLog([])).toEqual([]);
  });
  it('actors are named and coloured like the legend', () => {
    expect(logActor({ actor: 'gate' })).toEqual({ label: 'orchestrator · gate', tone: 'harness' });
    expect(logActor({ actor: 'user' })).toEqual({ label: 'you', tone: 'you' });
    expect(logActor({ actor: 'codex' })).toEqual({ label: 'codex', tone: 'codex' });
  });
  it('tail -f follows only while the reader is at the bottom', () => {
    expect(isAtBottom({ scrollTop: 760, scrollHeight: 1000, clientHeight: 240 })).toBe(true);
    expect(isAtBottom({ scrollTop: 740, scrollHeight: 1000, clientHeight: 240 })).toBe(true);
    expect(isAtBottom({ scrollTop: 500, scrollHeight: 1000, clientHeight: 240 })).toBe(false);
  });
});
