import type { GateRunStatus, GateSelfTestResult, GateStat } from './types';

/** B-047: pure helpers for the Harness screen. */

export interface HarnessLayer {
  id: string;
  title: string;
  description: string;
}

/** Static L0-L5 diagram; real state is attached by `layerStatus`. */
export const HARNESS_LAYERS: HarnessLayer[] = [
  { id: 'L0', title: 'Isolation', description: 'Each task runs in its own git worktree; the working copy is never touched.' },
  { id: 'L1', title: 'Permissions', description: 'Denylist and path policy block dangerous tool calls before they run.' },
  { id: 'L2', title: 'Gates', description: 'Deterministic checks (gates.yaml) after every commit: G1, G2, G3, G4.' },
  { id: 'L3', title: 'Review', description: 'A second agent reviews the diff; findings go back to the implementer.' },
  { id: 'L4', title: 'Approval', description: 'A human approves the plan and the result before anything is pushed.' },
  { id: 'L5', title: 'Audit', description: 'Append-only, hash-chained log of every decision.' },
];

export interface LayerView extends HarnessLayer {
  status: string;
}

export function layerStatus(opts: { denylistCount: number; gateCount: number; gatesLoaded: boolean }): LayerView[] {
  return HARNESS_LAYERS.map((l) => {
    let status = '';
    if (l.id === 'L1') status = opts.denylistCount === 0 ? 'denylist empty' : `${opts.denylistCount} denylist ${opts.denylistCount === 1 ? 'entry' : 'entries'}`;
    if (l.id === 'L2' && opts.gatesLoaded) {
      status = opts.gateCount === 0 ? 'no gate has run yet' : `${opts.gateCount} ${opts.gateCount === 1 ? 'gate' : 'gates'} seen in audit`;
    }
    return { ...l, status };
  });
}

export function formatAvgDuration(ms: number | null): string {
  if (ms == null) return '-';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`;
  return `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
}

/** "12 runs: 10 pass, 1 fail, 1 env_error" - zero buckets omitted. */
export function formatRunSummary(g: Pick<GateStat, 'runs' | 'pass' | 'fail' | 'envError'>): string {
  const parts: string[] = [];
  if (g.pass) parts.push(`${g.pass} pass`);
  if (g.fail) parts.push(`${g.fail} fail`);
  if (g.envError) parts.push(`${g.envError} env_error`);
  return `${g.runs} ${g.runs === 1 ? 'run' : 'runs'}${parts.length ? `: ${parts.join(', ')}` : ''}`;
}

export function passRate(g: Pick<GateStat, 'runs' | 'pass'>): string {
  return g.runs === 0 ? '-' : `${Math.round((g.pass / g.runs) * 100)}%`;
}

export type GateLabel = 'flaky' | 'never-failed';
export function gateLabels(g: Pick<GateStat, 'flaky' | 'neverFailed'>): GateLabel[] {
  const out: GateLabel[] = [];
  if (g.flaky) out.push('flaky');
  if (g.neverFailed) out.push('never-failed');
  return out;
}

export type GateSortKey = 'gate' | 'runs' | 'fail' | 'avgDuration' | 'lastRun';
export function sortGates(gates: GateStat[], key: GateSortKey, dir: 'asc' | 'desc' = 'desc'): GateStat[] {
  const val = (g: GateStat): number | string => {
    switch (key) {
      case 'gate': return g.gate.toLowerCase();
      case 'runs': return g.runs;
      case 'fail': return g.fail;
      case 'avgDuration': return g.avgDurationMs ?? -1;
      case 'lastRun': return g.lastRunAt;
    }
  };
  const sign = dir === 'asc' ? 1 : -1;
  return [...gates].sort((a, b) => {
    const x = val(a);
    const y = val(b);
    const c = x < y ? -1 : x > y ? 1 : 0;
    return c !== 0 ? c * sign : a.gate.localeCompare(b.gate);
  });
}

export function groupByProject(gates: GateStat[]): Map<string, GateStat[]> {
  const m = new Map<string, GateStat[]>();
  for (const g of gates) {
    const list = m.get(g.projectId);
    if (list) list.push(g);
    else m.set(g.projectId, [g]);
  }
  return m;
}

export const recentGlyph = (s: GateRunStatus): string => (s === 'pass' ? '+' : s === 'fail' ? 'x' : '!');

export function selfTestHeadline(r: GateSelfTestResult): { tone: 'ok' | 'bad' | 'idle'; text: string } {
  if (r.status === 'no_fixtures') return { tone: 'idle', text: 'No fixtures' };
  const missing = r.missing.length ? ` (missing: ${r.missing.join(', ')})` : '';
  const n = r.cases.length;
  if (r.status === 'ok') return { tone: 'ok', text: `OK: ${n} fixture${n === 1 ? '' : 's'} behaved${missing}` };
  const bad = r.cases.filter((c) => !c.ok).length;
  return { tone: 'bad', text: `Failed: ${bad} of ${n} fixture${n === 1 ? '' : 's'} wrong${missing}` };
}
