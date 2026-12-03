import { describe, expect, it } from 'vitest';
import { applySlotsEvent, filterSessions, matchesStatus, modelText, needsYou, needsYouKind, pipelineMini, projectOptions, recentSessions, roundCap, roundsText, sessionDotTone, sessionTitle, slotsFull, slotsText, type SessionLike, type SessionRow } from './sessions';

const s = (seq: number, updatedAt: string, over: Partial<SessionLike> = {}): SessionLike => ({
  id: `t${seq}`, seq, description: `task ${seq}`, state: 'IMPLEMENTING', pendingApproval: null, queued: false, createdAt: updatedAt, updatedAt, ...over,
});

describe('recentSessions', () => {
  it('newest update first, ties by seq, limited, input untouched', () => {
    const input = [s(1, '2026-01-01T00:00:03Z'), s(2, '2026-01-01T00:00:09Z'), s(3, '2026-01-01T00:00:03Z'), s(4, '2026-01-01T00:00:01Z')];
    expect(recentSessions(input, 3).map((x) => x.seq)).toEqual([2, 3, 1]);
    expect(input.map((x) => x.seq)).toEqual([1, 2, 3, 4]);
    expect(recentSessions(input, 0)).toEqual([]);
  });
});

describe('sessionDotTone', () => {
  it('waiting for approval or queued is "wait", otherwise follows the state', () => {
    expect(sessionDotTone({ state: 'IMPLEMENTING', pendingApproval: null, queued: false })).toBe('run');
    expect(sessionDotTone({ state: 'AWAITING_PLAN_APPROVAL', pendingApproval: 'plan', queued: false })).toBe('wait');
    expect(sessionDotTone({ state: 'CREATED', pendingApproval: null, queued: true })).toBe('wait');
    expect(sessionDotTone({ state: 'FAILED', pendingApproval: null, queued: false })).toBe('bad');
    expect(sessionDotTone({ state: 'PR_CREATED', pendingApproval: null, queued: false })).toBe('ok');
  });
});

describe('slots', () => {
  it('text and full', () => {
    expect(slotsText(undefined)).toBe('–/–');
    expect(slotsText({ running: 1, max: 2, queued: 0 })).toBe('1/2');
    expect(slotsText({ running: 2, max: 2, queued: 3 })).toBe('2/2 (+3 queued)');
    // B-091: coordinators between turns hold no slot; shown as "waiting", never as running.
    expect(slotsText({ running: 0, max: 2, queued: 0, waiting: 1 })).toBe('0/2 (1 waiting)');
    expect(slotsText({ running: 2, max: 2, queued: 1, waiting: 2 })).toBe('2/2 (+1 queued, 2 waiting)');
    expect(slotsFull({ running: 1, max: 2, queued: 0, waiting: 3 })).toBe(false);
    expect(slotsFull({ running: 2, max: 2, queued: 0 })).toBe(true);
    expect(slotsFull({ running: 1, max: 2, queued: 0 })).toBe(false);
    expect(slotsFull(undefined)).toBe(false);
  });
  it('applySlotsEvent ignores other events and malformed payloads', () => {
    const prev = { running: 0, max: 2, queued: 0 };
    expect(applySlotsEvent(prev, { type: 'slots_changed', running: 2, max: 2, queued: 1 })).toEqual({ running: 2, max: 2, queued: 1 });
    expect(applySlotsEvent(prev, { type: 'slots_changed', running: 1, max: 2, queued: 0, waiting: 1 })).toEqual({ running: 1, max: 2, queued: 0, waiting: 1 });
    expect(applySlotsEvent(prev, { type: 'task_state', taskId: 'x' })).toBe(prev);
    expect(applySlotsEvent(prev, { type: 'slots_changed', running: 'a', max: 2, queued: 1 })).toBe(prev);
    expect(applySlotsEvent(undefined, null)).toBeUndefined();
  });
});

describe('sessionTitle', () => {
  it('first line, trimmed and shortened', () => {
    expect(sessionTitle({ description: 'fix the bug\nmore' })).toBe('fix the bug');
    expect(sessionTitle({ description: '' })).toBe('(no description)');
    expect(sessionTitle({ description: 'x'.repeat(100) }, 10).length).toBeLessThanOrEqual(11);
  });
});

const row = (seq: number, over: Partial<SessionRow> = {}): SessionRow => ({ ...s(seq, `2026-01-01T00:00:0${seq}Z`), projectId: 'p1', projectName: 'alpha', iteration: 0, effectiveMaxIterations: 5, ...over });
const open = { reviewing: null, implementing: null };
const locked = { reviewing: 'not_resumable_state', implementing: 'not_resumable_state' };

describe('needsYouKind / needsYou (B-030)', () => {
  it('plan, pr and resumable failures need you; running, done and un-resumable failures do not', () => {
    expect(needsYouKind(row(1, { state: 'AWAITING_PLAN_APPROVAL', pendingApproval: 'plan' }))).toBe('plan');
    expect(needsYouKind(row(1, { state: 'AWAITING_PR_APPROVAL', pendingApproval: 'pr' }))).toBe('pr');
    expect(needsYouKind(row(1, { state: 'FAILED', resumable: open }))).toBe('resume');
    expect(needsYouKind(row(1, { state: 'STOPPED', resumable: { reviewing: 'gates_not_passed', implementing: null } }))).toBe('resume');
    expect(needsYouKind(row(1, { state: 'FAILED', resumable: { reviewing: 'no_worktree', implementing: 'no_worktree' } }))).toBeNull();
    expect(needsYouKind(row(1, { state: 'FAILED' }))).toBeNull();
    expect(needsYouKind(row(1, { state: 'IMPLEMENTING', resumable: open }))).toBeNull();
    expect(needsYouKind(row(1, { state: 'PR_CREATED', resumable: locked }))).toBeNull();
  });
  it('lists the longest-waiting first', () => {
    const list = [row(3, { state: 'FAILED', resumable: open }), row(1, { state: 'IMPLEMENTING' }), row(2, { state: 'AWAITING_PLAN_APPROVAL', pendingApproval: 'plan' })];
    expect(needsYou(list).map((n) => [n.task.seq, n.kind])).toEqual([[2, 'plan'], [3, 'resume']]);
  });
});

describe('filters (B-030)', () => {
  const all = [
    row(1, { state: 'IMPLEMENTING' }),
    row(2, { state: 'AWAITING_PLAN_APPROVAL', pendingApproval: 'plan', projectId: 'p2', projectName: 'beta' }),
    row(3, { state: 'PR_CREATED' }),
    row(4, { state: 'FAILED', resumable: locked }),
    row(5, { state: 'CREATED', queued: true }),
  ];
  const seqs = (f: Parameters<typeof filterSessions>[1]) => filterSessions(all, f).map((t) => t.seq);
  it('by status', () => {
    expect(seqs({ status: 'all', projectId: '' })).toEqual([1, 2, 3, 4, 5]);
    expect(seqs({ status: 'needs', projectId: '' })).toEqual([2]);
    expect(seqs({ status: 'running', projectId: '' })).toEqual([1, 5]);
    expect(seqs({ status: 'done', projectId: '' })).toEqual([3]);
    expect(seqs({ status: 'failed', projectId: '' })).toEqual([4]);
  });
  it('by project, combined with status', () => {
    expect(seqs({ status: 'all', projectId: 'p2' })).toEqual([2]);
    expect(seqs({ status: 'done', projectId: 'p2' })).toEqual([]);
    expect(matchesStatus(all[0]!, 'all')).toBe(true);
  });
  it('project options are unique and sorted by name', () => {
    expect(projectOptions(all)).toEqual([{ id: 'p1', name: 'alpha' }, { id: 'p2', name: 'beta' }]);
  });
});

describe('row cells (B-030)', () => {
  it('pipelineMini maps steps, and is empty without steps', () => {
    expect(pipelineMini({})).toEqual([]);
    const cells = pipelineMini({ steps: [{ key: 'plan', status: 'done', iteration: null }, { key: 'implement', status: 'running', iteration: 2 }] });
    expect(cells.map((c) => [c.short, c.status])).toEqual([['Plan', 'done'], ['Impl', 'running']]);
    expect(cells[1]!.title).toBe('Implement: running (round 2)');
  });
  it('model and rounds text', () => {
    expect(modelText({})).toBe('');
    expect(modelText({ effectiveAgents: { implementer: { provider: 'claude', model: 'sonnet' }, reviewer: { provider: 'codex', model: null } } })).toBe('claude/sonnet · codex/default');
    expect(roundsText({ iteration: 0, effectiveMaxIterations: 5 })).toBe('–');
    expect(roundsText({ iteration: 2, effectiveMaxIterations: 5 })).toBe('2/5');
  });
  it('B-082: never shows more rounds than the cap', () => {
    expect(roundCap({ iteration: 3, effectiveMaxIterations: 2 })).toBe(3);
    expect(roundCap({ iteration: 1, effectiveMaxIterations: 2 })).toBe(2);
    expect(roundsText({ iteration: 3, effectiveMaxIterations: 2 })).toBe('3/3');
  });
});
