/**
 * Flow definitions (B-049, H1, D-121): the ordered steps a task runs through.
 *
 * Only the shape lives here (zod, field-level issues like agents.yaml, D-119). Cross-step rules are
 * in `validate.ts`; running a flow is the interpreter's job (B-051). Field names keep the YAML
 * spelling (`on_fail`, `max_iterations`, `allow_write`) as `AgentConfig` does.
 */
import { z } from 'zod';
import { validateBuiltinUse } from '../gates/builtinGates.js';

/**
 * Step kinds. `repro` and `fix` (B-053, the `bugfix` flow) are writing agent steps like `implement`: the same fields,
 * a round each time they are entered (D-121a), different instructions (`repro`: write a failing test, no product code;
 * `fix`: change the code until that test passes).
 */
export const STEP_KINDS = ['plan', 'approval', 'implement', 'repro', 'fix', 'gate', 'review', 'pr'] as const;
export type StepKind = (typeof STEP_KINDS)[number];

/** Agent steps that may write the worktree: entering one starts a round (D-121a, D-24). */
export const WRITE_STEP_KINDS: readonly StepKind[] = ['implement', 'repro', 'fix'];

/** Step kinds that may declare `on_fail`. */
export const ON_FAIL_KINDS: readonly StepKind[] = ['gate', 'review'];

/** `on_fail` target that ends the task in FAILED instead of jumping back. Also the default. */
export const ON_FAIL_FAIL = 'fail';

/**
 * Gate names that are not in gates.yaml but run inside the orchestrator. Each must be the only
 * gate of its step, takes no `stage`, and fixes the step's stage itself. `integrity` is also
 * built in but runs inside a g1/g2 step next to gates.yaml gates (SPEC §5).
 */
export const INTERNAL_GATES = { plan: 'plan', verdict: 'g3', 'diff-size': 'g4' } as const;
export type InternalGateName = keyof typeof INTERNAL_GATES;

export const GATE_STEP_STAGES = ['g1', 'g2'] as const;
export type GateStepStage = (typeof GATE_STEP_STAGES)[number];

export const APPROVAL_POINTS = ['plan', 'pr'] as const;

/**
 * B-067: how the verdicts of a review step with several reviewers (`agents`) are combined. `all-pass` (default): every reviewer
 * must pass, a reviewer error fails the step; `majority`: more valid passes than fails (a tie fails; errored reviewers are not
 * counted); `any-critical-blocks`: fails only when a valid reviewer reports a critical finding (errored reviewers are skipped).
 */
export const REVIEW_MERGES = ['all-pass', 'any-critical-blocks', 'majority'] as const;
export type ReviewMerge = (typeof REVIEW_MERGES)[number];
export const DEFAULT_REVIEW_MERGE: ReviewMerge = 'all-pass';
export type ApprovalPoint = (typeof APPROVAL_POINTS)[number];

/** Slug used for flow names and step ids (same as agent names, D-119). */
export const FLOW_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** A gate in a gate step: a gates.yaml name (`quick`, `full`, a gate name, or an internal gate) or a built-in (D-111). */
export type FlowGateRef = string | { name: string; use: string; with?: Record<string, unknown> };

interface StepBase {
  id: string;
  /** Optional display name. */
  title?: string;
}
/**
 * Agent steps may name an agent of the roster (agents.yaml, D-119): a slug here; whether it exists is checked when a task is
 * created and when it runs (B-066), never by the flow validator (the roster depends on the project and Settings).
 */
interface AgentStepBase extends StepBase {
  agent?: string;
}
export interface PlanStep extends AgentStepBase {
  kind: 'plan';
}
export interface ImplementStep extends AgentStepBase {
  kind: 'implement';
  /** Extra instructions for this step (B-052/B-053). */
  prompt?: string;
  /** Globs the step may write (B-052: G0 + `scope`). */
  allow_write?: string[];
}
/** `repro` (write a test that reproduces the bug; product code untouched) and `fix` (make that test pass): `implement` fields. */
export interface ReproStep extends AgentStepBase {
  kind: 'repro';
  prompt?: string;
  allow_write?: string[];
}
export interface FixStep extends AgentStepBase {
  kind: 'fix';
  prompt?: string;
  allow_write?: string[];
}
/** A step that starts a round (D-121a). */
export type WriteStep = ImplementStep | ReproStep | FixStep;
export interface GateStep extends StepBase {
  kind: 'gate';
  /** g1 or g2 (D-121b, D-91 restore timing); unset = g1. Not allowed with an internal gate. */
  stage?: GateStepStage;
  gates: FlowGateRef[];
  on_fail?: string;
}
export interface ReviewStep extends AgentStepBase {
  kind: 'review';
  /** B-067: several reviewers run in parallel (each its own read-only session); not together with `agent`. */
  agents?: string[];
  /** B-067: how their verdicts combine (only with `agents`); unset = `all-pass`. */
  merge?: ReviewMerge;
  on_fail?: string;
}
export interface ApprovalStep extends StepBase {
  kind: 'approval';
  point: ApprovalPoint;
}
export interface PrStep extends StepBase {
  kind: 'pr';
}
export type FlowStep = PlanStep | ImplementStep | ReproStep | FixStep | GateStep | ReviewStep | ApprovalStep | PrStep;

export interface FlowDefinition {
  name: string;
  description: string;
  /** Rounds for the whole task (D-121a); unset = gates.yaml / settings. */
  max_iterations?: number;
  /** `none` = no model review, valid only with `allowFlowsWithoutReview` (D-121c). */
  review?: 'none';
  steps: FlowStep[];
}

/** A field-level problem; `path` is dotted from the file root (e.g. `steps.3.on_fail`). */
export interface FlowIssue {
  file: string;
  path: string;
  message: string;
}

export class FlowsConfigError extends Error {
  constructor(readonly issues: FlowIssue[]) {
    super(`invalid flow: ${issues.map((i) => `${i.file}: ${i.path || '(root)'}: ${i.message}`).join('; ')}`);
    this.name = 'FlowsConfigError';
  }
}

const nullToUndef = (v: unknown) => (v === null ? undefined : v);
const opt = <T extends z.ZodType>(s: T) => z.preprocess(nullToUndef, s.optional());
const slug = (what: string) =>
  z.string({ message: `${what} is required` }).regex(FLOW_SLUG_RE, `${what} must be a slug: lowercase letters, digits, "-" or "_", starting with a letter or digit`);

const base = { id: slug('id'), title: opt(z.string().trim().min(1).max(200)) };
const agentBase = { ...base, agent: opt(slug('agent')) };
const onFail = opt(z.string().trim().min(1));

const gateRefSchema = z.union(
  [
    z.string().trim().min(1),
    z
      .strictObject({ name: z.string().trim().min(1), use: z.string().trim().min(1), with: opt(z.record(z.string(), z.unknown())) })
      .superRefine((g, ctx) => {
        const err = validateBuiltinUse(g.use, g.with);
        if (err) ctx.addIssue({ code: 'custom', message: err, path: ['use'] });
      }),
  ],
  { message: 'a gate is a gates.yaml name or { name, use: builtin/<name>, with? }' },
);

const writeStepSchema = <K extends 'implement' | 'repro' | 'fix'>(kind: K) =>
  z.strictObject({
    kind: z.literal(kind),
    ...agentBase,
    prompt: opt(z.string()),
    allow_write: opt(z.array(z.string().min(1)).min(1)),
  });

const STEP_SCHEMAS: Record<StepKind, z.ZodType> = {
  plan: z.strictObject({ kind: z.literal('plan'), ...agentBase }),
  implement: writeStepSchema('implement'),
  repro: writeStepSchema('repro'),
  fix: writeStepSchema('fix'),
  gate: z.strictObject({
    kind: z.literal('gate'),
    ...base,
    stage: opt(z.enum(GATE_STEP_STAGES, { message: 'stage must be "g1" or "g2"' })),
    gates: z.array(gateRefSchema, { message: 'gates is required' }).min(1, 'a gate step needs at least one gate'),
    on_fail: onFail,
  }),
  review: z.strictObject({
    kind: z.literal('review'),
    ...agentBase,
    agents: opt(z.array(slug('agent'), { message: 'agents must be a list of agent names' }).min(1, 'agents needs at least one agent')),
    merge: opt(z.enum(REVIEW_MERGES, { message: `merge must be one of ${REVIEW_MERGES.join(', ')}` })),
    on_fail: onFail,
  }),
  approval: z.strictObject({ kind: z.literal('approval'), ...base, point: z.enum(APPROVAL_POINTS, { message: 'point must be "plan" or "pr"' }) }),
  pr: z.strictObject({ kind: z.literal('pr'), ...base }),
};

const FlowTopSchema = z.strictObject({
  name: slug('name'),
  description: z.string({ message: 'description is required' }).trim().min(1, 'description is required'),
  max_iterations: opt(z.number().int().positive()),
  review: opt(z.literal('none', { message: 'review may only be "none"' })),
  steps: z.array(z.unknown(), { message: 'steps must be a list' }).min(1, 'a flow needs at least one step'),
});

function pushZodIssues(issues: FlowIssue[], file: string, prefix: (string | number)[], error: z.ZodError): void {
  for (const i of error.issues) {
    const at = [...prefix, ...i.path.map(String)];
    if (i.code === 'unrecognized_keys') for (const k of i.keys) issues.push({ file, path: [...at, k].join('.'), message: 'unknown field' });
    else issues.push({ file, path: at.join('.'), message: i.message });
  }
}

/** Drop undefined keys so parsed objects compare cleanly. */
function compact<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/**
 * Check the shape of a parsed YAML/JSON value. Returns the flow when there is no shape issue
 * (cross-step rules are `validateFlow`'s job), plus every field-level issue.
 */
export function parseFlowShape(raw: unknown, file: string): { flow?: FlowDefinition; issues: FlowIssue[] } {
  const issues: FlowIssue[] = [];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { issues: [{ file, path: '', message: 'a flow must be a mapping with name, description and steps' }] };
  }
  const top = FlowTopSchema.safeParse(raw);
  if (!top.success) pushZodIssues(issues, file, [], top.error);
  const rawSteps = (raw as { steps?: unknown }).steps;
  const steps: FlowStep[] = [];
  if (Array.isArray(rawSteps)) {
    rawSteps.forEach((s, idx) => {
      const kind = s !== null && typeof s === 'object' ? (s as { kind?: unknown }).kind : undefined;
      if (typeof kind !== 'string' || !(STEP_KINDS as readonly string[]).includes(kind)) {
        issues.push({ file, path: `steps.${idx}.kind`, message: `kind must be one of ${STEP_KINDS.join(', ')}` });
        return;
      }
      const r = STEP_SCHEMAS[kind as StepKind].safeParse(s);
      if (!r.success) pushZodIssues(issues, file, ['steps', idx], r.error);
      else steps.push(compact(r.data as FlowStep));
    });
  }
  if (issues.length > 0 || !top.success) return { issues };
  return { flow: compact({ ...top.data, steps }) as FlowDefinition, issues };
}
