import { describe, expect, it } from 'vitest';
import { formatAvgDuration, formatRunSummary, gateLabels, groupByProject, layerStatus, passRate, selfTestHeadline, sortGates } from './harness';
import type { GateSelfTestResult, GateStat } from './types';

const g = (o: Partial<GateStat>): GateStat => ({
  projectId: 'p1', gate: 'a', runs: 1, pass: 1, fail: 0, envError: 0, avgDurationMs: null, flaky: false, flakyCount: 0,
  neverFailed: false, lastStatus: 'pass', lastRunAt: '2026-01-01T00:00:00Z', recent: ['pass'], ...o,
});

describe('formatting', () => {
  it('formats durations', () => {
    expect(formatAvgDuration(null)).toBe('-');
    expect(formatAvgDuration(240)).toBe('240 ms');
    expect(formatAvgDuration(1500)).toBe('1.5 s');
    expect(formatAvgDuration(75000)).toBe('1 min 15 s');
  });
  it('summarises runs, omitting zero buckets', () => {
    expect(formatRunSummary(g({ runs: 12, pass: 10, fail: 1, envError: 1 }))).toBe('12 runs: 10 pass, 1 fail, 1 env_error');
    expect(formatRunSummary(g({ runs: 1, pass: 1 }))).toBe('1 run: 1 pass');
    expect(formatRunSummary(g({ runs: 0, pass: 0 }))).toBe('0 runs');
  });
  it('pass rate', () => {
    expect(passRate(g({ runs: 0, pass: 0 }))).toBe('-');
    expect(passRate(g({ runs: 3, pass: 2 }))).toBe('67%');
  });
  it('labels', () => {
    expect(gateLabels(g({ flaky: true, neverFailed: true }))).toEqual(['flaky', 'never-failed']);
    expect(gateLabels(g({}))).toEqual([]);
  });
});

describe('sorting', () => {
  const list = [g({ gate: 'b', runs: 2, avgDurationMs: 100 }), g({ gate: 'a', runs: 5, fail: 3 }), g({ gate: 'c', runs: 5, avgDurationMs: 900 })];
  it('by runs desc, ties by name', () => expect(sortGates(list, 'runs').map((x) => x.gate)).toEqual(['a', 'c', 'b']));
  it('by name asc', () => expect(sortGates(list, 'gate', 'asc').map((x) => x.gate)).toEqual(['a', 'b', 'c']));
  it('null duration sorts last when desc', () => expect(sortGates(list, 'avgDuration').map((x) => x.gate)).toEqual(['c', 'b', 'a']));
  it('does not mutate', () => {
    const copy = [...list];
    sortGates(list, 'fail');
    expect(list).toEqual(copy);
  });
  it('groups by project', () => {
    const m = groupByProject([g({ projectId: 'x' }), g({ projectId: 'y' }), g({ projectId: 'x', gate: 'z' })]);
    expect([...m.keys()]).toEqual(['x', 'y']);
    expect(m.get('x')).toHaveLength(2);
  });
});

describe('layers and self-test', () => {
  it('attaches real state to L1/L2', () => {
    const l = layerStatus({ denylistCount: 3, gateCount: 0, gatesLoaded: true });
    expect(l).toHaveLength(6);
    expect(l[1].status).toBe('3 denylist entries');
    expect(l[2].status).toBe('no gate has run yet');
    expect(layerStatus({ denylistCount: 1, gateCount: 2, gatesLoaded: true })[2].status).toBe('2 gates seen in audit');
    expect(layerStatus({ denylistCount: 0, gateCount: 0, gatesLoaded: false })[2].status).toBe('');
  });
  it('headline', () => {
    const base: GateSelfTestResult = { gate: 'x', status: 'ok', cases: [], missing: [], fixturesDir: '' };
    expect(selfTestHeadline({ ...base, status: 'no_fixtures' }).tone).toBe('idle');
    const c = { kind: 'pass' as const, expected: 'pass' as const, actual: 'pass' as const, ok: true, summary: '', findings: [], durationMs: 1 };
    expect(selfTestHeadline({ ...base, cases: [c, c] }).text).toBe('OK: 2 fixtures behaved');
    const r = selfTestHeadline({ ...base, status: 'failed', cases: [c, { ...c, ok: false }], missing: ['fail'] });
    expect(r).toEqual({ tone: 'bad', text: 'Failed: 1 of 2 fixtures wrong (missing: fail)' });
  });
});
