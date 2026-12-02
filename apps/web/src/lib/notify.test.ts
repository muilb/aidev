import { describe, expect, it } from 'vitest';
import { afterPermission, detectNeedsTransitions, loadNotifyEnabled, needsSnapshot, notificationContent, NOTIFY_KEY, saveNotifyEnabled, toggleOutcome } from './notify';
import type { SessionRow } from './sessions';

const row = (seq: number, over: Partial<SessionRow> = {}): SessionRow => ({
  id: `t${seq}`, seq, description: `do thing ${seq}`, state: 'IMPLEMENTING', pendingApproval: null, queued: false,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', projectId: 'p', projectName: 'alpha', iteration: 1, effectiveMaxIterations: 5, ...over,
});
const waitingPlan = (seq: number) => row(seq, { state: 'AWAITING_PLAN_APPROVAL', pendingApproval: 'plan' });
const failedOpen = (seq: number) => row(seq, { state: 'FAILED', resumable: { reviewing: null, implementing: null } });

describe('detectNeedsTransitions', () => {
  it('first load announces nothing but records what is waiting', () => {
    const r = detectNeedsTransitions(undefined, [waitingPlan(1), row(2)]);
    expect(r.fresh).toEqual([]);
    expect([...r.next]).toEqual([['t1', 'plan']]);
  });
  it('a running session that starts waiting is announced once', () => {
    const a = detectNeedsTransitions(undefined, [row(1)]);
    const b = detectNeedsTransitions(a.next, [waitingPlan(1)]);
    expect(b.fresh.map((f) => [f.task.id, f.kind])).toEqual([['t1', 'plan']]);
    const c = detectNeedsTransitions(b.next, [waitingPlan(1)]);
    expect(c.fresh).toEqual([]);
  });
  it('a change of kind (plan -> pr) and a new waiting session are announced', () => {
    const a = detectNeedsTransitions(undefined, [waitingPlan(1)]);
    const b = detectNeedsTransitions(a.next, [row(1, { state: 'AWAITING_PR_APPROVAL', pendingApproval: 'pr' }), waitingPlan(2)]);
    expect(b.fresh.map((f) => [f.task.id, f.kind])).toEqual([['t1', 'pr'], ['t2', 'plan']]);
  });
  it('failing in a resumable way counts; leaving and re-entering announces again', () => {
    const a = detectNeedsTransitions(undefined, [row(1)]);
    const b = detectNeedsTransitions(a.next, [failedOpen(1)]);
    expect(b.fresh.map((f) => f.kind)).toEqual(['resume']);
    const c = detectNeedsTransitions(b.next, [row(1)]); // resumed
    expect(c.fresh).toEqual([]);
    const d = detectNeedsTransitions(c.next, [failedOpen(1)]);
    expect(d.fresh.map((f) => f.kind)).toEqual(['resume']);
  });
  it('a failure that cannot be resumed is not announced', () => {
    const a = detectNeedsTransitions(undefined, [row(1)]);
    const b = detectNeedsTransitions(a.next, [row(1, { state: 'FAILED', resumable: { reviewing: 'no_worktree', implementing: 'no_worktree' } })]);
    expect(b.fresh).toEqual([]);
    expect(needsSnapshot([row(1)]).size).toBe(0);
  });
});

describe('toggleOutcome', () => {
  it('off always works; on asks only from "default"', () => {
    expect(toggleOutcome('granted', false)).toEqual({ enabled: false, ask: false });
    expect(toggleOutcome('denied', false)).toEqual({ enabled: false, ask: false });
    expect(toggleOutcome('default', true)).toEqual({ enabled: true, ask: true });
    expect(toggleOutcome('granted', true)).toEqual({ enabled: true, ask: false });
  });
  it('denied or unsupported keeps it off with a reason', () => {
    expect(toggleOutcome('denied', true)).toMatchObject({ enabled: false, ask: false });
    expect(toggleOutcome('denied', true).message).toMatch(/blocked/);
    expect(toggleOutcome('unsupported', true).message).toMatch(/does not support/);
  });
  it('after the prompt', () => {
    expect(afterPermission('granted').enabled).toBe(true);
    expect(afterPermission('denied').enabled).toBe(false);
    expect(afterPermission('default').enabled).toBe(false); // prompt dismissed without an answer
  });
});

describe('storage', () => {
  const mem = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  };
  const throwing = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
  };
  it('round trip', () => {
    const s = mem();
    expect(loadNotifyEnabled(s)).toBe(false);
    expect(saveNotifyEnabled(s, true)).toBe(true);
    expect(s.getItem(NOTIFY_KEY)).toBe('1');
    expect(loadNotifyEnabled(s)).toBe(true);
    saveNotifyEnabled(s, false);
    expect(loadNotifyEnabled(s)).toBe(false);
  });
  it('never throws when storage is missing or blocked', () => {
    expect(loadNotifyEnabled(null)).toBe(false);
    expect(loadNotifyEnabled(throwing)).toBe(false);
    expect(saveNotifyEnabled(undefined, true)).toBe(false);
    expect(saveNotifyEnabled(throwing, true)).toBe(false);
  });
});

describe('notificationContent', () => {
  it('title, body and a tag per session and kind', () => {
    const c = notificationContent(row(7, { description: 'Add login\nmore' }), 'plan');
    expect(c.title).toBe('Session #7 needs you');
    expect(c.body).toBe('Plan needs approval: Add login (alpha)');
    expect(c.tag).toBe('aidev-t7-plan');
  });
});
