import { describe, expect, it } from 'vitest';
import { autoRulesText, confidenceText, findingsText, handoffRoute, handoffTone, hasJevCalls, lockSummary, eventsLine, pendingCount, proposalCount, proposalsLine } from './boardPanels';

describe('decision inbox helpers (B-087)', () => {
  const coords = [{ openProposals: [1, 2] }, { openProposals: [3] }];
  it('counts proposals and pending items', () => {
    expect(proposalCount(coords)).toBe(3);
    expect(proposalCount(undefined)).toBe(0);
    expect(pendingCount([{}, {}], coords)).toBe(5);
    expect(pendingCount([], undefined)).toBe(0);
  });
  it('phrases the coordinator line and auto-rules', () => {
    expect(proposalsLine(1)).toBe('1 coordinator proposal — decide in Needs you');
    expect(proposalsLine(3)).toBe('3 coordinator proposals — decide in Needs you');
    expect(eventsLine(1)).toBe('1 harness event — decide in Needs you');
    expect(eventsLine(2)).toBe('2 harness events — decide in Needs you');
    expect(lockSummary([{ held: true, waiting: 2 }, { held: false, waiting: 1 }])).toEqual({ held: 1, waiting: 3 });
    expect(autoRulesText([])).toContain('0 held, 0 waiting');
  });
});

describe('orchestrator / jev helpers (B-088)', () => {
  it('compares the median confidence with the threshold', () => {
    expect(confidenceText({ p50Confidence: 0.75, threshold: 0.8 })).toBe('0.75 < 0.8');
    expect(confidenceText({ p50Confidence: 0.9, threshold: 0.8 })).toBe('0.90 >= 0.8');
    expect(confidenceText({ p50Confidence: null, threshold: 0.8 })).toBe('n/a');
  });
  it('knows when there were no decider calls', () => {
    expect(hasJevCalls({ calls: 0, errors: 0 })).toBe(false);
    expect(hasJevCalls({ calls: 0, errors: 1 })).toBe(true);
  });
});

describe('handoff outbox helpers (B-089)', () => {
  it('shows from → to with a short id fallback', () => {
    expect(handoffRoute({ from: 'abcdefghij', fromSeq: 3, to: 'zzzzzzzzzz', toSeq: 5 })).toBe('#3 → #5');
    expect(handoffRoute({ from: 'abcdefghij', fromSeq: null, to: 'x', toSeq: 5 })).toBe('abcdefgh → #5');
    expect(findingsText(1)).toBe('1 finding');
    expect(findingsText(2)).toBe('2 findings');
    expect(handoffTone('open')).toBe('wait');
    expect(handoffTone('rejected')).toBe('bad');
  });
});
