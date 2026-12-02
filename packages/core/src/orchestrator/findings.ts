import type { Finding, ReviewResult } from '../types.js';
import type { GateResult } from '../gates/types.js';

/** D-09: lowercase, drop digits (unless `keepDigits`), collapse whitespace. */
export function normalizeMessage(message: string, keepDigits = false): string {
  const lower = message.toLowerCase();
  return (keepDigits ? lower : lower.replace(/[0-9]+/g, '')).replace(/\s+/g, ' ').trim();
}

export function normalizeFile(file: string): string {
  return file.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

export function findingKey(f: Pick<Finding, 'file' | 'message' | 'keepDigits'>): string {
  return `${normalizeFile(f.file)}\u0000${normalizeMessage(f.message, f.keepDigits)}`;
}

/** Order-independent identity of a set of findings (D-09), regardless of source gate/review. */
export function findingSetKey(findings: readonly Pick<Finding, 'file' | 'message' | 'keepDigits'>[]): string {
  return [...new Set(findings.map(findingKey))].sort().join('\u0001');
}

export function sameFindingSet(a: readonly Finding[], b: readonly Finding[]): boolean {
  return findingSetKey(a) === findingSetKey(b);
}

/** Findings of failed gates; a failed gate without findings contributes one finding from its summary. */
export function gateFindings(results: readonly GateResult[]): Finding[] {
  return results
    .filter((r) => r.status === 'fail')
    .flatMap((r) =>
      r.findings.length > 0
        ? r.findings.map((f) => ({ ...f, source: f.source ?? r.gate }))
        : // keepDigits: "5 tests failed" vs "4 tests failed" is progress, not a stuck loop (D-37).
          [{ file: '', line: 0, severity: 'major' as const, message: `${r.gate} failed: ${r.summary}`, source: r.gate, keepDigits: true }],
    );
}

/**
 * The findings the implementer would have received after the last failed round, rebuilt from the audit
 * (B-020). Mirrors checkIteration: G1/G2/G4 fail -> their gate findings; G3 fail -> the review's findings
 * (or the gate's); unresolved VERIFYING_FINDINGS checks -> those findings; an empty diff -> "no changes".
 * `open` are the review findings the next round must verify first (SPEC 6.2). Looks at the newest
 * iteration <= `iteration` that has any such event (a round that died while implementing has none of its
 * own); empty when that round did not end on findings (e.g. an agent error, or a pass followed by a crash).
 */
export function lastRoundFindings(
  entries: readonly { type: string; payload: unknown }[],
  iteration: number,
): { findings: Finding[]; open: Finding[] } {
  interface P {
    iteration?: number;
    stage?: string;
    results?: GateResult[];
    review?: ReviewResult;
    finding?: Finding;
    resolution?: { resolved: boolean };
    diff?: { files: string[]; patch: string };
    /** review_merged (B-067) */
    verdict?: 'pass' | 'fail';
    findings?: Finding[];
  }
  const kinds = ['gate_results', 'review', 'review_merged', 'finding_check', 'diff'];
  const relevant = entries
    .filter((e) => kinds.includes(e.type))
    .map((e) => ({ type: e.type, p: e.payload as P }))
    .filter((e) => typeof e.p.iteration === 'number' && e.p.iteration <= iteration);
  const none = { findings: [], open: [] };
  if (relevant.length === 0) return none;
  const round = Math.max(...relevant.map((e) => e.p.iteration!));
  const ev = relevant.filter((e) => e.p.iteration === round);

  const last = ev.at(-1)!;
  if (last.type === 'gate_results') {
    if (!last.p.results!.some((r) => r.status === 'fail')) return none;
    if (last.p.stage === 'g3') {
      // B-067: with several reviewers G3 judged the merged findings (`review_merged`), not the last reviewer's.
      const merged = ev.filter((e) => e.type === 'review_merged').at(-1)?.p;
      const review = merged ? { verdict: merged.verdict!, findings: merged.findings ?? [] } : ev.filter((e) => e.type === 'review' && e.p.review).at(-1)?.p.review;
      const reviewFindings = review?.findings ?? [];
      return { findings: reviewFindings.length > 0 ? reviewFindings : gateFindings(last.p.results!), open: reviewFindings };
    }
    return { findings: gateFindings(last.p.results!), open: [] };
  }
  if (last.type === 'finding_check') {
    const unresolved = ev.filter((e) => e.type === 'finding_check' && e.p.resolution && !e.p.resolution.resolved).map((e) => e.p.finding!);
    return unresolved.length > 0 ? { findings: unresolved, open: unresolved } : none;
  }
  if (last.type === 'diff' && last.p.diff!.files.length === 0 && last.p.diff!.patch.trim() === '') {
    return { findings: [{ file: '', line: 0, severity: 'major', message: 'no changes were made', source: 'aidev' }], open: [] };
  }
  return none;
}
