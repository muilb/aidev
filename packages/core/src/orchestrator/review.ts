import { z } from 'zod';
import type { ReviewResult } from '../types.js';

const ReviewSchema = z.object({
  verdict: z.enum(['pass', 'fail']),
  findings: z
    .array(
      z.object({
        id: z.string().optional(),
        file: z.string().default(''),
        line: z.number().int().nonnegative().default(0),
        severity: z.enum(['critical', 'major', 'minor']),
        message: z.string().min(1),
      }),
    )
    .default([]),
});

export type ReviewParseResult = { ok: true; review: ReviewResult } | { ok: false; error: string };

/** Pull the JSON object out of a reply: a ```json fence if present, otherwise first '{' … last '}'. */
function extractJson(text: string): string {
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence?.[1]) return fence[1].trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  return start >= 0 && end > start ? text.slice(start, end + 1) : text.trim();
}

/** Parse the reviewer's final text against the SPEC §4 review schema. */
export function parseReview(text: string): ReviewParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(extractJson(text));
  } catch (e) {
    return { ok: false, error: `invalid JSON: ${(e as Error).message}` };
  }
  const parsed = ReviewSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: `schema mismatch: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}` };
  }
  return {
    ok: true,
    review: {
      verdict: parsed.data.verdict,
      findings: parsed.data.findings.map((f, i) => ({ ...f, id: f.id ?? `F${i + 1}`, source: 'review' })),
    },
  };
}
