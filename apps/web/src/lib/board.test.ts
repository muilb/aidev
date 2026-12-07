import { describe, expect, it } from 'vitest';
import { ApiError } from './api';
import {
  currentStepOf,
  depLabel,
  decideBody,
  describeDecideError,
  eventButtons,
  firstOptions,
  handoffDirection,
  handoffFindings,
  isBoardEvent,
  lockText,
  logLine,
  overlapFiles,
  sessionGroup,
  sessionLabels,
  sortSessions,
  sourceLabel,
  taskRef,
  queuedNote,
  waitingOnText,
} from './board';

const sess = (seq: number, over: Record<string, unknown> = {}) => ({ taskId: `t${seq}`, seq, queued: false, ...over }) as Parameters<typeof sortSessions>[0][number] & { taskId: string };

describe('sortSessions / sessionGroup', () => {
  it('by #seq whatever the state (B-103: a card keeps its place); input untouched', () => {
    const w = [{ taskId: 'x', seq: 9, state: 'IMPLEMENTING', kind: 'after' as const }];
    const input = [sess(5), sess(4, { pendingApproval: 'pr' }), sess(1, { queued: true }), sess(3), sess(2, { waitingOn: w })];
    expect(sortSessions(input).map((s) => s.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(input.map((s) => s.seq)).toEqual([5, 4, 1, 3, 2]);
    expect(sessionGroup(sess(2, { waitingOn: w }))).toBe('paused');
    expect(sessionGroup(sess(1, { queued: true, waitingOn: w }))).toBe('queued');
  });
});

describe('currentStepOf', () => {
  it('uses currentStep, else the running/waiting step, else null', () => {
    const steps = [
      { key: 'plan', status: 'done', iteration: null },
      { key: 'implement', status: 'running', iteration: 1 },
    ] as const;
    expect(currentStepOf({ currentStep: 'gates', steps: [...steps] })).toBe('gates');
    expect(currentStepOf({ currentStep: null, steps: [...steps] })).toBe('implement');
    expect(currentStepOf({ currentStep: null, steps: [{ key: 'plan', status: 'pending', iteration: null }] })).toBeNull();
  });
});

describe('labels', () => {
  const w = [
    { taskId: 'a', seq: 3, state: 'IMPLEMENTING', kind: 'after' as const },
    { taskId: 'b', seq: 5, state: 'CREATED', kind: 'stack' as const },
  ];
  it('waiting on text', () => {
    expect(waitingOnText([])).toBe('');
    expect(waitingOnText(w)).toBe('waiting on #3, #5');
  });
  it('queuedNote gives the dependency as the reason, slots only when nothing else holds the session (B-079)', () => {
    expect(queuedNote({ queued: false, waitingOn: w })).toBe('');
    expect(queuedNote({ queued: true, waitingOn: w })).toContain('#3, #5');
    expect(queuedNote({ queued: true, waitingOn: w })).not.toContain('slots');
    expect(queuedNote({ queued: true, waitingOn: [] })).toContain('all parallel slots are busy');
    expect(queuedNote({ queued: true })).toContain('all parallel slots are busy');
  });
  it('depLabel for lists', () => {
    expect(depLabel({})).toBe('');
    expect(depLabel({ paused: true })).toBe('paused');
    expect(depLabel({ waitingOn: w })).toBe('waiting on #3, #5');
    expect(depLabel({ waitingOn: w, paused: true })).toBe('paused, waiting on #3, #5');
  });
  it('queued, paused, waiting on, approval', () => {
    expect(sessionLabels({ queued: true, pendingApproval: undefined, waitingOn: undefined }).map((l) => l.key)).toEqual(['queued']);
    expect(sessionLabels({ queued: false, waitingOn: w }).map((l) => l.text)).toEqual(['paused', 'waiting on #3, #5']);
    expect(sessionLabels({ queued: true, waitingOn: w }).map((l) => l.key)).toEqual(['queued', 'waiting_on']);
    expect(sessionLabels({ queued: false, pendingApproval: 'pr' }).map((l) => l.text)).toEqual(['needs PR approval']);
    expect(sessionLabels({ queued: false })).toEqual([]);
  });
});

describe('events', () => {
  it('which SSE events refetch the board', () => {
    for (const t of ['task_state', 'awaiting_approval', 'approval', 'overlap_detected', 'slots_changed', 'deps_changed', 'task_paused', 'task_unpaused', 'cross_event_decided']) expect(isBoardEvent({ type: t })).toBe(true);
    expect(isBoardEvent({ type: 'hello' })).toBe(false);
    expect(isBoardEvent({ type: 'tool_call' })).toBe(false);
    expect(isBoardEvent(null)).toBe(false);
  });
  it('source labels', () => {
    expect(sourceLabel('harness_detected')).toBe('HARNESS DETECTED');
    expect(sourceLabel('harness_rule')).toBe('HARNESS RULE');
    expect(sourceLabel('coordinator')).toBe('COORDINATOR');
    expect(sourceLabel('something_new')).toBe('SOMETHING NEW');
  });
  it('event kind to buttons', () => {
    expect(eventButtons({ kind: 'overlap', taskIds: ['a', 'b'] }).map((b) => b.action)).toEqual(['sequence', 'stack', 'ignore']);
    expect(eventButtons({ kind: 'overlap', taskIds: ['a', 'b', 'c'] }).map((b) => b.action)).toEqual(['ignore']);
    expect(eventButtons({ kind: 'base_moved', taskIds: ['a'] })).toEqual([]);
  });
  it('handoff: approve / reject buttons, findings, direction, decide body without `first`', () => {
    expect(eventButtons({ kind: 'handoff', taskIds: ['a', 'b'] }).map((b) => [b.action, b.choosesFirst])).toEqual([
      ['approve', false],
      ['reject', false],
    ]);
    const payload = { from: 'ta', to: 'tb', findings: [{ file: 'api.ts', line: 3, message: 'null check' }, { file: '', line: 0, message: 'general' }, { nope: 1 }] };
    expect(handoffFindings(payload)).toEqual(['api.ts:3 null check', 'general']);
    expect(handoffFindings(null)).toEqual([]);
    expect(handoffDirection(payload, [{ taskId: 'ta', seq: 1 }, { taskId: 'tb', seq: 2 }])).toBe('#1 → #2');
    expect(handoffDirection({}, [])).toBeNull();
    expect(decideBody('approve', 'ta')).toEqual({ action: 'approve' });
    expect(sourceLabel('harness_detected')).toBe('HARNESS DETECTED');
  });
  it('overlap files, refs, first options, decide body', () => {
    expect(overlapFiles({ files: ['a.ts', 3, 'b.ts'] })).toEqual(['a.ts', 'b.ts']);
    expect(overlapFiles(null)).toEqual([]);
    const sessions = [{ taskId: 'ta', seq: 1 }];
    expect(taskRef('ta', sessions)).toBe('#1');
    expect(taskRef('0123456789abc', sessions)).toBe('01234567');
    expect(firstOptions(['ta', 'tb'], sessions)).toEqual([
      { value: '', label: 'Default order' },
      { value: 'ta', label: '#1 first' },
      { value: 'tb', label: 'tb first' },
    ]);
    expect(decideBody('sequence', '')).toEqual({ action: 'sequence' });
    expect(decideBody('sequence', 'ta')).toEqual({ action: 'sequence', first: 'ta' });
    expect(decideBody('ignore', 'ta')).toEqual({ action: 'ignore' });
  });
});

describe('describeDecideError', () => {
  it('409 stack_started with hint fork points at the session to fork', () => {
    const e = new ApiError('task #2 has already started', 409, { error: 'x', code: 'stack_started', hint: 'fork' });
    const d = describeDecideError(e, ['ta', 'tb'], '');
    expect(d.forkTaskId).toBe('ta');
    expect(d.message).toMatch(/Fork/);
    expect(describeDecideError(e, ['ta', 'tb'], 'tb').forkTaskId).toBe('tb');
  });
  it('other coded errors have a message and no fork', () => {
    expect(describeDecideError(new ApiError('x', 409, { code: 'not_open' }), ['a', 'b'], '')).toEqual({ message: 'This event was already decided.' });
    expect(describeDecideError(new ApiError('boom', 500), ['a'], '')).toEqual({ message: 'boom' });
    expect(describeDecideError(new Error('net'), ['a'], '')).toEqual({ message: 'net' });
  });
});

describe('log and locks', () => {
  it('log line', () => {
    const base = { id: 1, ts: '', taskId: 't', actor: 'gate' };
    expect(logLine({ ...base, seq: 2, type: 'task_state', payload: { from: 'A', to: 'B' } })).toBe('#2 task state: A → B');
    expect(logLine({ ...base, seq: null, type: 'flow_selected', payload: {} })).toBe('flow selected');
    expect(logLine({ ...base, seq: 76, type: 'agent_retry', payload: { phase: 'plan', attempt: 2, retries: 3, waitMs: 90_000, error: 'API Error: 529 Overloaded' } })).toBe('#76 agent retry: plan, retry 2 of 3 in 90 s');
    expect(logLine({ ...base, seq: 77, type: 'agent_retry', payload: { phase: 'implement', step: 'test', attempt: 1, retries: 3, waitMs: 30_000 } })).toBe('#77 agent retry: test, retry 1 of 3 in 30 s');
    expect(logLine({ ...base, seq: 1, type: 'overlap_detected', payload: { files: ['x', 'y'] } })).toBe('#1 overlap detected: x, y');
  });
  it('lock text', () => {
    expect(lockText({ held: false, waiting: 0 })).toBe('free');
    expect(lockText({ held: true, waiting: 0 })).toBe('held');
    expect(lockText({ held: true, waiting: 2 })).toBe('held, 2 waiting');
  });
});
