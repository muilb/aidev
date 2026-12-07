import { describe, expect, it } from 'vitest';
import { ApiError } from './api';
import { childDepLabel, coordinatorStatus, describeCoordinatorCreateError, describeProposalError, isBoardEvent, proposalSummary, proposalTitle, rejectBody, turnText } from './board';

describe('coordinator strip (B-064b)', () => {
  const known = [
    { taskId: 'ta', seq: 3 },
    { taskId: 'tb', seq: 5 },
  ];
  it('summarises each proposal kind', () => {
    expect(proposalSummary('split', { tasks: [{ key: 'api', description: 'Build   the API' }, { key: 'ui', description: 'x'.repeat(200), dependsOn: ['api'] }] })).toEqual(['api: Build the API', `ui: ${'x'.repeat(117)}... (after api)`]);
    expect(proposalSummary('split', { tasks: [{ key: 'div', description: 'a' }, { key: 'pow', description: 'b', stackOn: 'div', dependsOn: ['div', 'x'] }] })).toEqual(['div: a', 'pow: b (on top of div; after x)']);
    // B-110: each part shows the flow its session will run: its own, else the one chosen for the epic.
    expect(proposalSummary('split', { tasks: [{ key: 'a', description: 'a' }, { key: 'b', description: 'b', flow: 'bugfix', dependsOn: ['a'] }] }, [], 'test-first')).toEqual(['a: a (flow test-first)', 'b: b (after a; flow bugfix)']);
    expect(proposalSummary('split', { tasks: [{ key: 'a', description: 'a' }, { key: 'b', description: 'b', flow: 'quick' }] }, [], null)).toEqual(['a: a', 'b: b (flow quick)']);
    expect(proposalSummary('depends_on', { taskId: 'tb', dependsOn: 'ta' }, known)).toEqual(['#5 starts after #3']);
    expect(proposalSummary('stack', { taskId: 'tb', on: 'zzzzzzzzzzzz' }, known)).toEqual(['#5 is stacked on zzzzzzzz']);
    expect(proposalSummary('brief', { text: 'Use the v2 API' })).toEqual(['Use the v2 API']);
    expect(proposalSummary('split', null)).toEqual([]);
    expect(proposalSummary('split', { tasks: 'nope' })).toEqual([]);
    expect(proposalSummary('handoff', {})).toEqual([]);
    expect(proposalTitle('depends_on')).toBe('Add dependency');
  });

  it('labels dependencies of a child and the turn / status of the coordinator', () => {
    expect(childDepLabel({ waitingOn: [] })).toBe('');
    expect(childDepLabel({ waitingOn: [{ taskId: 'a', seq: 3, state: 'x', kind: 'after' }, { taskId: 'b', seq: 4, state: 'x', kind: 'stack' }] })).toBe('after #3, stacked on #4');
    expect(turnText({ turn: 2, maxTurns: 5 })).toBe('turn 2/5');
    expect(turnText({ turn: 2, maxTurns: 0 })).toBe('turn 2');
    expect(coordinatorStatus({ state: 'PLANNING', endReason: null, openProposals: [] })).toBe('thinking');
    expect(coordinatorStatus({ state: 'AWAITING_PLAN_APPROVAL', endReason: null, openProposals: [{ id: 1, kind: 'brief', payload: {} }] })).toBe('waiting for your decision');
    expect(coordinatorStatus({ state: 'AWAITING_PLAN_APPROVAL', endReason: null, openProposals: [] })).toBe('waiting for its sessions');
    // B-091 / B-092 (D-164)
    expect(coordinatorStatus({ state: 'AWAITING_PLAN_APPROVAL', endReason: null, openProposals: [], slot: 'requested' })).toBe('waiting for a free slot');
    expect(coordinatorStatus({ state: 'AWAITING_PLAN_APPROVAL', endReason: null, openProposals: [{ id: 1, kind: 'brief', payload: {} }], turn: 3, maxTurns: 3 })).toBe('turn cap reached: waiting for your decision');
    expect(coordinatorStatus({ state: 'STOPPED', endReason: 'coordinator_done', openProposals: [] })).toBe('done');
    expect(coordinatorStatus({ state: 'STOPPED', endReason: 'user_stop', openProposals: [] })).toBe('stopped (user stop)');
  });

  it('maps approve and create errors', () => {
    expect(describeProposalError(new ApiError('boom', 409, { code: 'cycle' }))).toMatch(/cycle/);
    expect(describeProposalError(new ApiError('boom', 409, { code: 'stack_started', hint: 'fork' }))).toMatch(/Fork/);
    expect(describeProposalError(new ApiError('raw message', 400, { code: 'weird' }))).toBe('raw message');
    expect(describeProposalError(new Error('net'))).toBe('net');
    expect(describeCoordinatorCreateError(new ApiError('x', 409, { code: 'coordinator_slots' }))).toBeNull(); // B-091: no such cap any more
    expect(describeCoordinatorCreateError(new ApiError('x', 409, { code: 'coordinator_disabled' }))).toMatch(/Settings/);
    expect(describeCoordinatorCreateError(new ApiError('x', 409, { code: 'other' }))).toBeNull();
    expect(describeCoordinatorCreateError(new ApiError('x', 400, { code: 'coordinator_disabled' }))).toBeNull();
    expect(rejectBody('  ')).toEqual({});
    expect(rejectBody(' too big ')).toEqual({ reason: 'too big' });
    expect(isBoardEvent({ type: 'proposals_created' })).toBe(true);
    expect(isBoardEvent({ type: 'proposal_decided' })).toBe(true);
  });
});
