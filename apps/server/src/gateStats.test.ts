import { describe, expect, it } from 'vitest';
import { buildGateStats, type GateAuditRow } from './gateStats.js';

let n = 0;
const commit = (taskId: string, iteration: number, sha: string | null, projectId = 'p1'): GateAuditRow => ({
  projectId,
  taskId,
  ts: `2026-01-01T00:00:${String(n++).padStart(2, '0')}Z`,
  type: 'commit',
  payload: { iteration, sha },
});
const gates = (
  taskId: string,
  iteration: number,
  results: { gate: string; status: string; scriptHash?: string; durationMs?: number }[],
  projectId = 'p1',
): GateAuditRow => ({
  projectId,
  taskId,
  ts: `2026-01-01T00:00:${String(n++).padStart(2, '0')}Z`,
  type: 'gate_results',
  payload: { stage: 'g1', iteration, attempt: 1, results },
});
const find = (r: ReturnType<typeof buildGateStats>, gate: string, projectId = 'p1') => r.gates.find((g) => g.gate === gate && g.projectId === projectId)!;

describe('buildGateStats', () => {
  it('counts runs, statuses and average duration; ignores other event types', () => {
    const r = buildGateStats([
      commit('t1', 1, 'a'),
      gates('t1', 1, [{ gate: 'test', status: 'pass', durationMs: 100 }, { gate: 'lint', status: 'env_error' }]),
      commit('t1', 2, 'b'),
      gates('t1', 2, [{ gate: 'test', status: 'fail', durationMs: 300 }]),
      { projectId: 'p1', taskId: 't1', ts: 'x', type: 'review', payload: {} },
    ]);
    expect(find(r, 'test')).toMatchObject({ runs: 2, pass: 1, fail: 1, envError: 0, avgDurationMs: 200, flaky: false, lastStatus: 'fail', recent: ['pass', 'fail'] });
    expect(find(r, 'lint')).toMatchObject({ runs: 1, envError: 1, avgDurationMs: null });
  });

  it('flaky: same sha and scriptHash with different results; different sha or hash is not flaky', () => {
    const r = buildGateStats([
      commit('t1', 1, 'a'),
      gates('t1', 1, [{ gate: 'flaky', status: 'pass', scriptHash: 'h' }, { gate: 'rehash', status: 'pass', scriptHash: 'h1' }, { gate: 'moved', status: 'pass', scriptHash: 'h' }]),
      gates('t1', 1, [{ gate: 'flaky', status: 'fail', scriptHash: 'h' }, { gate: 'rehash', status: 'fail', scriptHash: 'h2' }]),
      commit('t1', 2, 'b'),
      gates('t1', 2, [{ gate: 'moved', status: 'fail', scriptHash: 'h' }]),
    ]);
    expect(find(r, 'flaky')).toMatchObject({ flaky: true, flakyCount: 1 });
    expect(find(r, 'rehash').flaky).toBe(false);
    expect(find(r, 'moved').flaky).toBe(false);
  });

  it('plan stage (iteration 0, no commit) and null sha never count as flaky', () => {
    const r = buildGateStats([
      gates('t1', 0, [{ gate: 'plan', status: 'pass', scriptHash: 'h' }]),
      gates('t1', 0, [{ gate: 'plan', status: 'fail', scriptHash: 'h' }]),
    ]);
    expect(find(r, 'plan').flaky).toBe(false);
  });

  it('neverFailed after minRuns passes; one fail or too few runs clears it; projects are separate', () => {
    const rows: GateAuditRow[] = [];
    for (let i = 0; i < 20; i++) rows.push(gates('t1', 0, [{ gate: 'a', status: i % 5 === 0 ? 'env_error' : 'pass' }]));
    for (let i = 0; i < 19; i++) rows.push(gates('t1', 0, [{ gate: 'b', status: 'pass' }]));
    for (let i = 0; i < 20; i++) rows.push(gates('t1', 0, [{ gate: 'c', status: i === 7 ? 'fail' : 'pass' }]));
    rows.push(gates('t2', 0, [{ gate: 'a', status: 'pass' }], 'p2'));
    const r = buildGateStats(rows);
    expect(find(r, 'a').neverFailed).toBe(true);
    expect(find(r, 'b').neverFailed).toBe(false);
    expect(find(r, 'c').neverFailed).toBe(false);
    expect(find(r, 'a', 'p2')).toMatchObject({ runs: 1, neverFailed: false });
    expect(buildGateStats(rows, 19).gates.find((g) => g.gate === 'b')!.neverFailed).toBe(true);
  });
});
