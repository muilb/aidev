import { z } from 'zod';
import type { ReviewMerge } from '../flows/schema.js';
import type { Finding, ReviewResult } from '../types.js';

/** Anything that is not a non-negative integer becomes 0 (null, missing, "12", 1.5, -3). */
const lenientLine = z.unknown().optional().transform((v) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0));
/** Anything that is not a string becomes '' (null, missing, numbers). */
const lenientFile = z.unknown().optional().transform((v) => (typeof v === 'string' ? v : ''));

const ReviewSchema = z.object({
  verdict: z.enum(['pass', 'fail']),
  findings: z
    .array(
      z.object({
        id: z.string().optional(),
        file: lenientFile,
        line: lenientLine,
        severity: z.enum(['critical', 'major', 'minor']),
        message: z.string().min(1),
      }),
    )
    .default([]),
});

export type ReviewParseResult = { ok: true; review: ReviewResult } | { ok: false; error: string };

/** Candidate JSON texts, in order: every fenced block, the outermost `{…}` span, the whole text. */
function candidates(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/```[a-zA-Z]*[ \t]*\r?\n?([\s\S]*?)```/g)) {
    if (m[1]?.trim()) out.push(m[1].trim());
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) out.push(text.slice(start, end + 1));
  out.push(text.trim());
  return [...new Set(out)];
}

/** Parse the reviewer's final text against the SPEC §4 review schema. The first candidate that parses and validates wins. */
export function parseReview(text: string): ReviewParseResult {
  let firstError = 'no JSON object found';
  let errored = false;
  for (const candidate of candidates(text)) {
    let raw: unknown;
    try {
      raw = JSON.parse(candidate);
    } catch (e) {
      if (!errored) {
        firstError = `invalid JSON: ${(e as Error).message}`;
        errored = true;
      }
      continue;
    }
    const parsed = ReviewSchema.safeParse(raw);
    if (!parsed.success) {
      firstError = `schema mismatch: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`;
      errored = true;
      continue;
    }
    return {
      ok: true,
      review: {
        verdict: parsed.data.verdict,
        findings: parsed.data.findings.map((f, i) => ({ ...f, id: f.id ?? `F${i + 1}`, source: 'review' })),
      },
    };
  }
  return { ok: false, error: firstError };
}

/** B-067: one reviewer's outcome in a review step with several reviewers. `error`: it failed (model/quota/parse after retry). */
export interface ReviewVote {
  agent: string;
  providerId?: string;
  verdict: 'pass' | 'fail' | 'error';
  error?: string;
}

/** Input of `mergeReviews`: a reviewer's parsed review (findings already carry `source` = agent), or its error. */
export interface ReviewerOutcome {
  agent: string;
  providerId?: string;
  review?: ReviewResult;
  error?: string;
}

export interface MergedReview {
  verdict: 'pass' | 'fail';
  findings: Finding[];
  verdicts: ReviewVote[];
  /** Set when the step fails because of reviewer errors under the merge rule (the task ends FAILED). */
  error?: string;
}

/**
 * B-067: combine the reviews of several reviewers.
 *  - `all-pass`: pass when every reviewer passes; any reviewer error fails the step (never skipped).
 *  - `majority`: pass when valid passes outnumber valid fails (a tie fails); errored reviewers are left out of the count;
 *    no valid vote fails the step.
 *  - `any-critical-blocks`: fail when a valid reviewer reports a critical finding; errored reviewers are skipped; all errored
 *    fails the step.
 * Findings (what G3 counts): a merged `pass` keeps the findings of the reviewers that passed (an outvoted reviewer's findings
 * stay in its own `review` event), a merged `fail` keeps every valid reviewer's findings.
 */
export function mergeReviews(merge: ReviewMerge, outcomes: readonly ReviewerOutcome[]): MergedReview {
  const verdicts: ReviewVote[] = outcomes.map((o) => ({
    agent: o.agent,
    ...(o.providerId ? { providerId: o.providerId } : {}),
    verdict: o.review ? o.review.verdict : 'error',
    ...(o.review ? {} : { error: o.error ?? 'reviewer failed' }),
  }));
  const valid = outcomes.filter((o): o is ReviewerOutcome & { review: ReviewResult } => o.review !== undefined);
  const errored = outcomes.filter((o) => !o.review);
  const errorText = (prefix: string) => `${prefix}: ${errored.map((o) => `reviewer "${o.agent}": ${o.error ?? 'failed'}`).join('; ')}`;
  let verdict: 'pass' | 'fail';
  let error: string | undefined;
  if (merge === 'all-pass') {
    if (errored.length > 0) error = errorText('merge all-pass needs every reviewer');
    verdict = errored.length === 0 && valid.every((o) => o.review.verdict === 'pass') ? 'pass' : 'fail';
  } else {
    if (valid.length === 0) error = errorText(`merge ${merge}: every reviewer failed`);
    if (merge === 'majority') {
      const pass = valid.filter((o) => o.review.verdict === 'pass').length;
      verdict = pass > valid.length - pass ? 'pass' : 'fail';
    } else {
      verdict = valid.length > 0 && !valid.some((o) => o.review.findings.some((f) => f.severity === 'critical')) ? 'pass' : 'fail';
    }
  }
  const counted = verdict === 'pass' ? valid.filter((o) => o.review.verdict === 'pass') : valid;
  return { verdict, findings: counted.flatMap((o) => o.review.findings), verdicts, ...(error ? { error } : {}) };
}
