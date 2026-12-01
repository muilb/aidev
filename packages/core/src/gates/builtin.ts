/**
 * Built-in gates evaluated in-process: G_PLAN, G3 verdict, G4 diff-size (SPEC §5, D-01).
 */
import type { Finding, ReviewResult } from '../types.js';
import type { DiffResult } from '../workspace/types.js';
import { diffSnapshots, isEmptyDiff, type Snapshot } from './snapshot.js';
import type { GateResult } from './types.js';

export const PLAN_GATE = 'plan';
export const VERDICT_GATE = 'verdict';
export const DIFF_SIZE_GATE = 'diff-size';

/** G_PLAN: the plan is non-empty and PLANNING changed no file in the worktree. */
export function planGate(plan: string | undefined, before: Snapshot, after: Snapshot): GateResult {
  const findings: Finding[] = [];
  if (!plan?.trim()) findings.push({ file: '', line: 0, severity: 'major', message: 'The plan is empty.' });
  const d = diffSnapshots(before, after);
  if (!isEmptyDiff(d)) {
    const changed = [...d.modified, ...d.added, ...d.removed];
    for (const file of changed) {
      findings.push({ file, line: 0, severity: 'major', message: `File ${file} was changed during PLANNING; planning must not modify files.` });
    }
  }
  return {
    gate: PLAN_GATE,
    status: findings.length === 0 ? 'pass' : 'fail',
    summary: findings.length === 0 ? 'plan present, no files changed' : `${findings.length} problem(s)`,
    findings,
    scriptHash: 'builtin:plan@1',
  };
}

/** G3: count review findings by severity vs the thresholds. */
export function verdictGate(review: ReviewResult | undefined, limits: { maxCritical: number; maxMajor: number }): GateResult {
  if (!review) return { gate: VERDICT_GATE, status: 'env_error', summary: 'no review provided to G3', findings: [], scriptHash: 'builtin:verdict@1' };
  const critical = review.findings.filter((f) => f.severity === 'critical').length;
  const major = review.findings.filter((f) => f.severity === 'major').length;
  const minor = review.findings.length - critical - major;
  const ok = critical <= limits.maxCritical && major <= limits.maxMajor;
  return {
    gate: VERDICT_GATE,
    status: ok ? 'pass' : 'fail',
    summary: `critical=${critical}/${limits.maxCritical} major=${major}/${limits.maxMajor} minor=${minor} (review verdict: ${review.verdict})`,
    findings: ok ? [] : review.findings,
    scriptHash: 'builtin:verdict@1',
  };
}

/** G4: lines changed vs `pre_pr.max_diff_lines` (no limit when undefined). */
export function diffSizeGate(diff: DiffResult | undefined, maxDiffLines: number | undefined): GateResult {
  if (!diff) return { gate: DIFF_SIZE_GATE, status: 'env_error', summary: 'no diff provided to G4', findings: [], scriptHash: 'builtin:diff-size@1' };
  if (maxDiffLines === undefined) {
    return { gate: DIFF_SIZE_GATE, status: 'pass', summary: `${diff.linesChanged} line(s) changed; no limit configured`, findings: [], scriptHash: 'builtin:diff-size@1' };
  }
  const ok = diff.linesChanged <= maxDiffLines;
  return {
    gate: DIFF_SIZE_GATE,
    status: ok ? 'pass' : 'fail',
    summary: `${diff.linesChanged}/${maxDiffLines} line(s) changed`,
    findings: ok
      ? []
      : [{
          file: '',
          line: 0,
          severity: 'major',
          message: `The diff changes ${diff.linesChanged} lines, more than the limit of ${maxDiffLines} (pre_pr.max_diff_lines). Reduce the size of the change.`,
        }],
    scriptHash: 'builtin:diff-size@1',
  };
}
