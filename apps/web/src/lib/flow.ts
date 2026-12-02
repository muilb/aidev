/** Pure helpers for the flow picker of New session (B-055); the page only renders what these return. */

export type FlowStepKind = 'plan' | 'approval' | 'implement' | 'gate' | 'review' | 'pr';

/** One step of `GET /api/flows` (D-133). */
export interface FlowStepWire {
  id: string;
  kind: FlowStepKind;
  stage?: string;
  gates?: string[];
  on_fail?: string;
  point?: string;
  agent?: string;
}

export interface FlowWire {
  name: string;
  description: string;
  source: 'builtin' | 'global' | 'project';
  steps: FlowStepWire[];
}

/** A field-level problem: `path` is dotted from the file root (`steps.2.on_fail`). */
export interface FlowIssueWire {
  file: string;
  path: string;
  message: string;
}

export interface FlowsResult {
  flows: FlowWire[];
  errors: FlowIssueWire[];
}

export const KIND_LABEL: Record<FlowStepKind, string> = {
  plan: 'Plan',
  approval: 'Approval',
  implement: 'Implement',
  gate: 'Gate',
  review: 'Review',
  pr: 'PR',
};

export interface ChipView {
  id: string;
  kind: FlowStepKind;
  /** First line of the chip, e.g. `Gate g1`. */
  label: string;
  /** Second line: gate names. */
  detail?: string;
  /** Step id a failure goes back to (drawn as an arrow back), unset when the step has none or it ends the task. */
  backTo?: string;
  /** Gate/review step whose failure ends the task (`on_fail: fail`, also the default). */
  failEnds: boolean;
  agent?: string;
}

/** Chips of a flow, in order, for the read-only chain. */
export function flowChips(steps: FlowStepWire[]): ChipView[] {
  return steps.map((s) => {
    const hasOnFail = s.kind === 'gate' || s.kind === 'review';
    const back = hasOnFail && s.on_fail && s.on_fail !== 'fail' ? s.on_fail : undefined;
    const base = KIND_LABEL[s.kind];
    const label = s.kind === 'gate' && s.stage ? `${base} ${s.stage}` : s.kind === 'approval' && s.point ? `${base}: ${s.point}` : base;
    return {
      id: s.id,
      kind: s.kind,
      label,
      ...(s.kind === 'gate' && s.gates?.length ? { detail: s.gates.join(', ') } : {}),
      ...(back ? { backTo: back } : {}),
      failEnds: hasOnFail && !back,
      ...(s.agent ? { agent: s.agent } : {}),
    };
  });
}

/** `steps.N` index of an issue path, or undefined when it is not about a step. */
export function issueStepIndex(path: string): number | undefined {
  const m = /^steps\.(\d+)(?:\.|$)/.exec(path);
  return m ? Number(m[1]) : undefined;
}

export interface IssueMap {
  /** Messages per step index. */
  byStep: Map<number, string[]>;
  /** Everything else (root, name, ...). */
  general: string[];
}

/** Places each issue next to its step; the rest is general. */
export function mapIssues(issues: FlowIssueWire[]): IssueMap {
  const byStep = new Map<number, string[]>();
  const general: string[] = [];
  for (const i of issues) {
    const idx = issueStepIndex(i.path);
    const text = i.path ? `${i.path}: ${i.message}` : i.message;
    if (idx === undefined) general.push(text);
    else byStep.set(idx, [...(byStep.get(idx) ?? []), text]);
  }
  return { byStep, general };
}

/** `issues` of a 400 `{error, issues}` body (anything else gives []). */
export function issuesOf(body: unknown): FlowIssueWire[] {
  const issues = (body as { issues?: unknown } | undefined)?.issues;
  if (!Array.isArray(issues)) return [];
  return issues
    .filter((i): i is FlowIssueWire => !!i && typeof (i as FlowIssueWire).message === 'string')
    .map((i) => ({ file: String(i.file ?? ''), path: String(i.path ?? ''), message: i.message }));
}

/** The `flow` field of `POST /api/tasks`: nothing for Auto (the Decider chooses). */
export function flowPayload(choice: string): { flow?: string } {
  return choice === 'auto' || choice === '' ? {} : { flow: choice };
}

/** The flow a skill suggests (`defaultFlow`), only when it exists in the list. */
export function suggestedFlow(skill: { defaultFlow?: string } | undefined, flows: FlowWire[]): string | undefined {
  const name = skill?.defaultFlow;
  return name && flows.some((f) => f.name === name) ? name : undefined;
}

/** Warning lines for `errors` of `GET /api/flows`. */
export function flowWarnings(errors: FlowIssueWire[]): string[] {
  return errors.map((e) => `${e.file}${e.path ? ` ${e.path}` : ''}: ${e.message}`);
}
