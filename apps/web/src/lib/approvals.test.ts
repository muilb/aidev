import { describe, expect, it } from 'vitest';
import { ApiError } from './api';
import {
  approvalsBody,
  approvalsLabel,
  canChangeApproval,
  describeApprovalsError,
  describeEpicChange,
  endedEpic,
  epicFlag,
  groupState,
  initialPartApprovals,
  openChildren,
  setAllParts,
  setPart,
  splitApprovalsSummary,
  splitPartKeys,
} from './approvals';
import { buildSwimlane, type SwimEvent, type SwimStep } from './swimlane';
import { applyEvents, emptyTimeline } from './timeline';

const ON = { plan: true, pr: true };
const OFF = { plan: false, pr: false };
const KEYS = ['db', 'api', 'ui'];

describe('approvals of a split (B-106)', () => {
  it('reads the part keys of a split payload, in order, once each', () => {
    expect(splitPartKeys({ tasks: [{ key: 'db', description: 'x' }, { key: 'api' }, { key: 'db' }, { description: 'no key' }, null] })).toEqual(['db', 'api']);
    expect(splitPartKeys({ text: 'a brief' })).toEqual([]);
    expect(splitPartKeys(null)).toEqual([]);
  });

  it('every part starts from the epic; one part or all parts can be changed', () => {
    const start = initialPartApprovals(KEYS, { plan: true, pr: false });
    expect(start).toEqual({ db: { plan: true, pr: false }, api: { plan: true, pr: false }, ui: { plan: true, pr: false } });
    const one = setPart(start, 'api', 'plan', false, ON);
    expect(one.api).toEqual({ plan: false, pr: false });
    expect(start.api).toEqual({ plan: true, pr: false }); // not mutated
    expect(setPart({}, 'new', 'pr', false, ON).new).toEqual({ plan: true, pr: false }); // a missing part starts from the fallback
    const all = setAllParts(one, KEYS, 'pr', true, ON);
    expect(KEYS.map((k) => all[k]!.pr)).toEqual([true, true, true]);
    expect(all.api!.plan).toBe(false);
  });

  it('groupState: all, none, mixed', () => {
    expect(groupState([true, true])).toBe('all');
    expect(groupState([false, false])).toBe('none');
    expect(groupState([true, false])).toBe('mixed');
    expect(groupState([])).toBe('none');
  });

  it('the approve body holds only the parts that differ from the epic; none → undefined', () => {
    const start = initialPartApprovals(KEYS, ON);
    expect(approvalsBody(start, KEYS, ON)).toBeUndefined();
    const changed = setPart(setPart(start, 'api', 'plan', false, ON), 'ui', 'pr', false, ON);
    expect(approvalsBody(changed, KEYS, ON)).toEqual({ api: { plan: false, pr: true }, ui: { plan: true, pr: false } });
    expect(approvalsBody(setPart(changed, 'api', 'plan', true, ON), KEYS, ON)).toEqual({ ui: { plan: true, pr: false } }); // changed back
    expect(approvalsBody({ stale: OFF }, KEYS, ON)).toBeUndefined(); // a key that is not a part is never sent
  });

  it('says what the user will be asked', () => {
    const start = initialPartApprovals(KEYS, ON);
    expect(splitApprovalsSummary(start, KEYS, ON)).toBe('You approve the plan of all 3 sessions and the PR of all 3 sessions.');
    expect(splitApprovalsSummary(setPart(setAllParts(start, KEYS, 'plan', false, ON), 'db', 'plan', true, ON), KEYS, ON)).toBe('You approve the plan of 1 and the PR of all 3 sessions.');
    expect(splitApprovalsSummary(setAllParts(start, KEYS, 'plan', false, ON), KEYS, ON)).toBe('You approve the PR of all 3 sessions.');
    expect(splitApprovalsSummary(initialPartApprovals(KEYS, OFF), KEYS, OFF)).toBe('All 3 sessions run to their PR without asking you.');
    expect(splitApprovalsSummary(initialPartApprovals(['x'], ON), ['x'], ON)).toBe('You approve the plan and the PR of this session.');
    expect(splitApprovalsSummary(initialPartApprovals(['x'], OFF), ['x'], OFF)).toBe('The session runs to its PR without asking you.');
    expect(splitApprovalsSummary({}, [], ON)).toBe('');
  });

  it('labels a setting', () => {
    expect(approvalsLabel(ON)).toBe('plan + PR');
    expect(approvalsLabel({ plan: false, pr: true })).toBe('PR');
    expect(approvalsLabel(OFF)).toBe('none');
  });
});

const kid = (seq: number, state: string, approvePlan: boolean, approvePR: boolean) => ({ taskId: `t${seq}`, seq, state, approvePlan, approvePR });

describe('approvals of an epic (B-106)', () => {
  it('only sessions without a PR count', () => {
    expect(openChildren([kid(1, 'PR_CREATED', true, true), kid(2, 'CREATED', true, true), kid(3, 'FAILED', true, true)]).map((c) => c.seq)).toEqual([2, 3]);
  });

  it('a checkbox shows what the open sessions ask: all, none, or mixed with a count', () => {
    const epic = { approvePlan: true, approvePR: false, children: [kid(1, 'PR_CREATED', false, true), kid(2, 'PLANNING', true, false), kid(3, 'CREATED', true, true)] };
    expect(epicFlag(epic, 'plan')).toEqual({ state: 'all', note: '' }); // the finished #1 does not count
    expect(epicFlag(epic, 'pr')).toEqual({ state: 'mixed', note: '1 of 2 sessions' });
    expect(epicFlag({ ...epic, children: [kid(2, 'CREATED', false, false)] }, 'plan')).toEqual({ state: 'none', note: '' });
  });

  it('with no open session it shows the setting of the epic (what a later split starts from)', () => {
    expect(epicFlag({ approvePlan: true, approvePR: false, children: [] }, 'plan').state).toBe('all');
    expect(epicFlag({ approvePlan: true, approvePR: false, children: [kid(1, 'PR_CREATED', false, true)] }, 'pr').state).toBe('none');
    // an older server sends no flags on the children
    expect(epicFlag({ approvePlan: true, approvePR: true, children: [{ taskId: 'a', seq: 1, state: 'CREATED' }] }, 'plan').state).toBe('all');
  });

  it('describes what a change did', () => {
    const epic = { taskId: 'c', children: [kid(4, 'AWAITING_PLAN_APPROVAL', true, true), kid(5, 'CREATED', true, true)] };
    expect(describeEpicChange({ changed: ['c', 't4', 't5'], skipped: [] }, epic)).toBe('Changed 2 sessions. New sessions of this epic start with this setting.');
    expect(describeEpicChange({ changed: ['c', 't5'], skipped: [{ taskId: 't4', reason: 'waiting' }, { taskId: 'zz', reason: 'finished' }] }, epic)).toBe(
      'Changed 1 session. #4 waits for an approval right now: decide it in Needs you. New sessions of this epic start with this setting.',
    );
    expect(describeEpicChange({ changed: ['c'], skipped: [] }, epic)).toBe('No session was changed. New sessions of this epic start with this setting.');
  });
});

describe('approvals of one session (B-106)', () => {
  it('can change until the PR exists, but not turn off the approval it waits for', () => {
    expect(canChangeApproval({ state: 'CREATED' }, 'plan', true)).toBe(true);
    expect(canChangeApproval({ state: 'AWAITING_PLAN_APPROVAL' }, 'plan', true)).toBe(false);
    expect(canChangeApproval({ state: 'AWAITING_PLAN_APPROVAL' }, 'pr', true)).toBe(true);
    expect(canChangeApproval({ state: 'AWAITING_PR_APPROVAL' }, 'pr', true)).toBe(false);
    expect(canChangeApproval({ state: 'FAILED' }, 'pr', false)).toBe(true); // it may be resumed
    expect(canChangeApproval({ state: 'PR_CREATED' }, 'pr', false)).toBe(false);
  });

  it('explains an error by its code', () => {
    expect(describeApprovalsError(new ApiError('x', 409, { code: 'waiting' }))).toMatch(/waiting for this approval right now/);
    expect(describeApprovalsError(new ApiError('x', 409, { code: 'finished' }))).toMatch(/created its PR/);
    expect(describeApprovalsError(new ApiError('Not Found', 404))).toMatch(/cannot change approvals yet/);
    expect(describeApprovalsError(new ApiError('odd', 500, { code: 'zzz' }))).toBe('odd');
    expect(describeApprovalsError(new Error('offline'))).toBe('offline');
  });
});

describe('swimlane follows approvals_changed (B-106)', () => {
  const steps: SwimStep[] = [
    { id: 'plan', kind: 'plan' },
    { id: 'approve_plan', kind: 'approval', point: 'plan' },
    { id: 'implement', kind: 'implement' },
    { id: 'approve_pr', kind: 'approval', point: 'pr' },
  ];
  let id = 0;
  const ev = (type: string, data: Record<string, unknown>): SwimEvent => ({ id: ++id, type, actor: 'system', data });
  const statusOf = (events: SwimEvent[], step: string) => buildSwimlane(steps, events).rows.find((r) => r.key === 'you')!.cells.find((c) => c.stepId === step)!.status;

  it('an approval step that has not run is skipped or back to pending', () => {
    const created = ev('task_created', { approvePlan: true, approvePR: false });
    expect(statusOf([created], 'approve_plan')).toBe('pending');
    expect(statusOf([created], 'approve_pr')).toBe('skipped');
    const changed = [created, ev('approvals_changed', { approvePlan: false, approvePR: true })];
    expect(statusOf(changed, 'approve_plan')).toBe('skipped');
    expect(statusOf(changed, 'approve_pr')).toBe('pending');
  });

  it('an approval the session waits for is left as it is', () => {
    const events = [ev('task_created', { approvePlan: true, approvePR: false }), ev('task_state', { to: 'AWAITING_PLAN_APPROVAL', iteration: 0 }), ev('approvals_changed', { approvePlan: false, approvePR: false })];
    expect(statusOf(events, 'approve_plan')).not.toBe('skipped');
  });
});

describe('timeline shows approvals_changed (B-106)', () => {
  it('one line with the setting before and after', () => {
    const titles = (data: Record<string, unknown>) =>
      applyEvents(emptyTimeline, [{ id: 1, ts: '2026-01-01T00:00:00.000Z', type: 'approvals_changed', data }])
        .sections.flatMap((s) => s.items)
        .map((i) => (i.kind === 'info' ? i.title : i.kind));
    expect(titles({ approvePlan: false, approvePR: true, previous: { approvePlan: true, approvePR: true } })).toEqual(['Approvals changed: plan + PR → PR']);
    expect(titles({ approvePlan: false, approvePR: false, previous: { approvePlan: true, approvePR: false }, epicTaskId: 'c' })).toEqual(['Approvals changed for the epic: plan → none']);
  });

  it('B-107: the epic of an ended coordinator, from its session page', () => {
    const task = { id: 'c', approvePlan: true, approvePR: true };
    const sessions = [
      { id: 't1', seq: 58, state: 'PR_CREATED', approvePlan: true, approvePR: true },
      { id: 't2', seq: 59, state: 'IMPLEMENTING', approvePlan: true, approvePR: false },
      { id: 't3', seq: 60, state: 'AWAITING_PLAN_APPROVAL', approvePlan: true, approvePR: true },
    ];
    const epic = endedEpic(task, sessions)!;
    expect(epic).toMatchObject({ taskId: 'c', ended: true });
    // The sessions without a PR decide the checkboxes, as on the board.
    expect(epicFlag(epic, 'plan')).toEqual({ state: 'all', note: '' });
    expect(epicFlag(epic, 'pr')).toEqual({ state: 'mixed', note: '1 of 2 sessions' });
    // No "new sessions" sentence: an ended coordinator creates none.
    expect(describeEpicChange({ changed: ['c', 't3'], skipped: [] }, epic)).toBe('Changed 1 session.');
    expect(describeEpicChange({ changed: ['c'], skipped: [{ taskId: 't3', reason: 'waiting' }] }, epic)).toBe('No session was changed. #60 waits for an approval right now: decide it in Needs you.');
    // Nothing left to change (every session created its PR), or an older server without the sessions' flags: no control.
    expect(endedEpic(task, [sessions[0]!])).toBeUndefined();
    expect(endedEpic(task, [{ id: 't2', seq: 59, state: 'IMPLEMENTING' }])).toBeUndefined();
    expect(endedEpic(task, [])).toBeUndefined();
  });
});
