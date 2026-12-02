/** Skills screen logic (B-036): form state <-> skill object, dirty check, server issues -> form fields, stats text. No React here. */
import { EFFORT_OPTIONS } from './agentDefaults';
import { parseBudgetCap } from './budget';
import { formatTokens } from './format';
import type { AgentChoice, Role } from './models';
import type { SkillAgentWire, SkillDetail, SkillGateWire, SkillInfo, SkillIssueWire, SkillStatsWire } from './types';

/** Same rule as the server (`SKILL_NAME_RE`, D-129). */
export const SKILL_NAME_RE = /^[a-z0-9-]{1,64}$/;

/** A true/false switch the skill may leave unset. */
export type Tri = '' | 'true' | 'false';

/** One extra gate row. Keys the form does not edit (`args`, `use`, `with`, `retry_on_flaky`) ride along in `extra`. */
export interface GateRow {
  name: string;
  run: string;
  /** '' = shell (the default). */
  runtime: string;
  timeout: string;
  extra: Record<string, unknown>;
}

/**
 * Keys of the skill the form does not edit (B-074): kept as loaded and sent back on save. `top` is the skill's own
 * top-level keys; the others are the keys inside `approvals`, `tools` and each agent. Known keys are never here.
 */
export interface Passthrough {
  top: Record<string, unknown>;
  approvals: Record<string, unknown>;
  tools: Record<string, unknown>;
  agents: Record<Role, Record<string, unknown>>;
}

export interface SkillForm {
  name: string;
  description: string;
  whenToUse: string;
  draft: boolean;
  implementPrompt: string;
  reviewCriteria: string;
  outputFormat: string;
  maxIterations: string;
  /** B-054: flow the skill falls back to; '' = none. */
  defaultFlow: string;
  /** B-072: token cap as typed ("500k" ok); '' = none. */
  budgetCap: string;
  approvePlan: Tri;
  approvePR: Tri;
  bash: Tri;
  /** One glob per line. */
  writeAllow: string;
  agents: Record<Role, AgentChoice>;
  extraGates: GateRow[];
  extra: Passthrough;
}

const EMPTY_AGENT: AgentChoice = { provider: '', model: '', effort: '' };

const NO_EXTRA = (): Passthrough => ({ top: {}, approvals: {}, tools: {}, agents: { implementer: {}, reviewer: {} } });

export function emptyForm(): SkillForm {
  return {
    name: '',
    description: '',
    whenToUse: '',
    draft: false,
    implementPrompt: '',
    reviewCriteria: '',
    outputFormat: '',
    maxIterations: '',
    defaultFlow: '',
    budgetCap: '',
    approvePlan: '',
    approvePR: '',
    bash: '',
    writeAllow: '',
    agents: { implementer: EMPTY_AGENT, reviewer: EMPTY_AGENT },
    extraGates: [],
    extra: NO_EXTRA(),
  };
}

/** Top-level keys the form edits or the API returns as metadata (`name`, `source`, `kind`; `kind` is shown as draft). */
const TOP_KNOWN = ['name', 'source', 'kind', 'description', 'whenToUse', 'implementPrompt', 'reviewCriteria', 'outputFormat', 'extraGates', 'maxIterations', 'budgetCap', 'defaultFlow', 'draft', 'approvals', 'agents', 'tools'];
const APPROVALS_KNOWN = ['plan', 'pr'];
const TOOLS_KNOWN = ['bash', 'writeAllow'];
const AGENT_KNOWN = ['provider', 'model', 'effort'];

/** The keys of `o` not in `known`. */
const rest = (o: object | undefined, known: string[]): Record<string, unknown> => Object.fromEntries(Object.entries(o ?? {}).filter(([k]) => !known.includes(k)));

const tri = (v: boolean | undefined): Tri => (v === undefined ? '' : v ? 'true' : 'false');
const unTri = (v: Tri): boolean | undefined => (v === '' ? undefined : v === 'true');

const agentChoice = (a: SkillAgentWire | undefined): AgentChoice => ({ provider: a?.provider ?? '', model: a?.model ?? '', effort: a?.effort ?? '' });

export function emptyGate(): GateRow {
  return { name: '', run: '', runtime: '', timeout: '', extra: {} };
}

export function gateToRow(g: SkillGateWire): GateRow {
  const { name, run, runtime, timeout, ...extra } = g;
  return { name: name ?? '', run: run ?? '', runtime: runtime ?? '', timeout: timeout === undefined ? '' : String(timeout), extra };
}

/** Form state of a skill returned by the API. */
export function formFromSkill(s: SkillDetail): SkillForm {
  return {
    name: s.name,
    description: s.description,
    whenToUse: s.whenToUse ?? '',
    draft: s.kind === 'draft',
    implementPrompt: s.implementPrompt,
    reviewCriteria: s.reviewCriteria,
    outputFormat: s.outputFormat ?? '',
    maxIterations: s.maxIterations === undefined ? '' : String(s.maxIterations),
    defaultFlow: s.defaultFlow ?? '',
    budgetCap: s.budgetCap === undefined ? '' : String(s.budgetCap),
    approvePlan: tri(s.approvals?.plan),
    approvePR: tri(s.approvals?.pr),
    bash: tri(s.tools?.bash),
    writeAllow: (s.tools?.writeAllow ?? []).join('\n'),
    agents: { implementer: agentChoice(s.agents?.implementer), reviewer: agentChoice(s.agents?.reviewer) },
    extraGates: s.extraGates.map(gateToRow),
    extra: {
      top: rest(s, TOP_KNOWN),
      approvals: rest(s.approvals, APPROVALS_KNOWN),
      tools: rest(s.tools, TOOLS_KNOWN),
      agents: { implementer: rest(s.agents?.implementer, AGENT_KNOWN), reviewer: rest(s.agents?.reviewer, AGENT_KNOWN) },
    },
  };
}

function agentBody(c: AgentChoice, extra: Record<string, unknown>): SkillAgentWire | undefined {
  const out: Record<string, unknown> = { ...extra };
  if (c.provider) out.provider = c.provider;
  if (c.model.trim()) out.model = c.model.trim();
  if (c.effort) out.effort = c.effort;
  return Object.keys(out).length ? (out as SkillAgentWire) : undefined;
}

function gateBody(g: GateRow): Record<string, unknown> {
  const out: Record<string, unknown> = { name: g.name.trim() };
  if (g.run.trim()) out.run = g.run.trim();
  if (g.runtime) out.runtime = g.runtime;
  if (g.timeout.trim()) {
    const n = Number(g.timeout);
    out.timeout = Number.isFinite(n) ? n : g.timeout.trim(); // a non-number goes through so the server flags the field
  }
  return { ...out, ...g.extra };
}

/**
 * The JSON the API takes for POST/PUT (without `name`): the fields of skill.yaml. Required text fields are always sent
 * (so an empty one is reported on its own field); optional ones are left out when blank. Keys the form does not edit
 * are sent back as loaded (B-074) and never replace a field the form sets.
 */
export function formToBody(f: SkillForm): Record<string, unknown> {
  const body: Record<string, unknown> = { description: f.description };
  if (f.whenToUse.trim()) body.whenToUse = f.whenToUse.trim();
  if (f.draft) body.draft = true;
  body.implementPrompt = f.implementPrompt;
  body.reviewCriteria = f.reviewCriteria;
  if (f.outputFormat.trim()) body.outputFormat = f.outputFormat;
  if (f.extraGates.length > 0) body.extraGates = f.extraGates.map(gateBody);
  if (f.maxIterations.trim()) {
    const n = Number(f.maxIterations);
    body.maxIterations = Number.isFinite(n) ? n : f.maxIterations.trim();
  }
  // A cap that does not parse goes through as typed so the server flags `budgetCap` (like maxIterations).
  if (f.budgetCap.trim()) body.budgetCap = parseBudgetCap(f.budgetCap, 0).value ?? f.budgetCap.trim();
  if (f.defaultFlow.trim()) body.defaultFlow = f.defaultFlow.trim();
  const plan = unTri(f.approvePlan);
  const pr = unTri(f.approvePR);
  const approvals = { ...f.extra.approvals, ...(plan !== undefined ? { plan } : {}), ...(pr !== undefined ? { pr } : {}) };
  if (Object.keys(approvals).length > 0) body.approvals = approvals;
  const implementer = agentBody(f.agents.implementer, f.extra.agents.implementer);
  const reviewer = agentBody(f.agents.reviewer, f.extra.agents.reviewer);
  if (implementer || reviewer) body.agents = { ...(implementer ? { implementer } : {}), ...(reviewer ? { reviewer } : {}) };
  const bash = unTri(f.bash);
  const writeAllow = f.writeAllow
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const tools = { ...f.extra.tools, ...(bash !== undefined ? { bash } : {}), ...(writeAllow.length > 0 ? { writeAllow } : {}) };
  if (Object.keys(tools).length > 0) body.tools = tools;
  for (const [k, v] of Object.entries(f.extra.top)) if (!(k in body)) body[k] = v;
  return body;
}

/** True when the form would save something different from what was loaded (compared as bodies, so blank vs missing does not count). */
export function formDirty(form: SkillForm, loaded: SkillForm): boolean {
  return form.name !== loaded.name || JSON.stringify(formToBody(form)) !== JSON.stringify(formToBody(loaded));
}

/** Client-side name check before POST; '' = fine. */
export function nameError(name: string): string {
  if (!name) return 'Enter a name';
  return SKILL_NAME_RE.test(name) ? '' : 'Use 1-64 characters from a-z, 0-9 and -';
}

// ------------------------------------------------------------------ errors

const TOP_FIELDS = new Set(['name', 'yaml', 'description', 'whenToUse', 'implementPrompt', 'reviewCriteria', 'outputFormat', 'maxIterations', 'budgetCap', 'defaultFlow', 'draft']);

/**
 * Form field a server `issues[].field` belongs to. Paths are dotted (`agents.reviewer.effort`, `extraGates.0.name`);
 * a list item belongs to its list's field (`tools.writeAllow.2` -> `tools.writeAllow`), a gate keeps its index and key.
 * Anything the form has no input for (unknown key, whole document) becomes `''`, shown as a general error.
 */
export function issueField(field: string): string {
  if (TOP_FIELDS.has(field)) return field;
  const parts = field.split('.');
  if (parts[0] === 'agents' && (parts[1] === 'implementer' || parts[1] === 'reviewer')) {
    return parts[2] === 'provider' || parts[2] === 'model' || parts[2] === 'effort' ? `agents.${parts[1]}.${parts[2]}` : `agents.${parts[1]}`;
  }
  if (parts[0] === 'approvals' && (parts[1] === 'plan' || parts[1] === 'pr')) return `approvals.${parts[1]}`;
  if (parts[0] === 'tools') return parts[1] === 'writeAllow' ? 'tools.writeAllow' : parts[1] === 'bash' ? 'tools.bash' : 'tools';
  if (parts[0] === 'extraGates') {
    const i = Number(parts[1]);
    if (parts[1] === undefined || !Number.isInteger(i)) return 'extraGates';
    const key = parts[2];
    return key === 'name' || key === 'run' || key === 'runtime' || key === 'timeout' ? `extraGates.${i}.${key}` : `extraGates.${i}`;
  }
  return '';
}

export interface MappedIssues {
  /** Message per form field (several messages for one field are joined). */
  byField: Record<string, string>;
  /** Issues with no input of their own. */
  general: string[];
}

/** Groups `issues[]` of a 400 by the field they belong to. */
export function mapIssues(issues: readonly SkillIssueWire[]): MappedIssues {
  const byField: Record<string, string> = {};
  const general: string[] = [];
  for (const i of issues) {
    const f = issueField(i.field);
    if (!f) general.push(i.field && i.field !== 'body' ? `${i.field}: ${i.message}` : i.message);
    else byField[f] = byField[f] ? `${byField[f]}; ${i.message}` : i.message;
  }
  return { byField, general };
}

/** Pulls `issues` out of an ApiError body; [] when the body has none. */
export function issuesOf(body: unknown): SkillIssueWire[] {
  const raw = (body as { issues?: unknown } | undefined)?.issues;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((i): i is { field?: unknown; message?: unknown } => !!i && typeof i === 'object')
    .map((i) => ({ field: typeof i.field === 'string' ? i.field : '', message: typeof i.message === 'string' ? i.message : '' }));
}

/** A gate row has an error on one of its fields or on itself. */
export function gateHasIssue(byField: Record<string, string>, index: number): boolean {
  const p = `extraGates.${index}`;
  return Object.keys(byField).some((k) => k === p || k.startsWith(`${p}.`));
}

// ------------------------------------------------------------------ list text

export const KIND_LABEL: Record<SkillInfo['kind'], string> = { 'built-in': 'built-in', custom: 'custom', draft: 'draft' };

/** "3 sessions · PR 67% · 1.5 rounds · 12.3k tokens"; `—` for what has no data yet. */
export function statsText(st: SkillStatsWire): string {
  if (st.sessions === 0) return 'no sessions yet';
  const parts = [`${st.sessions} session${st.sessions === 1 ? '' : 's'}`];
  parts.push(st.prRate === null ? 'PR —' : `PR ${Math.round(st.prRate * 100)}%`);
  parts.push(st.avgIterations === null ? 'rounds —' : `${st.avgIterations} rounds`);
  parts.push(st.avgTokens === null ? 'tokens —' : `${formatTokens(st.avgTokens.total)} tokens`);
  return parts.join(' · ');
}

/** A project skill is read-only in the UI (Q9b); everything else can be edited. */
export function readOnly(s: { source: 'global' | 'project' }): boolean {
  return s.source === 'project';
}

/** Options of the `defaultFlow` select (B-074): "none" first, then the listed flows; a saved name no longer listed stays, marked. */
export function defaultFlowOptions(flowNames: readonly string[], current: string): { value: string; label: string }[] {
  const opts = flowNames.map((n) => ({ value: n, label: n }));
  if (current && !flowNames.includes(current)) opts.push({ value: current, label: `${current} (not found)` });
  return [{ value: '', label: 'none' }, ...opts];
}

/** The effort values a role may pick (blank provider: the reviewer allows both providers' values, as the server does). */
export function skillEffortChoices(role: Role, provider: string): string[] {
  if (provider === 'codex' || provider === 'claude' || provider === 'copilot') return [...EFFORT_OPTIONS[provider]];
  if (role === 'implementer') return [...EFFORT_OPTIONS.claude];
  return [...new Set([...EFFORT_OPTIONS.claude, ...EFFORT_OPTIONS.codex, ...EFFORT_OPTIONS.copilot])];
}

/** Confirmation text of a delete (D-34: a built-in is deleted like any skill and is not seeded again). */
export function deleteWarning(s: { name: string; kind: SkillInfo['kind'] }): string {
  return s.kind === 'built-in'
    ? `Delete the built-in skill "${s.name}"? It will not be recreated: aidev does not seed a skill you deleted again.`
    : `Delete the skill "${s.name}"? This removes its folder and cannot be undone.`;
}
