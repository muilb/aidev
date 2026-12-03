import { z } from 'zod';
import type { ProposalKind } from '../db/stores.js';

/** Most parts one `split` proposal may have (B-063). */
export const MAX_SPLIT_TASKS = 10;

const key = z.string().min(1).max(64);
const text = z.string().trim().min(1).max(20_000);
const taskId = z.string().min(1).max(64);

/**
 * D-166: an optional text field the model filled with "" (or only spaces) means "not set". The real run (2026-12-03)
 * sent `"skill": ""` for every part and the whole turn was retried for it.
 */
const optionalText = <T extends z.ZodTypeAny>(schema: T) => z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), schema.optional());

const SplitTask = z
  .object({
    key,
    description: text,
    skill: optionalText(z.string().min(1).max(200)),
    flow: optionalText(z.string().min(1).max(200)),
    dependsOn: z.array(key).max(MAX_SPLIT_TASKS).optional(),
    /** Real-run fix: build on that part's branch (a `stack` dependency, D-137), not only after it; at most one. */
    stackOn: optionalText(key),
  })
  .strict();

/**
 * Payload of each proposal kind (B-063). A coordinator is an agent, so the payload is checked strictly when it is
 * approved: unknown fields, a dependency on a key outside the split, duplicate keys or a cycle are all errors.
 */
export const SplitPayload = z
  .object({ tasks: z.array(SplitTask).min(1).max(MAX_SPLIT_TASKS) })
  .strict()
  .superRefine((p, ctx) => {
    const keys = new Set<string>();
    for (const [i, t] of p.tasks.entries()) {
      if (keys.has(t.key)) ctx.addIssue({ code: 'custom', path: ['tasks', i, 'key'], message: `duplicate key: ${t.key}` });
      keys.add(t.key);
    }
    let bad = false;
    for (const [i, t] of p.tasks.entries()) {
      for (const d of partDeps(t)) {
        const field = d === t.stackOn ? 'stackOn' : 'dependsOn';
        if (!keys.has(d)) ctx.addIssue({ code: 'custom', path: ['tasks', i, field], message: `unknown key: ${d}` });
        else if (d === t.key) ctx.addIssue({ code: 'custom', path: ['tasks', i, field], message: `${d} depends on itself` });
        else continue;
        bad = true;
      }
    }
    if (!bad && keys.size === p.tasks.length && splitOrder(p.tasks) === undefined) ctx.addIssue({ code: 'custom', path: ['tasks'], message: 'dependency cycle between the parts' });
  });

export const DependsOnPayload = z.object({ taskId, dependsOn: taskId, kind: z.literal('after').optional() }).strict();
export const StackPayload = z.object({ taskId, on: taskId }).strict();
/** `handoff` is not supported yet (B-060): any object is accepted so it can be stored and shown. */
export const HandoffPayload = z.object({}).passthrough();
export const BriefPayload = z.object({ text: z.string().trim().min(1).max(20_000) }).strict();

export type SplitPayload = z.infer<typeof SplitPayload>;
export type DependsOnPayload = z.infer<typeof DependsOnPayload>;
export type StackPayload = z.infer<typeof StackPayload>;
export type BriefPayload = z.infer<typeof BriefPayload>;

const SCHEMAS = { split: SplitPayload, depends_on: DependsOnPayload, stack: StackPayload, handoff: HandoffPayload, brief: BriefPayload } as const;

export type ParsedProposal =
  | { kind: 'split'; payload: SplitPayload }
  | { kind: 'depends_on'; payload: DependsOnPayload }
  | { kind: 'stack'; payload: StackPayload }
  | { kind: 'handoff'; payload: Record<string, unknown> }
  | { kind: 'brief'; payload: BriefPayload };

/** Validate a stored payload against its kind; `issues` are readable `path: message` strings. */
export function parseProposalPayload(kind: ProposalKind, payload: unknown): { ok: true; value: ParsedProposal } | { ok: false; issues: string[] } {
  const r = SCHEMAS[kind].safeParse(payload);
  if (!r.success) return { ok: false, issues: r.error.issues.map((i) => `${i.path.join('.') || 'payload'}: ${i.message}`) };
  return { ok: true, value: { kind, payload: r.data } as ParsedProposal };
}

/** Every key a split part waits for: `dependsOn` plus `stackOn` (no duplicates). */
export function partDeps(t: { dependsOn?: string[] | undefined; stackOn?: string | undefined }): string[] {
  const out = [...(t.dependsOn ?? [])];
  if (t.stackOn !== undefined && !out.includes(t.stackOn)) out.push(t.stackOn);
  return out;
}

/** The parts of a split in an order where each comes after what it depends on; undefined = a cycle. */
export function splitOrder<T extends { key: string; dependsOn?: string[] | undefined; stackOn?: string | undefined }>(tasks: readonly T[]): T[] | undefined {
  const done = new Set<string>();
  const out: T[] = [];
  while (out.length < tasks.length) {
    const next = tasks.find((t) => !done.has(t.key) && partDeps(t).every((d) => done.has(d)));
    if (!next) return undefined;
    done.add(next.key);
    out.push(next);
  }
  return out;
}
