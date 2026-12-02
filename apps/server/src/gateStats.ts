import type { Db } from '@aidev/core';

/** Gate statistics computed from the audit log (B-046). No extra storage. */

export const DEFAULT_NEVER_FAILED_MIN_RUNS = 20;
const RECENT = 20;

type Status = 'pass' | 'fail' | 'env_error';

/** One audit row of type `gate_results` or `commit`, with the project of its task. */
export interface GateAuditRow {
  projectId: string;
  taskId: string;
  ts: string;
  type: string;
  payload: unknown;
}

export interface GateStat {
  projectId: string;
  gate: string;
  runs: number;
  pass: number;
  fail: number;
  envError: number;
  /** Mean over runs that recorded a duration; null when none did. */
  avgDurationMs: number | null;
  /** Same commit sha and same scriptHash gave different statuses at least once. */
  flaky: boolean;
  /** Number of distinct (sha, scriptHash) pairs with differing statuses. */
  flakyCount: number;
  /** runs >= minRuns and never `fail` (env_error is not a failure). */
  neverFailed: boolean;
  lastStatus: Status;
  lastRunAt: string;
  /** Last statuses, oldest first (at most 20). */
  recent: Status[];
}

export interface GateStatsResult {
  minRuns: number;
  gates: GateStat[];
}

interface Acc {
  stat: GateStat;
  durSum: number;
  durN: number;
  /** `${sha}|${scriptHash}` → statuses seen. */
  bySha: Map<string, Set<Status>>;
}

/** Pure: rows must be in audit order (oldest first). */
export function buildGateStats(rows: GateAuditRow[], minRuns = DEFAULT_NEVER_FAILED_MIN_RUNS): GateStatsResult {
  const shaOf = new Map<string, string | null>(); // `${taskId}:${iteration}` → sha of that round's commit
  const accs = new Map<string, Acc>();

  for (const row of rows) {
    const p = (row.payload ?? {}) as Record<string, any>;
    if (row.type === 'commit') {
      shaOf.set(`${row.taskId}:${p.iteration}`, typeof p.sha === 'string' ? p.sha : null);
      continue;
    }
    if (row.type !== 'gate_results' || !Array.isArray(p.results)) continue;
    const sha = shaOf.get(`${row.taskId}:${p.iteration}`) ?? null;
    for (const r of p.results as { gate: string; status: Status; scriptHash?: string; durationMs?: number }[]) {
      const key = `${row.projectId}\u0000${r.gate}`;
      let a = accs.get(key);
      if (!a) {
        a = {
          stat: {
            projectId: row.projectId,
            gate: r.gate,
            runs: 0,
            pass: 0,
            fail: 0,
            envError: 0,
            avgDurationMs: null,
            flaky: false,
            flakyCount: 0,
            neverFailed: false,
            lastStatus: r.status,
            lastRunAt: row.ts,
            recent: [],
          },
          durSum: 0,
          durN: 0,
          bySha: new Map(),
        };
        accs.set(key, a);
      }
      const s = a.stat;
      s.runs++;
      if (r.status === 'pass') s.pass++;
      else if (r.status === 'fail') s.fail++;
      else s.envError++;
      s.lastStatus = r.status;
      s.lastRunAt = row.ts;
      s.recent.push(r.status);
      if (s.recent.length > RECENT) s.recent.shift();
      if (typeof r.durationMs === 'number') {
        a.durSum += r.durationMs;
        a.durN++;
      }
      if (sha && r.scriptHash) {
        const k = `${sha}|${r.scriptHash}`;
        let set = a.bySha.get(k);
        if (!set) a.bySha.set(k, (set = new Set()));
        set.add(r.status);
      }
    }
  }

  const gates = [...accs.values()].map(({ stat, durSum, durN, bySha }) => {
    stat.avgDurationMs = durN > 0 ? Math.round(durSum / durN) : null;
    stat.flakyCount = [...bySha.values()].filter((set) => set.size > 1).length;
    stat.flaky = stat.flakyCount > 0;
    stat.neverFailed = stat.runs >= minRuns && stat.fail === 0;
    return stat;
  });
  gates.sort((a, b) => a.projectId.localeCompare(b.projectId) || a.gate.localeCompare(b.gate));
  return { minRuns, gates };
}

export function queryGateStats(db: Db, opts: { projectId?: string; minRuns?: number } = {}): GateStatsResult {
  const params: unknown[] = [];
  let where = "a.type IN ('gate_results', 'commit')";
  if (opts.projectId) {
    where += ' AND t.project_id = ?';
    params.push(opts.projectId);
  }
  const rows = db
    .prepare(
      `SELECT t.project_id AS projectId, a.task_id AS taskId, a.ts AS ts, a.type AS type, a.payload AS payload
       FROM audit_events a JOIN tasks t ON t.id = a.task_id WHERE ${where} ORDER BY a.id`,
    )
    .all(...params) as (Omit<GateAuditRow, 'payload'> & { payload: string })[];
  return buildGateStats(
    rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) as unknown })),
    opts.minRuns,
  );
}
