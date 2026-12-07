/** Pure helpers for the flow picker of New session (B-055); the page only renders what these return. */

export type FlowStepKind = 'plan' | 'approval' | 'implement' | 'repro' | 'fix' | 'gate' | 'review' | 'pr';

/** One step of `GET /api/flows` (D-133). */
export interface FlowStepWire {
  id: string;
  kind: FlowStepKind;
  stage?: string;
  gates?: string[];
  on_fail?: string;
  point?: string;
  agent?: string;
  /** Review with several reviewers (B-067) and their merge rule. */
  agents?: string[];
  merge?: string;
}

export interface FlowWire {
  name: string;
  description: string;
  source: 'builtin' | 'global' | 'project';
  steps: FlowStepWire[];
  /**
   * B-111 (D-182; project flows only): the file against the last commit. `new` = not committed at all, so a session
   * (which runs on the last commit) cannot use it; `changed` = edited since, a session runs the committed version.
   */
  uncommitted?: 'new' | 'changed';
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
  repro: 'Repro',
  fix: 'Fix',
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
      ...(s.agent ? { agent: s.agent } : s.agents?.length ? { agent: `${s.agents.join(', ')}${s.merge ? ` (${s.merge})` : ''}` } : {}),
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

/**
 * B-111 (D-182): what the form says when the picked flow, or the agents.yaml it needs, is not in the last commit. A session
 * runs in a worktree made from the last commit, so a flow that is only in the working directory cannot run. `flow` is
 * undefined for Auto and for an edited flow (the edit itself is sent); `usesAgents` = a step names an agent.
 */
export function uncommittedWarnings(flow: Pick<FlowWire, 'name' | 'uncommitted'> | undefined, usesAgents: boolean, agentsFile?: 'new' | 'changed'): string[] {
  const out: string[] = [];
  if (flow?.uncommitted === 'new') out.push(`Flow "${flow.name}" is not committed yet. A session runs on the last commit, so it cannot use this flow: commit the .aidev folder first.`);
  if (flow?.uncommitted === 'changed') out.push(`Flow "${flow.name}" has changes that are not committed. A session runs the committed version.`);
  if (usesAgents && agentsFile === 'new') out.push('.aidev/agents.yaml is not committed yet. A session runs on the last commit, so the agents of this flow may be missing: commit the .aidev folder first.');
  if (usesAgents && agentsFile === 'changed') out.push('.aidev/agents.yaml has changes that are not committed. A session uses the committed version.');
  return out;
}

/** Warning lines for `errors` of `GET /api/flows`. */
export function flowWarnings(errors: FlowIssueWire[]): string[] {
  return errors.map((e) => `${e.file}${e.path ? ` ${e.path}` : ''}: ${e.message}`);
}

// ---------------------------------------------------------------------------------------------------------------------
// B-056: the flow editor. Pure functions over a full flow definition (`FlowDraft`); FlowEditor.tsx only renders them.
// `validateDraft` re-implements packages/core/src/flows/{schema,validate}.ts (D-123) on the client, because the web does not
// import core. Keep the two in step: apps/server/src/flowParity.test.ts compares them on a set of flows.
// ---------------------------------------------------------------------------------------------------------------------

export const FLOW_STEP_KINDS: FlowStepKind[] = ['plan', 'approval', 'implement', 'repro', 'fix', 'gate', 'review', 'pr'];
export const FLOW_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Gate names that run inside the orchestrator and fix the step's stage (D-123). */
export const INTERNAL_GATE_STAGE: Record<string, string> = { plan: 'plan', verdict: 'g3', 'diff-size': 'g4' };
/** How a review step with several reviewers combines their verdicts (B-067; default `all-pass`). */
export const REVIEW_MERGES = ['all-pass', 'any-critical-blocks', 'majority'] as const;
export type ReviewMerge = (typeof REVIEW_MERGES)[number];

export type GateRef = string | { name: string; use: string; with?: Record<string, unknown> };

/** One step with every field the YAML knows. */
export interface FlowStepFull {
  id: string;
  kind: FlowStepKind;
  title?: string;
  agent?: string;
  /** implement */
  prompt?: string;
  allow_write?: string[];
  /** gate */
  stage?: 'g1' | 'g2';
  gates?: GateRef[];
  /** review: several reviewers (B-067; not with `agent`) and how their verdicts combine */
  agents?: string[];
  merge?: ReviewMerge;
  /** gate, review */
  on_fail?: string;
  /** approval */
  point?: 'plan' | 'pr';
}

/** `GET /api/flows/:name` -> `flow`; also what `flowOverride` and `POST /api/flows` carry. */
export interface FlowDraft {
  name: string;
  description: string;
  max_iterations?: number;
  review?: 'none';
  steps: FlowStepFull[];
}

export interface FlowDetailWire {
  flow: FlowDraft;
  source: 'builtin' | 'global' | 'project';
  yaml: string;
}

export const gateRefName = (g: GateRef): string => (typeof g === 'string' ? g : g.name);

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** A copy to edit; `-custom` is added to the name so "Save as flow" does not clash with the original by default. */
export function draftFrom(flow: FlowDraft): FlowDraft {
  const d = clone(flow);
  d.name = `${d.name}-custom`.slice(0, 64);
  return d;
}

const hasOnFail = (k: FlowStepKind) => k === 'gate' || k === 'review';
/** Writing agent steps: each entry is a round (D-121a); `repro` and `fix` are the `bugfix` flow's (B-053). */
export const isWriteKind = (k: FlowStepKind) => k === 'implement' || k === 'repro' || k === 'fix';
const isWrite = (s: FlowStepFull) => isWriteKind(s.kind);

/** First free id of the form `<kind>`, `<kind>-2`, ... */
export function freshId(steps: FlowStepFull[], kind: string): string {
  const used = new Set(steps.map((s) => s.id));
  if (!used.has(kind)) return kind;
  for (let n = 2; ; n++) if (!used.has(`${kind}-${n}`)) return `${kind}-${n}`;
}

/** A new step with the fields its kind needs (a gate gets `quick`, an approval `pr`). */
export function newStep(kind: FlowStepKind, steps: FlowStepFull[]): FlowStepFull {
  const id = freshId(steps, kind);
  if (kind === 'gate') return { id, kind, stage: 'g1', gates: ['quick'], on_fail: 'fail' };
  if (kind === 'review') return { id, kind, on_fail: 'fail' };
  if (kind === 'approval') return { id, kind, point: 'pr' };
  return { id, kind };
}

/** Insert a new step at `index` (default: before a trailing `pr` step, else at the end). */
export function addStep(flow: FlowDraft, kind: FlowStepKind, index?: number): FlowDraft {
  const last = flow.steps[flow.steps.length - 1];
  const at = index ?? (last?.kind === 'pr' && kind !== 'pr' ? flow.steps.length - 1 : flow.steps.length);
  const steps = [...flow.steps];
  steps.splice(Math.max(0, Math.min(at, steps.length)), 0, newStep(kind, flow.steps));
  return { ...flow, steps };
}

/** Steps whose `on_fail` names `id` fall back to `fail` (a dangling target is never left behind). */
function dropTarget(steps: FlowStepFull[], id: string): FlowStepFull[] {
  return steps.map((s) => (hasOnFail(s.kind) && s.on_fail === id ? { ...s, on_fail: 'fail' } : s));
}

export function removeStep(flow: FlowDraft, index: number): FlowDraft {
  const gone = flow.steps[index];
  if (!gone) return flow;
  return { ...flow, steps: dropTarget(flow.steps.filter((_, i) => i !== index), gone.id) };
}

/** Swap with the neighbour (`-1` up, `1` down); a no-op at the ends. */
export function moveStep(flow: FlowDraft, index: number, dir: -1 | 1): FlowDraft {
  const to = index + dir;
  if (to < 0 || to >= flow.steps.length || index < 0 || index >= flow.steps.length) return flow;
  const steps = [...flow.steps];
  [steps[index], steps[to]] = [steps[to]!, steps[index]!];
  return { ...flow, steps };
}

/** Merge `patch` into a step; renaming the id follows the `on_fail` references to it. `undefined` removes a field. */
export function patchStep(flow: FlowDraft, index: number, patch: Partial<FlowStepFull>): FlowDraft {
  const cur = flow.steps[index];
  if (!cur) return flow;
  const next: FlowStepFull = { ...cur, ...patch };
  for (const k of Object.keys(next) as (keyof FlowStepFull)[]) if (next[k] === undefined) delete next[k];
  let steps = flow.steps.map((s, i) => (i === index ? next : s));
  if (patch.id !== undefined && patch.id !== cur.id) steps = steps.map((s) => (hasOnFail(s.kind) && s.on_fail === cur.id ? { ...s, on_fail: patch.id } : s));
  return { ...flow, steps };
}

/** Change a step's kind, keeping only the fields the new kind allows and giving it the ones it needs. The id stays. */
export function changeKind(flow: FlowDraft, index: number, kind: FlowStepKind): FlowDraft {
  const cur = flow.steps[index];
  if (!cur || cur.kind === kind) return flow;
  const base: FlowStepFull = { id: cur.id, kind, ...(cur.title ? { title: cur.title } : {}) };
  if ((kind === 'plan' || isWriteKind(kind) || kind === 'review') && cur.agent) base.agent = cur.agent;
  if (kind === 'review' && cur.agents) base.agents = [...cur.agents];
  if (kind === 'review' && cur.merge) base.merge = cur.merge;
  if (kind === 'gate') Object.assign(base, { stage: 'g1', gates: ['quick'], on_fail: 'fail' });
  if (kind === 'review') base.on_fail = 'fail';
  if (kind === 'approval') base.point = 'pr';
  const steps = flow.steps.map((s, i) => (i === index ? base : s));
  return { ...flow, steps: hasOnFail(kind) ? steps : dropTarget(steps, cur.id) };
}

/** Kinds that run an agent of the roster by name: plan, the writing steps, and review (B-066, B-067). */
export const hasAgentField = (k: FlowStepKind) => k === 'plan' || isWriteKind(k) || k === 'review';

/** One agent for a step (`undefined` = the role's default). On a review step it replaces `agents`/`merge` (a review takes one or the other, D-152). */
export function setStepAgent(flow: FlowDraft, index: number, agent: string | undefined): FlowDraft {
  const cur = flow.steps[index];
  if (!cur || !hasAgentField(cur.kind)) return flow;
  const name = agent?.trim() || undefined;
  return patchStep(flow, index, cur.kind === 'review' && name ? { agent: name, agents: undefined, merge: undefined } : { agent: name });
}

/** Add or remove a reviewer of a review step's `agents`; the first one replaces `agent`, the last one removed drops `merge` too. */
export function toggleReviewAgent(flow: FlowDraft, index: number, name: string, on: boolean): FlowDraft {
  const cur = flow.steps[index];
  if (!cur || cur.kind !== 'review') return flow;
  const list = (cur.agents ?? []).filter((a) => a !== name);
  if (on) list.push(name);
  if (list.length === 0) return patchStep(flow, index, { agents: undefined, merge: undefined });
  return patchStep(flow, index, { agents: list, agent: undefined });
}

/** The merge rule of a review step with `agents` (`undefined` = the default `all-pass`). */
export function setReviewMerge(flow: FlowDraft, index: number, merge: ReviewMerge | undefined): FlowDraft {
  const cur = flow.steps[index];
  if (!cur || cur.kind !== 'review' || !cur.agents) return flow;
  return patchStep(flow, index, { merge });
}

/** Names a picker offers: the roster's, plus names the step already has that the roster lacks (flagged `known: false`). */
export function agentOptions(rosterNames: readonly string[], selected: readonly string[]): { name: string; known: boolean }[] {
  return [...rosterNames.map((name) => ({ name, known: true })), ...selected.filter((n) => !rosterNames.includes(n)).map((name) => ({ name, known: false }))];
}

/** Step ids a step at `index` may go back to (earlier steps), `fail` first. */
export function onFailOptions(flow: FlowDraft, index: number): string[] {
  return ['fail', ...flow.steps.slice(0, index).map((s) => s.id)];
}

/** Gate list as text: names separated by commas; an inline built-in is shown as `name=builtin/x`. */
export function gatesToText(gates: GateRef[] | undefined): string {
  return (gates ?? []).map((g) => (typeof g === 'string' ? g : `${g.name}=${g.use}`)).join(', ');
}

/** Inverse of `gatesToText`. Empty items are dropped; an inline built-in keeps its `with` when name and `use` are unchanged. */
export function gatesFromText(text: string, previous: GateRef[] = []): GateRef[] {
  const prev = new Map(previous.filter((g): g is Exclude<GateRef, string> => typeof g !== 'string').map((g) => [g.name, g]));
  return text
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t): GateRef => {
      const eq = t.indexOf('=');
      if (eq <= 0) return t;
      const name = t.slice(0, eq).trim();
      const use = t.slice(eq + 1).trim();
      const old = prev.get(name);
      return { name, use, ...(old?.with && old.use === use ? { with: old.with } : {}) };
    });
}

/** `review: none` the one-click way: drops every review step and the `verdict` gate (it needs a review), sets `review: none`. */
export function withoutReview(flow: FlowDraft): FlowDraft {
  let out: FlowDraft = { ...flow, review: 'none' };
  for (let i = out.steps.length - 1; i >= 0; i--) {
    const s = out.steps[i]!;
    if (s.kind === 'review' || (s.kind === 'gate' && (s.gates ?? []).some((g) => gateRefName(g) === 'verdict'))) out = removeStep(out, i);
  }
  return out;
}

export interface ValidateDraftOptions {
  /** Settings `allowFlowsWithoutReview` (D-121c). */
  allowFlowsWithoutReview?: boolean;
}

const internalOf = (s: FlowStepFull): string | undefined => (s.kind === 'gate' ? (s.gates ?? []).map(gateRefName).find((n) => Object.hasOwn(INTERNAL_GATE_STAGE, n)) : undefined);

/**
 * The shape and cross-step rules of D-123, as the server's `parseFlow` checks them. Same `path`s (`steps.3.on_fail`, `review`),
 * wording may differ. Not checked here: gate names against gates.yaml and `use: builtin/...` arguments (the server does, on create).
 */
export function validateDraft(flow: FlowDraft, opts: ValidateDraftOptions = {}): FlowIssueWire[] {
  const issues: FlowIssueWire[] = [];
  const add = (path: string, message: string) => issues.push({ file: 'flow', path, message });
  const at = (i: number, f?: string) => (f ? `steps.${i}.${f}` : `steps.${i}`);

  if (!FLOW_SLUG_RE.test(flow.name ?? '')) add('name', 'name must be a slug: lowercase letters, digits, "-" or "_", starting with a letter or digit');
  if (!flow.description || !flow.description.trim()) add('description', 'description is required');
  if (flow.max_iterations !== undefined && !(Number.isInteger(flow.max_iterations) && flow.max_iterations > 0)) add('max_iterations', 'max_iterations must be a positive whole number');
  const steps = flow.steps;
  if (steps.length === 0) add('steps', 'a flow needs at least one step');

  // Shape of each step.
  let shapeBad = issues.length > 0;
  steps.forEach((s, i) => {
    const before = issues.length;
    if (!FLOW_SLUG_RE.test(s.id ?? '')) add(at(i, 'id'), 'id must be a slug: lowercase letters, digits, "-" or "_", starting with a letter or digit');
    if (!FLOW_STEP_KINDS.includes(s.kind)) add(at(i, 'kind'), `kind must be one of ${FLOW_STEP_KINDS.join(', ')}`);
    if (s.kind === 'gate') {
      if (!s.gates || s.gates.length === 0) add(at(i, 'gates'), 'a gate step needs at least one gate');
      else
        s.gates.forEach((g, j) => {
          if (typeof g === 'string' ? !g.trim() : !g || !g.name?.trim() || !g.use?.trim()) add(at(i, `gates.${j}`), 'a gate is a gates.yaml name or { name, use: builtin/<name>, with? }');
        });
      if (s.stage !== undefined && s.stage !== 'g1' && s.stage !== 'g2') add(at(i, 'stage'), 'stage must be "g1" or "g2"');
    }
    if (s.kind === 'approval' && s.point !== 'plan' && s.point !== 'pr') add(at(i, 'point'), 'point must be "plan" or "pr"');
    // B-066: an agent is a roster name (slug); whether it exists is checked by the server when the task is created.
    if ((s.kind === 'plan' || isWriteKind(s.kind) || s.kind === 'review') && s.agent !== undefined && !FLOW_SLUG_RE.test(s.agent)) {
      add(at(i, 'agent'), 'agent must be a slug: lowercase letters, digits, "-" or "_", starting with a letter or digit');
    }
    // B-067: `agents` (slugs, at least one) and `merge` belong to review steps only.
    if (s.kind === 'review') {
      if (s.agents !== undefined) {
        if (!Array.isArray(s.agents)) add(at(i, 'agents'), 'agents must be a list of agent names');
        else {
          if (s.agents.length === 0) add(at(i, 'agents'), 'agents needs at least one agent');
          s.agents.forEach((a, j) => {
            if (typeof a !== 'string' || !FLOW_SLUG_RE.test(a)) add(at(i, `agents.${j}`), 'agent must be a slug: lowercase letters, digits, "-" or "_", starting with a letter or digit');
          });
        }
      }
      if (s.merge !== undefined && !(REVIEW_MERGES as readonly string[]).includes(s.merge)) add(at(i, 'merge'), `merge must be one of ${REVIEW_MERGES.join(', ')}`);
    } else {
      for (const f of ['agents', 'merge'] as const) if (s[f] !== undefined) add(at(i, f), 'unknown field');
    }
    if (isWriteKind(s.kind) && s.allow_write !== undefined) {
      if (s.allow_write.length === 0) add(at(i, 'allow_write'), 'allow_write needs at least one glob');
      s.allow_write.forEach((g, j) => {
        if (g.length === 0) add(at(i, `allow_write.${j}`), 'a glob cannot be empty');
      });
    }
    if (issues.length > before) shapeBad = true;
  });
  // Like the server, the cross-step rules only run on a well-formed flow.
  if (shapeBad || steps.length === 0) return issues;

  // B-067: a review step names one agent or several, each once; `merge` only combines `agents`.
  steps.forEach((s, i) => {
    if (s.kind !== 'review') return;
    if (s.agents !== undefined && s.agent !== undefined) add(at(i, 'agents'), 'a review step takes either agent or agents, not both');
    s.agents?.forEach((a, j) => {
      if (s.agents!.indexOf(a) !== j) add(at(i, `agents.${j}`), `agent "${a}" is listed twice`);
    });
    if (s.merge !== undefined && s.agents === undefined) add(at(i, 'merge'), 'merge combines the verdicts of agents: set agents (several reviewers)');
  });

  // B-052: the task leaves CREATED into the state of its first step (plan or a writing step).
  if (steps[0]!.kind === 'gate' || steps[0]!.kind === 'review') add(at(0, 'kind'), 'the first step must be a plan or implement step');

  const firstIndex = new Map<string, number>();
  steps.forEach((s, i) => {
    const prev = firstIndex.get(s.id);
    if (prev === undefined) firstIndex.set(s.id, i);
    else add(at(i, 'id'), `duplicate step id "${s.id}" (already used by steps.${prev})`);
  });
  const writeIdx = steps.flatMap((s, i) => (isWrite(s) ? [i] : []));
  const lastWriteBefore = (i: number) => writeIdx.filter((w) => w < i).pop() ?? -1;

  steps.forEach((s, i) => {
    if (!hasOnFail(s.kind)) return;
    const target = s.on_fail;
    if (target === undefined || target === 'fail') return;
    const t = firstIndex.get(target);
    if (t === undefined) return add(at(i, 'on_fail'), `on_fail points to unknown step "${target}" (use a step id or "fail")`);
    if (t >= i) return add(at(i, 'on_fail'), `on_fail must point back to an earlier step; "${target}" is not before "${s.id}"`);
    if (!writeIdx.some((w) => w >= t && w < i)) add(at(i, 'on_fail'), `the loop from "${s.id}" back to "${target}" has no implement step, so it would repeat without changing anything`);
  });

  const planIdx = steps.flatMap((s, i) => (s.kind === 'plan' ? [i] : []));
  planIdx.slice(1).forEach((i) => add(at(i, 'kind'), 'a flow may have only one plan step'));
  const plan = planIdx[0];
  if (plan !== undefined) {
    if (writeIdx.some((w) => w < plan)) add(at(plan, 'kind'), 'the plan step must come before every implement step');
    const next = steps[plan + 1];
    if (!next || internalOf(next) !== 'plan') add(at(plan), 'the plan step must be followed directly by a gate step running the "plan" gate (G_PLAN)');
  }

  steps.forEach((s, i) => {
    const internal = internalOf(s);
    if (!internal) return;
    if ((s.gates ?? []).length > 1) add(at(i, 'gates'), `the "${internal}" gate must be the only gate of its step`);
    if (s.stage !== undefined) add(at(i, 'stage'), `stage cannot be set on a "${internal}" gate step (it runs at ${INTERNAL_GATE_STAGE[internal]})`);
    if (internal === 'plan') {
      if (steps[i - 1]?.kind !== 'plan') add(at(i, 'gates'), 'the "plan" gate must come directly after the plan step');
      if (s.on_fail !== undefined && s.on_fail !== 'fail') add(at(i, 'on_fail'), 'the "plan" gate cannot loop: on_fail must be "fail" (D-22)');
    }
    if (internal === 'verdict') {
      const from = lastWriteBefore(i);
      if (!steps.some((r, j) => r.kind === 'review' && j > from && j < i)) add(at(i, 'gates'), 'the "verdict" gate (G3) needs a review step after the last implement step and before it');
    }
  });

  // D-121c: a review has effect only through the verdict gate (G3) after it, before the next writing step / pr.
  steps.forEach((s, i) => {
    if (s.kind !== 'review') return;
    let end = steps.findIndex((r, j) => j > i && (isWrite(r) || r.kind === 'pr'));
    if (end < 0) end = steps.length;
    if (!steps.some((r, j) => j > i && j < end && internalOf(r) === 'verdict')) {
      add(at(i, 'kind'), 'a review step must be followed by a gate step running the "verdict" gate (G3) before the next implement step or the pr step');
    }
  });

  const seenPoint = new Set<string>();
  steps.forEach((s, i) => {
    if (s.kind !== 'approval') return;
    if (seenPoint.has(s.point!)) add(at(i, 'point'), `only one approval step may use point "${s.point}"`);
    seenPoint.add(s.point!);
    if (s.point === 'plan') {
      const prev = steps[i - 1];
      const ok = prev?.kind === 'plan' || (prev && internalOf(prev) === 'plan' && steps[i - 2]?.kind === 'plan');
      if (!ok) add(at(i, 'point'), 'an approval with point "plan" must come directly after the plan step (and its "plan" gate)');
    } else if (steps[i + 1]?.kind !== 'pr') add(at(i, 'point'), 'an approval with point "pr" must come directly before the pr step');
  });

  const reviewIdx = steps.flatMap((s, i) => (s.kind === 'review' ? [i] : []));
  if (flow.review === 'none') {
    if (!opts.allowFlowsWithoutReview) add('review', 'flows without a model review are disabled (Settings: allowFlowsWithoutReview; deviates from SPEC §1)');
    if (reviewIdx.length > 0) add('review', '"review: none" conflicts with the review step(s) of this flow');
  }

  const prIdx = steps.flatMap((s, i) => (s.kind === 'pr' ? [i] : []));
  if (prIdx.length === 0) add('steps', 'a flow must end with a pr step (no other final state yet, D-121b)');
  prIdx.slice(1).forEach((i) => add(at(i, 'kind'), 'a flow may have only one pr step'));
  const pr = prIdx[0];
  if (pr !== undefined) {
    if (pr !== steps.length - 1) add(at(pr, 'kind'), 'the pr step must be the last step');
    const before = steps[pr - 1];
    if (!(before?.kind === 'approval' && before.point === 'pr')) add(at(pr, 'kind'), 'the pr step must come directly after an approval step with point "pr" (so the task\'s PR approval takes effect)');
    const from = lastWriteBefore(pr);
    if (from < 0) add(at(pr, 'kind'), 'the pr step needs an implement step before it');
    else {
      const between = steps.slice(from + 1, pr);
      if (!between.some((s) => s.kind === 'gate' && internalOf(s) !== 'plan')) add(at(pr, 'kind'), 'the pr step must come after at least one gate step following the last implement step');
      if (flow.review !== 'none' && !between.some((s) => s.kind === 'review')) add(at(pr, 'kind'), 'the pr step must come after a review step following the last implement step (or declare "review: none", D-121c)');
    }
  }
  return issues;
}

/** The body of `POST /api/tasks` for the chosen flow: the edited definition when there is one, else `flow` by name (nothing for Auto). */
export function flowBody(draft: FlowDraft | undefined, choice: string): { flow?: string; flowOverride?: FlowDraft } {
  return draft ? { flowOverride: clone(draft) } : flowPayload(choice);
}

/**
 * B-110 (D-181): the kind and flow fields of `POST /api/tasks`. An epic (coordinator) sends the chosen flow too: it is
 * the flow of the sessions the coordinator creates (it used to be dropped, so every session fell to Auto).
 */
export function kindAndFlowBody(asCoordinator: boolean, draft: FlowDraft | undefined, choice: string): { kind?: 'coordinator'; flow?: string; flowOverride?: FlowDraft } {
  return { ...(asCoordinator ? { kind: 'coordinator' as const } : {}), ...flowBody(draft, choice) };
}

const q = JSON.stringify;
/** The YAML text of a flow (JSON scalars and flow sequences are YAML). `POST /api/flows` `{yaml}` writes it verbatim. */
export function flowToYaml(flow: FlowDraft): string {
  const lines = [`name: ${q(flow.name)}`, `description: ${q(flow.description)}`];
  if (flow.max_iterations !== undefined) lines.push(`max_iterations: ${flow.max_iterations}`);
  if (flow.review) lines.push(`review: ${flow.review}`);
  lines.push('steps:');
  for (const s of flow.steps) {
    const rows: [string, unknown][] = [
      ['id', s.id],
      ['kind', s.kind],
      ['title', s.title],
      ['agent', s.agent],
      ['agents', s.agents],
      ['merge', s.merge],
      ['point', s.point],
      ['stage', s.stage],
      ['gates', s.gates],
      ['on_fail', s.on_fail],
      ['prompt', s.prompt],
      ['allow_write', s.allow_write],
    ];
    let first = true;
    for (const [k, v] of rows) {
      if (v === undefined) continue;
      lines.push(`${first ? '  - ' : '    '}${k}: ${q(v)}`);
      first = false;
    }
  }
  return `${lines.join('\n')}\n`;
}

/** The notice of the editor: the flow drops the review (`review: none`) but Settings does not allow it yet. */
export function needsNoReviewSwitch(flow: FlowDraft, allow: boolean | undefined): boolean {
  return flow.review === 'none' && !allow;
}
