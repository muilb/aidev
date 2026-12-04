import { describe, expect, it } from 'vitest';
import { gatesLine, handoffLines, jevLine, lockLines, slotPips, slotsLine } from './boardHarness';
import type { BoardHandoff } from './boardPanels';

const jev = (over: Partial<{ calls: number; fallbacks: number; errors: number; p50Confidence: number | null }> = {}) => ({ calls: 0, fallbacks: 0, errors: 0, p50Confidence: null, threshold: 0.8, ...over });
const orch = (gatePass: number, gateFail: number, gateEnvError = 0) => ({ gatePass, gateFail, gateEnvError, approvalsWaiting: 0, prsCreated: 0 });
const handoff = (over: Partial<BoardHandoff> = {}): BoardHandoff => ({ id: 1, status: 'open', from: 't2', fromSeq: 2, to: 't5', toSeq: 5, findingCount: 1, summary: '', createdAt: '', updatedAt: '', ...over });

describe('Harness column (B-105)', () => {
  it('slots: busy out of max, with what waits outside the slots', () => {
    expect(slotsLine({ running: 2, max: 3, queued: 0 })).toEqual({ text: '2 / 3 busy', notes: [], full: false });
    expect(slotsLine({ running: 3, max: 3, queued: 2, waiting: 1 })).toEqual({ text: '3 / 3 busy', notes: ['2 queued', '1 coordinator between turns (no slot held)'], full: true });
    expect(slotPips({ running: 2, max: 3 })).toEqual([true, true, false]);
    expect(slotPips({ running: 5, max: 40 })).toHaveLength(12);
  });
  it('gate locks: only the ones held or awaited, with the project when several are involved', () => {
    const locks = [
      { projectId: 'p1', name: 'db', held: true, waiting: 1 },
      { projectId: 'p1', name: 'project', held: false, waiting: 0 },
    ];
    expect(lockLines(locks, false)).toEqual(['db: held, 1 waiting']);
    expect(lockLines(locks, true)).toEqual(['p1/db: held, 1 waiting']);
    expect(lockLines([], false)).toEqual([]);
  });
  it('Jev: quiet without calls, a warning when it never answers or calls fail, else the counts', () => {
    expect(jevLine(undefined)).toEqual({ text: 'no decider calls in 24h', tone: 'idle' });
    expect(jevLine(jev(), 12).text).toBe('no decider calls in 12h');
    const never = jevLine(jev({ calls: 20, fallbacks: 20 }));
    expect([never.text, never.tone]).toEqual(['Jev never answers · 20 / 20 fallback', 'warn']);
    expect(never.hint).toMatch(/Settings/);
    expect(jevLine(jev({ calls: 4, fallbacks: 1, errors: 1, p50Confidence: 0.9 }))).toMatchObject({ text: '1 decider error · 1 / 4 fallback', tone: 'warn' });
    expect(jevLine(jev({ calls: 4, fallbacks: 1, p50Confidence: 0.9 }))).toMatchObject({ tone: 'ok' });
    expect(jevLine(jev({ calls: 4, fallbacks: 1, p50Confidence: 0.9 })).text).toMatch(/^4 calls · 1 fallback · p50 /);
  });
  it('gate runs: counts, a warning only for runs that could not run', () => {
    expect(gatesLine(undefined)).toEqual({ text: 'no stats', tone: 'idle' });
    expect(gatesLine(orch(0, 0))).toEqual({ text: 'no gate run', tone: 'idle' });
    expect(gatesLine(orch(87, 2))).toEqual({ text: '87 pass · 2 fail', tone: 'ok' });
    expect(gatesLine(orch(3, 0, 1))).toMatchObject({ text: '3 pass · 0 fail · 1 env_error', tone: 'warn' });
  });
  it('handoffs: the open ones by route, else how many were decided, else none', () => {
    expect(handoffLines([])).toEqual(['none']);
    expect(handoffLines([handoff({ status: 'applied' }), handoff({ id: 2, status: 'rejected' })])).toEqual(['none open · 2 decided lately']);
    expect(handoffLines([handoff({ findingCount: 2 }), handoff({ id: 2, status: 'applied' })])).toEqual(['#2 → #5 · 2 findings · awaiting approval']);
  });
});
