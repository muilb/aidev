import { describe, expect, it } from 'vitest';
import { applySlotsEvent, recentSessions, sessionDotTone, sessionTitle, slotsFull, slotsText, type SessionLike } from './sessions';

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
    expect(slotsFull({ running: 2, max: 2, queued: 0 })).toBe(true);
    expect(slotsFull({ running: 1, max: 2, queued: 0 })).toBe(false);
    expect(slotsFull(undefined)).toBe(false);
  });
  it('applySlotsEvent ignores other events and malformed payloads', () => {
    const prev = { running: 0, max: 2, queued: 0 };
    expect(applySlotsEvent(prev, { type: 'slots_changed', running: 2, max: 2, queued: 1 })).toEqual({ running: 2, max: 2, queued: 1 });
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
