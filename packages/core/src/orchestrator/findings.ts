import type { Finding, ReviewResult, Severity } from '../types.js';
import type { FindingSameness } from '../decider/types.js';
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

/** B-068: default line distance within which two findings of one file may be the same. */
export const DEDUP_LINE_WINDOW = 3;

const SEVERITY_RANK: Record<Severity, number> = { minor: 0, major: 1, critical: 2 };

const sourcesOf = (f: Finding): string[] => f.sources ?? (f.source ? [f.source] : []);

/** One question asked to `Decider.isSameFinding` and its answer (audit `finding_dedup`). */
export interface DedupPair {
  a: Finding;
  b: Finding;
}

export interface DedupResult {
  findings: Finding[];
  pairs: DedupPair[];
  decisions: (FindingSameness & { error?: string })[];
}

/**
 * B-068: merge duplicate findings of several reviewers. Two findings are one when they are in the same file (normalised), their
 * lines are at most `window` apart and their D-09 keys (`findingKey`: file + normalised message) are equal. A "near" pair — same
 * non-empty file, lines within `window`, different normalised message, reported by different reviewers — is asked to `isSame`
 * (Decider.isSameFinding; an error = keep both). A merged finding keeps the first one's id/file/line/message, the highest severity
 * and `sources` = every reviewer that reported it (`source` = the first). Order: first appearance.
 */
export async function dedupeFindings(
  findings: readonly Finding[],
  isSame: (a: Finding, b: Finding) => Promise<FindingSameness>,
  window = DEDUP_LINE_WINDOW,
): Promise<DedupResult> {
  const groups: Finding[] = [];
  const pairs: DedupPair[] = [];
  const decisions: DedupResult['decisions'] = [];
  const near = (g: Finding, f: Finding) => normalizeFile(g.file) === normalizeFile(f.file) && Math.abs(g.line - f.line) <= window;
  const absorb = (i: number, f: Finding) => {
    const g = groups[i]!;
    const sources = [...new Set([...sourcesOf(g), ...sourcesOf(f)])];
    const severity = SEVERITY_RANK[f.severity] > SEVERITY_RANK[g.severity] ? f.severity : g.severity;
    groups[i] = { ...g, severity, sources, ...(sources[0] ? { source: sources[0] } : {}) };
  };
  for (const f of findings) {
    const exact = groups.findIndex((g) => near(g, f) && findingKey(g) === findingKey(f));
    if (exact >= 0) {
      absorb(exact, f);
      continue;
    }
    let merged = false;
    for (let i = 0; i < groups.length && !merged; i++) {
      const g = groups[i]!;
      if (normalizeFile(f.file) === '' || !near(g, f)) continue;
      const theirs = new Set(sourcesOf(g));
      if (sourcesOf(f).some((s) => theirs.has(s))) continue; // one reviewer's own findings are distinct by intent
      pairs.push({ a: g, b: f });
      let d: DedupResult['decisions'][number];
      try {
        d = await isSame(g, f);
      } catch (e) {
        d = { same: false, source: 'fallback', error: e instanceof Error ? e.message : String(e) };
      }
      decisions.push(d);
      if (d.same) {
        absorb(i, f);
        merged = true;
      }
    }
    if (!merged) groups.push({ ...f, sources: sourcesOf(f) });
  }
  return { findings: groups, pairs, decisions };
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
