import { z } from 'zod';
import type { ReviewResult } from '../types.js';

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
