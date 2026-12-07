import { describe, expect, it } from 'vitest';
import { ApiError } from './api';
import { childCounts, childStatus, depNote, describeSignoffError, epicSessionRows, isChildRunning, signoffConfirmText, signoffStage, splitLines, type BoardCoordinator, type BoardCoordinatorChild } from './board';
import { coordinatorNow } from './coordinator';

const child = (seq: number, state: string): BoardCoordinatorChild => ({ taskId: `t${seq}`, seq, state, waitingOn: [] });

const coord = (over: Partial<BoardCoordinator> = {}): BoardCoordinator => ({
  taskId: 'c',
  seq: 20,
  projectId: 'p',
  description: 'Epic',
  state: 'AWAITING_PLAN_APPROVAL',
  endReason: null,
  turn: 2,
  maxTurns: 5,
  children: [],
  openProposals: [],
  ...over,
});

describe('coordinator card (B-086)', () => {
  it('counts children: done = PR_CREATED, running = started and not ended', () => {
    expect(childCounts([])).toEqual({ done: 0, running: 0, waiting: 0, ended: 0, total: 0 });
    expect(childCounts([child(1, 'PR_CREATED'), child(2, 'IMPLEMENTING'), child(3, 'AWAITING_PR_APPROVAL'), child(4, 'CREATED'), child(5, 'FAILED'), child(6, 'STOPPED')])).toEqual({ done: 1, running: 2, waiting: 1, ended: 2, total: 6 });
    // B-115: a session that was run again is history; only the session that replaced it counts
    expect(childCounts([{ ...child(5, 'FAILED'), replacedBy: 7 }, child(6, 'PR_CREATED'), child(7, 'IMPLEMENTING')])).toEqual({ done: 1, running: 1, waiting: 0, ended: 0, total: 2 });
    expect(childStatus({ state: 'FAILED', waitingOn: [], replacedBy: 7 })).toEqual({ text: 'failed · run again as #7', tone: 'idle' });
    expect(childStatus({ state: 'STOPPED', waitingOn: [], replacedBy: 9 })).toEqual({ text: 'stopped · run again as #9', tone: 'idle' });
    expect(isChildRunning('REVIEWING')).toBe(true);
    expect(isChildRunning('CREATED')).toBe(false);
    expect(isChildRunning('PR_CREATED')).toBe(false);
  });

  it('lists split parts with their order and dependencies', () => {
    expect(splitLines([])).toEqual([]);
    expect(
      splitLines([
        { key: 'api', description: 'API', taskId: 'a', seq: 12, after: [], stackOn: null },
        { key: 'ui', description: 'UI', taskId: 'b', seq: 14, after: ['api'], stackOn: null },
        { key: 'pow', description: 'pow', taskId: 'c', seq: 17, after: ['ui'], stackOn: 'api' },
        { key: 'gone', description: '', taskId: null, seq: null, after: ['zzz'], stackOn: null },
      ]),
    ).toEqual(['#12 api', '#14 ui · after #12', '#17 pow · on top of #12 · after #14', 'gone · after zzz']);
  });

  it('resolves after / stackOn within the same split only (D-163: keys repeat across splits)', () => {
    expect(
      splitLines([
        { proposalId: 1, key: 'api', description: 'API', taskId: 'a', seq: 12, after: [], stackOn: null },
        { proposalId: 1, key: 'ui', description: 'UI', taskId: 'b', seq: 14, after: ['api'], stackOn: null },
        { proposalId: 2, key: 'api', description: 'API v2', taskId: 'c', seq: 20, after: [], stackOn: null },
        { proposalId: 2, key: 'docs', description: 'docs', taskId: 'd', seq: 21, after: [], stackOn: 'api' },
        { proposalId: 3, key: 'x', description: 'x', taskId: 'e', seq: 30, after: ['ui'], stackOn: null },
      ]),
    ).toEqual(['#12 api', '#14 ui · after #12', '#20 api', '#21 docs · on top of #20', '#30 x · after ui']);
  });

  it('names a child status in the board vocabulary (B-103)', () => {
    const w = [{ taskId: 'x', seq: 3, state: 'IMPLEMENTING', kind: 'stack' }, { taskId: 'y', seq: 5, state: 'CREATED', kind: 'after' }];
    const of = (state: string, waitingOn: BoardCoordinatorChild['waitingOn'] = []) => childStatus({ state, waitingOn });
    expect(of('PR_CREATED')).toEqual({ text: 'PR created', tone: 'ok' });
    expect(of('FAILED')).toEqual({ text: 'failed', tone: 'bad' });
    expect(of('STOPPED')).toEqual({ text: 'stopped', tone: 'idle' });
    expect(of('AWAITING_PR_APPROVAL').text).toBe('needs you');
    expect(of('CREATED', w)).toEqual({ text: 'waiting for #3, #5', tone: 'wait' });
    expect(of('IMPLEMENTING', w).text).toBe('waiting for #3, #5');
    expect(of('CREATED')).toEqual({ text: 'queued', tone: 'idle' });
    expect(of('REVIEWING')).toEqual({ text: 'running', tone: 'run' });
  });

  it('lists the sessions of an epic once: children by #seq with their split name, status and dependency, then parts without a session (B-103)', () => {
    const split = [
      { key: 'api', description: 'API', taskId: 't12', seq: 12, after: [], stackOn: null },
      { key: 'ui', description: 'UI', taskId: 't14', seq: 14, after: [], stackOn: 'api' },
      { key: 'gone', description: '', taskId: null, seq: null, after: ['ui'], stackOn: null },
    ];
    const children = [
      { ...child(14, 'CREATED'), waitingOn: [{ taskId: 't12', seq: 12, state: 'IMPLEMENTING', kind: 'stack' }] },
      child(12, 'PR_CREATED'),
      { ...child(15, 'CREATED'), waitingOn: [{ taskId: 't14', seq: 14, state: 'CREATED', kind: 'after' }] },
    ];
    expect(epicSessionRows({ children, split }).map((r) => [r.seq, r.name, r.status, r.dep])).toEqual([
      [12, 'api', 'PR created', ''],
      [14, 'ui', 'waiting for #12', 'on top of #12'],
      [15, '', 'waiting for #14', ''],
      [null, 'gone', 'no session', 'after #14'],
    ]);
    // B-115: a session that runs another one again carries that one's split name (also over two runs)
    const rerun = [{ ...child(12, 'FAILED'), replacedBy: 16 }, { ...child(16, 'STOPPED'), replacedBy: 17 }, child(17, 'IMPLEMENTING'), child(14, 'CREATED')];
    expect(epicSessionRows({ children: rerun, split: split.slice(0, 2) }).map((r) => [r.seq, r.name, r.status])).toEqual([
      [12, 'api', 'failed · run again as #16'],
      [14, 'ui', 'queued'],
      [16, 'api', 'stopped · run again as #17'],
      [17, 'api', 'running'],
    ]);
    expect(epicSessionRows({ children: [] })).toEqual([]);
    expect(depNote('waiting for #3, #5', 'after #3, after #5')).toBe('');
    expect(depNote('waiting for #3', 'stacked on #3')).toBe('stacked on #3');
    expect(depNote('running', 'after #3')).toBe('after #3');
  });

  it('hides the sign-off button once a sign-off succeeded (D-163)', () => {
    expect(signoffStage({ confirming: false, signedOff: false })).toBe('button');
    expect(signoffStage({ confirming: true, signedOff: false })).toBe('confirm');
    expect(signoffStage({ confirming: false, signedOff: true })).toBe('done');
    expect(signoffStage({ confirming: true, signedOff: true })).toBe('done');
  });

  it('says what the coordinator does now', () => {
    expect(coordinatorNow(coord({ queued: true }))).toBe('queued: waiting for a free slot');
    expect(coordinatorNow(coord({ state: 'CREATED' }))).toBe('queued: waiting for a free slot');
    expect(coordinatorNow(coord({ state: 'PLANNING', turn: 1 }))).toBe('turn 1 / 5: reading the epic');
    expect(coordinatorNow(coord({ state: 'PLANNING', turn: 3, maxTurns: 0, children: [child(1, 'IMPLEMENTING'), child(2, 'CREATED')] }))).toBe('turn 3: reading 2 sessions');
    expect(coordinatorNow(coord({ openProposals: [{ id: 1, kind: 'brief', payload: {} }] }))).toBe('1 proposal waits for you');
    expect(coordinatorNow(coord({ openProposals: [{ id: 1, kind: 'brief', payload: {} }, { id: 2, kind: 'split', payload: {} }] }))).toBe('2 proposals wait for you');
    expect(coordinatorNow(coord())).toBe('waiting: no session yet');
    expect(coordinatorNow(coord({ children: [child(12, 'IMPLEMENTING'), child(14, 'REVIEWING'), child(16, 'CREATED')] }))).toBe('waiting for #12 #14 (#16 queued)');
    expect(coordinatorNow(coord({ children: [child(12, 'IMPLEMENTING'), child(14, 'REVIEWING')] }))).toBe('waiting for #12 #14');
    expect(coordinatorNow(coord({ children: [child(16, 'CREATED'), child(17, 'CREATED')] }))).toBe('waiting: 2 sessions not started yet');
    expect(coordinatorNow(coord({ children: [child(12, 'PR_CREATED'), child(14, 'FAILED')] }))).toBe('every session ended: wraps up next turn');
  });

  it('B-091 / B-092 (D-164): next turn waiting for a slot; turn cap reached with proposals left', () => {
    expect(coordinatorNow(coord({ state: 'AWAITING_PLAN_APPROVAL', turn: 2, slot: 'requested', children: [child(12, 'IMPLEMENTING')] }))).toBe('turn 3 waits for a free slot');
    expect(coordinatorNow(coord({ state: 'AWAITING_PLAN_APPROVAL', turn: 2, slot: 'released', children: [child(12, 'IMPLEMENTING')] }))).toBe('waiting for #12');
    const open = [{ id: 1, kind: 'brief', payload: {} }];
    expect(coordinatorNow(coord({ state: 'AWAITING_PLAN_APPROVAL', turn: 5, maxTurns: 5, openProposals: open }))).toBe('turn cap reached: decide the remaining proposal');
    expect(coordinatorNow(coord({ state: 'AWAITING_PLAN_APPROVAL', turn: 5, maxTurns: 5, openProposals: [...open, { id: 2, kind: 'split', payload: {} }] }))).toBe('turn cap reached: decide the remaining 2 proposals');
    expect(coordinatorNow(coord({ state: 'AWAITING_PLAN_APPROVAL', turn: 4, maxTurns: 5, openProposals: open }))).toBe('1 proposal waits for you');
  });

  it('explains the sign-off and maps its errors (D-162)', () => {
    expect(signoffConfirmText(coord())).toBe('Sign off epic #20? The coordinator stops for good. No proposal is open.');
    expect(signoffConfirmText(coord({ openProposals: [{ id: 1, kind: 'brief', payload: {} }], children: [child(1, 'IMPLEMENTING'), child(2, 'PR_CREATED')] }))).toBe(
      'Sign off epic #20? The coordinator stops for good. The open proposal will be rejected. Its unfinished session keeps running; their PRs need no sign-off.',
    );
    expect(signoffConfirmText(coord({ openProposals: [{ id: 1, kind: 'brief', payload: {} }, { id: 2, kind: 'brief', payload: {} }], children: [child(1, 'IMPLEMENTING'), child(2, 'CREATED')] }))).toMatch(/The 2 open proposals will be rejected\. Its 2 unfinished sessions keep running/);
    expect(describeSignoffError(new ApiError('x', 409, { code: 'terminal' }))).toBe('This coordinator has already ended (or is being stopped).');
    expect(describeSignoffError(new ApiError('raw', 500, {}))).toBe('raw');
    expect(describeSignoffError(new Error('net'))).toBe('net');
  });
});
